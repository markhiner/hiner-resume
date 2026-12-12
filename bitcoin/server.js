// Bitcoin live price ticker — Coinbase + Bitstamp, blended in real time.
// Streams both exchanges over WebSocket, keeps a rolling 24h history in
// memory (persisted to disk so a restart doesn't lose the chart), and
// serves a self-contained mobile UI + JSON API + live WebSocket feed.
//
// Run with Node 18+. Requires the `ws` package: npm install, then
// node server.js (see README.md for Cloudflare Tunnel + launchd setup).

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");
const WebSocket = require("ws");

const PORT = process.env.PORT || 3001;
const DATA_FILE = path.join(__dirname, "history.json");
const COINBASE_WS = "wss://ws-feed.exchange.coinbase.com";
const BITSTAMP_WS = "wss://ws.bitstamp.net";

const MAX_SECOND_TICKS = 3600; // 1 hour @ 1/sec — full resolution window
const MAX_MINUTE_BARS = 10080; // 7 days @ 1/min — long-range window
const MAX_TRADES = 40; // rapid-fire trade ticker buffer
const SAVE_INTERVAL_MS = 60_000;
const STALE_MS = 20_000; // force-reconnect a feed that's gone quiet
const PING_MS = 8_000; // proves the socket is alive even when nothing has traded

// ---------- state ----------

// ts is the last actual PRICE update — feedWeight() below decays a feed's
// influence on the blended average the longer it's been since ts, which is
// correct even while the socket is perfectly healthy but the market is
// quiet. aliveAt is a separate "is this socket actually still there" clock,
// kept fresh by protocol-level pings regardless of trade volume, so the
// stale-socket watchdog stops mistaking a quiet market for a dead feed.
const ex = {
  coinbase: { price: null, prevPrice: null, bid: null, ask: null, high24: null, low24: null, ts: null, aliveAt: null, connected: false },
  bitstamp: { price: null, prevPrice: null, ts: null, aliveAt: null, connected: false },
};

let secondTicks = []; // { t, coinbase, bitstamp, avg, vol }
let minuteBars = []; // { t, open, high, low, close, avg, vol }
let currentBar = null;
let recentTrades = []; // { t, ex, price, size, side, dir }
let volSinceLastTick = 0;

// Staleness weighting. During fast moves one exchange (usually Bitstamp)
// can go quiet for seconds at a time while the other keeps printing. A
// flat 50/50 blend then drags the benchmark toward a price that no longer
// exists. Each feed keeps full weight while it is fresh, then decays
// exponentially, so a stale quote fades out of the average smoothly
// instead of either counting fully or vanishing at a cliff edge.
const FEED_FRESH_MS = 5_000; // full weight up to here
const FEED_TAU_MS = 10_000; // e-folding time after that
const FEED_MIN_WEIGHT = 0.02; // below this, drop the feed entirely

function feedWeight(feed, now) {
  if (feed.price == null || feed.ts == null) return 0;
  const age = now - feed.ts;
  if (age <= FEED_FRESH_MS) return 1;
  const w = Math.exp(-(age - FEED_FRESH_MS) / FEED_TAU_MS);
  return w < FEED_MIN_WEIGHT ? 0 : w;
}

function currentAverage() {
  const now = Date.now();
  const c = ex.coinbase, b = ex.bitstamp;
  const wc = feedWeight(c, now), wb = feedWeight(b, now);
  const total = wc + wb;
  if (total > 0) return ((c.price || 0) * wc + (b.price || 0) * wb) / total;
  // both stale — better a known old price than nothing; take the newer one
  if (c.price != null && b.price != null) return (c.ts || 0) >= (b.ts || 0) ? c.price : b.price;
  if (c.price != null) return c.price;
  if (b.price != null) return b.price;
  return null;
}

// The benchmark. BRTI is the index Kalshi settles on, so it is the price
// everything downstream runs on: the chart, the forecast model, the big-move
// flash and the strike the market check is interpolated at.
//
// It deliberately never falls back to the exchange blend once BRTI has been
// the series. The two differ by tens of dollars, so substituting one for the
// other mid-series would put a step in the history that reads as a real move
// — a false crash flash, and a volatility estimate poisoned for the next
// twenty minutes. Better to stop appending and leave an honest gap; the
// health light in the header is already saying DELAY or OFFLINE.
const BRTI_HOLD_MS = 90_000;

function benchmarkPrice() {
  // no credentials at all — the blend is the benchmark, and says so
  if (!brtiState.enabled) return currentAverage();
  // configured but not printing yet: WAIT. Opening the series on a blend tick
  // and stepping to BRTI a second later is the same splice this rule exists to
  // prevent, just at startup — it fires the big-move flash and hands the model
  // a jump it reads as real volatility for the next twenty minutes.
  if (brtiState.value == null) return null;
  if (Date.now() - (brtiState.ts || 0) > BRTI_HOLD_MS) return null;
  return brtiState.value;
}

// ---------- persistence ----------

// Which price the stored history was recorded against. Replaying blend-priced
// bars into a BRTI series (or the reverse) would splice two different numbers
// into one line and show a $50 cliff at the restart point, so a mismatch
// discards the file instead.
function historySeries() {
  return brtiState.enabled ? "brti" : "blend";
}

function loadHistory() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    const want = historySeries();
    if (parsed.series !== want) {
      console.log(`History on disk is a "${parsed.series || "blend"}" series, this run is "${want}" — starting fresh`);
      return;
    }
    // Drop anything already outside the window it feeds before it takes up a
    // slot. secondTicks is capped by COUNT, so ticks from yesterday sit in the
    // buffer occupying room that fresh ones need — they are never read (the
    // only consumer is the 1h range) and they push the buffer's real coverage
    // well under an hour until they finally age out.
    const now = Date.now();
    if (Array.isArray(parsed.minuteBars)) {
      minuteBars = parsed.minuteBars.filter((b) => b && now - b.t < 7 * 24 * 60 * 60 * 1000).slice(-MAX_MINUTE_BARS);
    }
    if (Array.isArray(parsed.secondTicks)) {
      secondTicks = parsed.secondTicks.filter((p) => p && now - p.t < 60 * 60 * 1000).slice(-MAX_SECOND_TICKS);
    }
    console.log(`Loaded ${minuteBars.length} minute bars, ${secondTicks.length} second ticks from disk`);
  } catch {
    console.log("No prior history on disk, starting fresh");
  }
}

function saveHistory() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify({ series: historySeries(), minuteBars, secondTicks }));
  } catch (e) {
    console.error("Failed to save history:", e.message);
  }
}

// ---------- ingest ----------

function recordTrade(exchange, price, size, side) {
  const prev = ex[exchange].prevPrice;
  const dir = prev == null ? "flat" : price > prev ? "up" : price < prev ? "down" : "flat";
  volSinceLastTick += size || 0;
  const trade = { t: Date.now(), ex: exchange, price, size, side, dir };
  recentTrades.push(trade);
  if (recentTrades.length > MAX_TRADES) recentTrades.shift();
  broadcast({ type: "trade", ...trade });
}

// Records one price tick. Called either the instant a real BRTI print
// arrives (event-driven — see the brtiSocket message handler) or, as a
// safety net, by the 1s interval below when nothing has ticked recently
// (BRTI disabled/stalled). Driving this off real print arrival instead of
// a fixed clock is what avoids aliasing: a fixed poll can silently repeat
// a stale value between prints or miss a print that lands off-beat, which
// is exactly what corrupted the settlement-minute average before.
let lastTickAt = 0;
function recordTick(avg) {
  if (avg == null) { volSinceLastTick = 0; return; }

  const t = Date.now();
  lastTickAt = t;
  const vol = volSinceLastTick;
  volSinceLastTick = 0;

  secondTicks.push({ t, coinbase: ex.coinbase.price, bitstamp: ex.bitstamp.price, avg, vol });
  if (secondTicks.length > MAX_SECOND_TICKS) secondTicks.shift();

  const minuteEpoch = Math.floor(t / 60000) * 60000;
  if (!currentBar || currentBar.t !== minuteEpoch) {
    if (currentBar) {
      minuteBars.push(currentBar);
      if (minuteBars.length > MAX_MINUTE_BARS) minuteBars.shift();
    }
    currentBar = { t: minuteEpoch, open: avg, high: avg, low: avg, close: avg, avg, vol };
  } else {
    currentBar.high = Math.max(currentBar.high, avg);
    currentBar.low = Math.min(currentBar.low, avg);
    currentBar.close = avg;
    currentBar.avg = avg;
    currentBar.vol += vol;
  }

  broadcast({ type: "snapshot", ...snapshot() });
}
function ingestTick() {
  // Real BRTI prints already drive recordTick() as they arrive; only fall
  // back to this fixed-clock poll when nothing has ticked in a while.
  if (Date.now() - lastTickAt < 900) return;
  recordTick(benchmarkPrice());
}
setInterval(ingestTick, 1000);

// How long the price has been going the way it is going. Walks back through
// the minute bars while the sign of each step holds; a flat minute neither
// breaks the run nor counts toward it. Rides the snapshot so the discreet
// readout in stealth mode needs no extra request.
function priceTrend() {
  const live = benchmarkPrice();
  const closes = minuteBars.map((b) => b.close).filter((n) => Number.isFinite(n));
  if (live != null) closes.push(live);
  let dir = 0, minutes = 0;
  for (let i = closes.length - 1; i > 0; i--) {
    const step = Math.sign(closes[i] - closes[i - 1]);
    if (step === 0) continue;
    if (dir === 0) dir = step;
    else if (step !== dir) break;
    minutes++;
  }
  return { dir, minutes };
}

function snapshot() {
  const avg = benchmarkPrice();
  const prevAvg = secondTicks.length > 1 ? secondTicks[secondTicks.length - 2].avg : avg;
  const now = Date.now();
  return {
    ts: now,
    coinbaseWeight: Math.round(feedWeight(ex.coinbase, now) * 100) / 100,
    bitstampWeight: Math.round(feedWeight(ex.bitstamp, now) * 100) / 100,
    coinbase: ex.coinbase.price,
    coinbaseConnected: ex.coinbase.connected,
    bid: ex.coinbase.bid,
    ask: ex.coinbase.ask,
    high24: ex.coinbase.high24,
    low24: ex.coinbase.low24,
    bitstamp: ex.bitstamp.price,
    bitstampConnected: ex.bitstamp.connected,
    average: avg,
    averagePrev: prevAvg,
    // BRTI is the headline price now, so it rides the 1/sec heartbeat rather
    // than only the Kalshi market poll (which returns early when there are no
    // markets to quote, and would leave the price stranded).
    brti: brtiPublic(),
    trend: priceTrend(),
  };
}

// `lastMsg` is a diagnostic for /api/brti; the page never needs it, and it is
// the largest field in a message sent once a second to every client.
function brtiPublic() {
  const { lastMsg, ...rest } = brtiState;
  return rest;
}

// ---------- exchange connectors ----------

let cbSocket = null, cbReconnectDelay = 1000, cbPingTimer = null;
function connectCoinbase() {
  cbSocket = new WebSocket(COINBASE_WS);
  clearInterval(cbPingTimer);
  cbSocket.on("open", () => {
    cbReconnectDelay = 1000;
    ex.coinbase.connected = true;
    ex.coinbase.aliveAt = Date.now();
    cbSocket.send(JSON.stringify({ type: "subscribe", product_ids: ["BTC-USD"], channels: ["ticker"] }));
    console.log("Coinbase connected");
    // Trades can go quiet for a stretch without the socket being dead — a
    // protocol ping proves the connection itself is still there regardless
    // of how much BTC-USD is actually trading right now.
    clearInterval(cbPingTimer);
    cbPingTimer = setInterval(() => { try { cbSocket.ping(); } catch {} }, PING_MS);
  });
  cbSocket.on("pong", () => { ex.coinbase.aliveAt = Date.now(); });
  cbSocket.on("message", (raw) => {
    ex.coinbase.aliveAt = Date.now();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type !== "ticker" || msg.product_id !== "BTC-USD") return;
    const price = parseFloat(msg.price);
    if (!Number.isFinite(price)) return;
    ex.coinbase.prevPrice = ex.coinbase.price;
    ex.coinbase.price = price;
    if (msg.best_bid) ex.coinbase.bid = parseFloat(msg.best_bid);
    if (msg.best_ask) ex.coinbase.ask = parseFloat(msg.best_ask);
    if (msg.high_24h) ex.coinbase.high24 = parseFloat(msg.high_24h);
    if (msg.low_24h) ex.coinbase.low24 = parseFloat(msg.low_24h);
    ex.coinbase.ts = Date.now();
    recordTrade("coinbase", price, parseFloat(msg.last_size) || 0, msg.side || "");
  });
  cbSocket.on("close", () => { clearInterval(cbPingTimer); scheduleCoinbaseReconnect(); });
  cbSocket.on("error", (err) => { console.error("Coinbase WS error:", err.message); try { cbSocket.terminate(); } catch {} });
}
function scheduleCoinbaseReconnect() {
  ex.coinbase.connected = false;
  console.log(`Coinbase disconnected, reconnecting in ${cbReconnectDelay}ms`);
  setTimeout(connectCoinbase, cbReconnectDelay);
  cbReconnectDelay = Math.min(cbReconnectDelay * 2, 30000);
}

let bsSocket = null, bsReconnectDelay = 1000, bsPingTimer = null;
function connectBitstamp() {
  bsSocket = new WebSocket(BITSTAMP_WS);
  clearInterval(bsPingTimer);
  bsSocket.on("open", () => {
    bsReconnectDelay = 1000;
    ex.bitstamp.connected = true;
    ex.bitstamp.aliveAt = Date.now();
    bsSocket.send(JSON.stringify({ event: "bts:subscribe", data: { channel: "live_trades_btcusd" } }));
    console.log("Bitstamp connected");
    // Bitstamp's BTC/USD pair trades thin enough that it can go quiet for
    // 20+ seconds with nothing wrong — a ping proves the socket is still
    // alive without needing an actual trade to say so.
    clearInterval(bsPingTimer);
    bsPingTimer = setInterval(() => { try { bsSocket.ping(); } catch {} }, PING_MS);
  });
  bsSocket.on("pong", () => { ex.bitstamp.aliveAt = Date.now(); });
  bsSocket.on("message", (raw) => {
    ex.bitstamp.aliveAt = Date.now();
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.event !== "trade") return;
    let data = msg.data;
    if (typeof data === "string") { try { data = JSON.parse(data); } catch { return; } }
    if (!data) return;
    const price = parseFloat(data.price);
    if (!Number.isFinite(price)) return;
    ex.bitstamp.prevPrice = ex.bitstamp.price;
    ex.bitstamp.price = price;
    ex.bitstamp.ts = Date.now();
    recordTrade("bitstamp", price, parseFloat(data.amount) || 0, data.type === 0 ? "buy" : "sell");
  });
  bsSocket.on("close", () => { clearInterval(bsPingTimer); scheduleBitstampReconnect(); });
  bsSocket.on("error", (err) => { console.error("Bitstamp WS error:", err.message); try { bsSocket.terminate(); } catch {} });
}
function scheduleBitstampReconnect() {
  ex.bitstamp.connected = false;
  console.log(`Bitstamp disconnected, reconnecting in ${bsReconnectDelay}ms`);
  setTimeout(connectBitstamp, bsReconnectDelay);
  bsReconnectDelay = Math.min(bsReconnectDelay * 2, 30000);
}

// watchdog: some dead sockets never fire "close" — force-kill if stale.
// Checked against aliveAt (pings + any message), not ts (last real price),
// so a quiet market never gets mistaken for a dead connection.
setInterval(() => {
  const now = Date.now();
  if (ex.coinbase.connected && ex.coinbase.aliveAt && now - ex.coinbase.aliveAt > STALE_MS) {
    console.log("Coinbase feed stale, forcing reconnect");
    try { cbSocket.terminate(); } catch {}
  }
  if (ex.bitstamp.connected && ex.bitstamp.aliveAt && now - ex.bitstamp.aliveAt > STALE_MS) {
    console.log("Bitstamp feed stale, forcing reconnect");
    try { bsSocket.terminate(); } catch {}
  }
}, STALE_MS);

// ---------- trend / momentum analytics ----------
// Statistical estimate — not financial advice. The probability is computed
// HERE on the server (single source of truth; clients just display it):
//   drift      exponentially-weighted regression over the last 20 min, so
//              an old spike stops driving "current" momentum once price
//              goes flat (recent minutes dominate, tau = 5 min)
//   momentum   drift is NOT extrapolated linearly to settlement — minute-
//              scale momentum decays fast, so its contribution saturates
//              at ~MOMENTUM_TAU_MIN minutes' worth (OU-style persistence)
//   exhaustion an extreme RSI damps drift in its own direction (a move
//              that already looks overbought gets less extrapolation)
//   volatility blend of three horizons (EW per-second, 1-min bars over the
//              last hour, 5-min bars over 3h) with an absolute floor, so
//              neither microstructure noise nor a quiet stretch dominates
//   drift SE   the regression slope's own standard error inflates the
//              projection variance — a noisy trend fit means less certainty
//   fat tails  Student-t (nu=4) CDF instead of Gaussian, softening the
//              extremes BTC actually violates
//   anchor     settlement time comes from the live Kalshi market's close
//              (top of the hour), not the viewer's wall clock
//   smoothing  output is EWMA-smoothed across updates unless the target
//              strike changes, so the card doesn't twitch

const DRIFT_TAU_SEC = 300;      // e-folding age for regression weights
const MOMENTUM_TAU_MIN = 6;     // how long current momentum is trusted to persist
const VOL_FLOOR_FRAC = 0.00008; // per-minute vol floor as a fraction of price (~0.8bp)

function weightedRegression(points, tauSec, tNow) {
  // points: { t (ms), y }, weights decay exponentially with age
  if (points.length < 2) return null;
  const t0 = points[0].t;
  let sw = 0, swx = 0, swy = 0, swxx = 0, swxy = 0;
  for (const p of points) {
    const w = Math.exp(-(tNow - p.t) / 1000 / tauSec);
    const x = (p.t - t0) / 60000;
    sw += w; swx += w * x; swy += w * p.y; swxx += w * x * x; swxy += w * x * p.y;
  }
  const denom = sw * swxx - swx * swx;
  if (denom === 0 || sw === 0) return null;
  const slope = (sw * swxy - swx * swy) / denom;
  const intercept = (swy - slope * swx) / sw;
  let ssr = 0;
  for (const p of points) {
    const w = Math.exp(-(tNow - p.t) / 1000 / tauSec);
    const x = (p.t - t0) / 60000;
    ssr += w * (p.y - (slope * x + intercept)) ** 2;
  }
  const residVar = ssr / sw;
  const sxx = swxx - (swx * swx) / sw;
  const slopeSE = sxx > 0 ? Math.sqrt(residVar / sxx) : 0;
  return { slope, intercept, residualStd: Math.sqrt(residVar), slopeSE };
}

// Student-t CDF, nu=4 (closed form; fatter tails than Gaussian)
function tCDF4(x) {
  const q = 1 + (x * x) / 4;
  return 0.5 + (3 / 8) * (x / Math.sqrt(q)) * (1 - (x * x) / (12 * q));
}

function computeRSI(closes, period) {
  if (closes.length < period + 1) return null;
  const recent = closes.slice(-(period + 1));
  let gainSum = 0, lossSum = 0;
  for (let i = 1; i < recent.length; i++) {
    const diff = recent[i] - recent[i - 1];
    if (diff > 0) gainSum += diff; else lossSum += -diff;
  }
  const avgGain = gainSum / period, avgLoss = lossSum / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function computeStreak(closes) {
  if (closes.length < 2) return { count: 0, direction: "flat" };
  let dir = null, count = 0;
  for (let i = closes.length - 1; i > 0; i--) {
    const d = closes[i] > closes[i - 1] ? "up" : closes[i] < closes[i - 1] ? "down" : "flat";
    if (d === "flat") break;
    if (dir === null) dir = d;
    if (d !== dir) break;
    count++;
  }
  return { count, direction: dir || "flat" };
}

function barCloseVol(closes, barMinutes) {
  // stdev of close-to-close moves, normalized to a per-minute figure
  if (closes.length < 5) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(closes[i] - closes[i - 1]);
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((a, b) => a + (b - m) ** 2, 0) / rets.length;
  const s = Math.sqrt(v) / Math.sqrt(barMinutes);
  return isFinite(s) && s > 0 ? s : null;
}

function computeTrend() {
  const now = Date.now();
  const lookbackMs = 20 * 60 * 1000;
  const relevant = secondTicks.filter((p) => now - p.t <= lookbackMs);
  if (relevant.length < 60) {
    return { insufficient: true, sampleSeconds: relevant.length, warmupSeconds: 60 };
  }

  const reg = weightedRegression(relevant.map((p) => ({ t: p.t, y: p.avg })), DRIFT_TAU_SEC, now);
  if (!reg) return { insufficient: true, sampleSeconds: relevant.length };

  const price = relevant[relevant.length - 1].avg;

  // Volatility component 1: exponentially-weighted per-second realized vol,
  // scaled to per-minute (recent choppiness counts most, but nothing that
  // happened inside the window is invisible the way once-a-minute sampling was)
  let sw = 0, swr2 = 0;
  for (let i = 1; i < relevant.length; i++) {
    const r = relevant[i].avg - relevant[i - 1].avg;
    const w = Math.exp(-(now - relevant[i].t) / 1000 / DRIFT_TAU_SEC);
    sw += w; swr2 += w * r * r;
  }
  const vSec = sw > 0 ? Math.sqrt(swr2 / sw) * Math.sqrt(60) : null;

  // Component 2: 1-minute bar closes over the last hour
  const allCloses = minuteBars.map((b) => b.close).concat(currentBar ? [currentBar.close] : []);
  const vMin = barCloseVol(allCloses.slice(-60), 1);

  // Component 3: 5-minute closes over the last 3 hours (regime context)
  const fiveMinCloses = [];
  const recent3h = minuteBars.slice(-36 * 5);
  for (let i = 4; i < recent3h.length; i += 5) fiveMinCloses.push(recent3h[i].close);
  const v5Min = barCloseVol(fiveMinCloses, 5);

  // Blend whatever components exist (weights renormalized), then floor
  const comps = [[vSec, 0.5], [vMin, 0.3], [v5Min, 0.2]].filter((c) => c[0] != null);
  let volPerMin = reg.residualStd || 1;
  if (comps.length) {
    const wSum = comps.reduce((a, c) => a + c[1], 0);
    volPerMin = Math.sqrt(comps.reduce((a, c) => a + (c[1] / wSum) * c[0] * c[0], 0));
  }
  volPerMin = Math.max(volPerMin, VOL_FLOOR_FRAC * price);

  const rsi = computeRSI(allCloses, 14);
  const streak = computeStreak(allCloses.slice(-30));

  // Short-horizon drift (last 3 min, fast decay) — used to detect when the
  // most recent action has turned AGAINST the medium trend, e.g. a rally
  // that just got sold. The medium EW average can't flip sign for several
  // minutes after a reversal; this can.
  const shortTicks = relevant.filter((p) => now - p.t <= 3 * 60 * 1000);
  const regShort = shortTicks.length >= 60
    ? weightedRegression(shortTicks.map((p) => ({ t: p.t, y: p.avg })), 90, now)
    : null;

  return {
    insufficient: false,
    driftPerMin: reg.slope,
    driftShortPerMin: regShort ? regShort.slope : null,
    driftSE: reg.slopeSE,
    volPerMin,
    sampleMinutes: Math.round((relevant.length / 60) * 10) / 10,
    currentPrice: price,
    rsi: rsi == null ? null : Math.round(rsi * 10) / 10,
    streakCount: streak.count,
    streakDirection: streak.direction,
  };
}

// ---------- forecast: probability of settling above the benchmark ----------

let forecastSmooth = { prob: null, threshold: null };

function computeForecast() {
  const trend = computeTrend();
  if (trend.insufficient) return { ...trend, kalshi: kalshiState };

  const price = trend.currentPrice;
  const k = kalshiState;
  const hasK = !!(k && k.available && k.nearestStrike);
  const threshold = hasK ? k.nearestStrike.strike : price;

  // settle at the Kalshi market close when known; else next top of the UTC hour
  const now = Date.now();
  let settleTs = hasK && k.closeTime ? k.closeTime : null;
  if (!settleTs || settleTs <= now) {
    const d = new Date(now);
    d.setUTCMinutes(60, 0, 0);
    settleTs = d.getTime();
  }
  const T = Math.min(Math.max((settleTs - now) / 60000, 0.25), 90);

  // momentum persists ~MOMENTUM_TAU_MIN minutes, not the whole horizon
  const persist = MOMENTUM_TAU_MIN * (1 - Math.exp(-T / MOMENTUM_TAU_MIN));

  // momentum agreement: when the last ~3 minutes have turned against the
  // medium trend (opposite signs), the trend is contested — don't
  // extrapolate either side; collapse to a heavily-shrunk average so the
  // gap and volatility dominate the forecast instead
  let drift = trend.driftPerMin;
  let contested = false;
  if (trend.driftShortPerMin != null && drift * trend.driftShortPerMin < 0) {
    contested = true;
    drift = 0.25 * (drift + trend.driftShortPerMin);
  }

  // exhaustion: extreme RSI damps drift in its own direction
  if (trend.rsi != null) {
    if (trend.rsi > 70 && drift > 0) drift *= Math.max(0.3, 1 - (trend.rsi - 70) / 40);
    else if (trend.rsi < 30 && drift < 0) drift *= Math.max(0.3, 1 - (30 - trend.rsi) / 40);
  }

  const expectedMove = drift * persist;
  const gap = threshold - price;
  // diffusion variance plus the drift estimate's own uncertainty
  const varMove = trend.volPerMin ** 2 * T + ((trend.driftSE || 0) * persist) ** 2;
  const z = varMove > 0 ? (expectedMove - gap) / Math.sqrt(varMove) : (expectedMove >= gap ? 5 : -5);

  let p = tCDF4(z);
  p = Math.min(Math.max(p, 0.03), 0.97);
  if (forecastSmooth.prob != null && forecastSmooth.threshold === threshold) {
    p = 0.6 * p + 0.4 * forecastSmooth.prob;
  }
  forecastSmooth = { prob: p, threshold };

  return {
    ...trend,
    kalshi: k,
    model: {
      probAbove: Math.round(p * 1000) / 1000,
      threshold,
      benchmark: hasK,
      minutesRemaining: Math.round(T * 10) / 10,
      settleTs,
      z: Math.round(z * 100) / 100,
      expectedMove: Math.round(expectedMove * 100) / 100,
      gap: Math.round(gap * 100) / 100,
      contested,
    },
  };
}

// ---------- Forecast calibration ----------
// Does "70% chance" actually resolve above 70% of the time? The model above
// is only useful if its stated probabilities are honest, not just directionally
// right — this logs one prediction per hourly close (at a fixed lead time, so
// they're comparable to each other) and grades it once the real settlement
// average is known, using the exact same 60-second window Kalshi itself uses.
const CALIB_FILE = path.join(__dirname, "calibration.json");
const CALIB_LEAD_MIN = 10; // log with ~10 minutes left on the clock
const CALIB_MAX_RECORDS = 2000; // ~83 days at one prediction/hour

let calibRecords = [];
try {
  const loaded = JSON.parse(fs.readFileSync(CALIB_FILE, "utf8"));
  if (Array.isArray(loaded)) calibRecords = loaded;
} catch {}

function saveCalibration() {
  try { fs.writeFileSync(CALIB_FILE, JSON.stringify(calibRecords)); }
  catch (e) { console.error("calibration save failed:", e.message); }
}

function maybeLogPrediction(forecast) {
  if (!forecast || forecast.insufficient || !forecast.model) return;
  const m = forecast.model;
  if (m.minutesRemaining == null) return;
  // a narrow window around the target lead time — this runs on a 10s
  // interval, so it will land inside a 1-minute-wide window exactly once
  if (m.minutesRemaining > CALIB_LEAD_MIN || m.minutesRemaining < CALIB_LEAD_MIN - 1) return;
  if (calibRecords.some((r) => r.settleTs === m.settleTs)) return; // already logged this hour
  calibRecords.push({
    settleTs: m.settleTs,
    predictedAt: Date.now(),
    probAbove: m.probAbove,
    threshold: m.threshold,
    price: forecast.currentPrice,
    minutesRemaining: m.minutesRemaining,
    actualAvg: null,
    wasAbove: null,
    resolvedAt: null,
  });
  if (calibRecords.length > CALIB_MAX_RECORDS) calibRecords = calibRecords.slice(-CALIB_MAX_RECORDS);
  saveCalibration();
}

function resolveCalibration() {
  const now = Date.now();
  let changed = false;
  for (const r of calibRecords) {
    if (r.actualAvg != null) continue;
    if (now < r.settleTs + 5000) continue; // give the last capture a moment to land
    const avg = settlementAverage(r.settleTs);
    if (avg == null) continue; // not enough of the window recorded — retry next tick
    r.actualAvg = Math.round(avg * 100) / 100;
    r.wasAbove = avg >= r.threshold;
    r.resolvedAt = now;
    changed = true;
  }
  if (changed) saveCalibration();
}

function computeCalibrationStats() {
  const resolved = calibRecords.filter((r) => r.actualAvg != null);
  const n = resolved.length;
  if (!n) return { n: 0, pending: calibRecords.length, brier: null, buckets: [], tiers: [] };

  let brierSum = 0;
  const buckets = [];
  for (let i = 0; i < 10; i++) buckets.push({ lo: i / 10, hi: (i + 1) / 10, n: 0, sumP: 0, sumOutcome: 0 });
  const tiers = { strong: { n: 0, correct: 0 }, leaning: { n: 0, correct: 0 }, tossup: { n: 0, correct: 0 } };

  for (const r of resolved) {
    const outcome = r.wasAbove ? 1 : 0;
    brierSum += (r.probAbove - outcome) ** 2;
    const bi = Math.min(9, Math.floor(r.probAbove * 10));
    buckets[bi].n++;
    buckets[bi].sumP += r.probAbove;
    buckets[bi].sumOutcome += outcome;
    const edge = Math.abs(r.probAbove - 0.5);
    const tier = edge > 0.25 ? "strong" : edge > 0.1 ? "leaning" : "tossup";
    tiers[tier].n++;
    if ((r.probAbove >= 0.5) === r.wasAbove) tiers[tier].correct++;
  }

  return {
    n,
    pending: calibRecords.length - n,
    brier: Math.round((brierSum / n) * 1000) / 1000,
    buckets: buckets.filter((b) => b.n > 0).map((b) => ({
      range: Math.round(b.lo * 100) + "-" + Math.round(b.hi * 100) + "%",
      n: b.n,
      predictedAvg: Math.round((b.sumP / b.n) * 1000) / 10,
      actualRate: Math.round((b.sumOutcome / b.n) * 1000) / 10,
    })),
    tiers: Object.keys(tiers).map((k) => ({
      tier: k,
      n: tiers[k].n,
      accuracy: tiers[k].n ? Math.round((tiers[k].correct / tiers[k].n) * 1000) / 10 : null,
    })),
  };
}

setInterval(resolveCalibration, 30_000);

// ---------- Kalshi hourly market (public data, no auth) ----------
// KXBTCD is Kalshi's "Bitcoin price above/below at {hour} ET" series — it
// settles at the top of the hour, the exact question the Next Hour Outlook
// answers. Each strike market's price IS the market's probability that
// BTC ≥ strike at close, so interpolating the ladder at our blended price
// gives a market-implied probability directly comparable to the model's.

const KALSHI_API = "https://api.elections.kalshi.com/trade-api/v2";
const KALSHI_SERIES = "KXBTCD";
// Structure (which hourly event is live, the full strike ladder, your
// position list) changes slowly; quotes move constantly. Poll them at
// different rates and batch every fast request into ONE call via the
// markets?tickers= endpoint, so per-second refresh costs ~1 request/sec
// rather than dozens.
const KALSHI_STRUCTURE_MS = Number(process.env.KALSHI_STRUCTURE_MS) || 20_000;
// 400ms, not 1s. Measured end to end against a stubbed Kalshi at 300ms
// round-trip: 1s delivered 1.10 P&L updates/sec, 400ms delivers 2.60/sec with
// zero skipped ticks. Going below that is wasted work — at 250ms the interval
// drops under the round-trip and the loop just churns (47 skips in 20s, and
// no more updates than 400ms). One batched request per tick regardless of how
// many positions are held, so this is ~2.5 reads/sec.
const KALSHI_QUOTE_MS = Number(process.env.KALSHI_QUOTE_MS) || 400;

let kalshiState = { available: false, error: null, updatedAt: 0 };
let kalshiLadder = []; // full strike ladder for the live event, quotes patched in place
let kalshiEvent = null; // { ticker, close }
const kalshiCloseCache = new Map(); // event_ticker -> close_time ms

// Without a timeout, one slow/stuck Kalshi response leaves the fetch pending
// indefinitely — and since the fast quote loop (refreshQuotes) won't start a
// second request while one is in flight, a single hung call freezes position
// repricing until it finally resolves, sometimes minutes later. Bound it so
// a bad request just aborts and the next tick gets a clean shot instead.
const KALSHI_TIMEOUT_MS = 6000;

async function kalshiGET(pathname) {
  const res = await fetch(KALSHI_API + pathname,
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(KALSHI_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`kalshi ${pathname} → ${res.status}`);
  return res.json();
}

function ladderMid(m) {
  const bid = parseFloat(m.yes_bid_dollars), ask = parseFloat(m.yes_ask_dollars);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask <= 0) return null;
  if (ask - bid > 0.2) return null; // spread too wide to mean anything
  return (bid + ask) / 2;
}

// Slow: find the live hourly event and pull its full strike ladder.
async function pollKalshiStructure() {
  try {
    const { events = [] } = await kalshiGET(`/events?series_ticker=${KALSHI_SERIES}&status=open&limit=10`);
    if (!events.length) throw new Error("no open events");

    const now = Date.now();
    for (const e of events) {
      if (!kalshiCloseCache.has(e.event_ticker)) {
        const { markets = [] } = await kalshiGET(`/markets?event_ticker=${e.event_ticker}&limit=1`);
        if (markets.length) kalshiCloseCache.set(e.event_ticker, Date.parse(markets[0].close_time));
      }
    }
    const candidates = events
      .map((e) => ({ ticker: e.event_ticker, close: kalshiCloseCache.get(e.event_ticker) }))
      .filter((e) => e.close && e.close > now)
      .sort((a, b) => a.close - b.close);
    if (!candidates.length) throw new Error("no upcoming close");
    kalshiEvent = candidates[0];

    const { markets = [] } = await kalshiGET(`/markets?event_ticker=${kalshiEvent.ticker}&status=open&limit=200`);
    kalshiLadder = markets
      .filter((m) => m.strike_type === "greater" && m.floor_strike != null)
      .map((m) => ({
        strike: m.floor_strike,
        mid: ladderMid(m),
        bid: parseFloat(m.yes_bid_dollars),
        ask: parseFloat(m.yes_ask_dollars),
        vol: parseFloat(m.volume_fp) || 0,
        subtitle: m.yes_sub_title || m.subtitle,
        ticker: m.ticker,
      }))
      .sort((a, b) => a.strike - b.strike);

    recomputeKalshiState();
  } catch (e) {
    kalshiState = { ...kalshiState, available: false, error: e.message, updatedAt: Date.now() };
  }
}

// Derive the displayed state from whatever quotes the ladder currently holds.
function recomputeKalshiState() {
  const price = benchmarkPrice();
  let implied = null, below = null, above = null;
  if (price != null) {
    for (const r of kalshiLadder) {
      if (r.mid == null) continue;
      if (r.strike <= price) below = r;
      else { above = r; break; }
    }
    if (below && above) {
      const frac = (price - below.strike) / (above.strike - below.strike);
      implied = below.mid + (above.mid - below.mid) * frac;
    } else if (below) implied = below.mid;
    else if (above) implied = above.mid;
  }
  const nearest = below && above
    ? (price - below.strike <= above.strike - price ? below : above)
    : below || above || null;

  kalshiState = {
    available: implied != null,
    error: null,
    updatedAt: Date.now(),
    eventTicker: kalshiEvent ? kalshiEvent.ticker : null,
    closeTime: kalshiEvent ? kalshiEvent.close : null,
    impliedProbAbove: implied != null ? Math.round(implied * 1000) / 1000 : null,
    refPrice: price,
    nearestStrike: nearest
      ? { strike: nearest.strike, subtitle: nearest.subtitle, bid: nearest.bid, ask: nearest.ask, vol: nearest.vol, ticker: nearest.ticker }
      : null,
  };
  return { below, above };
}

// Fast: one batched request refreshing only the quotes that are on screen —
// the two strikes bracketing the current price, plus every held position.
// setInterval fires on a timer, not on completion. Without a guard a request
// slower than the interval stacks up behind the next one, and two in flight
// can land out of order — an older quote overwriting a newer one, which shows
// up as P&L that jumps backwards or sits still. Skip the tick instead, and
// keep the counters so the real cadence is measurable rather than assumed.
let quoteInFlight = false;
let quoteStats = { lastOkAt: null, lastMs: null, skipped: 0, errors: 0, ticks: 0 };

async function refreshQuotes() {
  if (quoteInFlight) { quoteStats.skipped++; return; }
  quoteInFlight = true;
  quoteStats.ticks++;
  const startedAt = Date.now();
  try {
    const { below, above } = recomputeKalshiState();
    const wanted = new Set();
    if (below) wanted.add(below.ticker);
    if (above) wanted.add(above.ticker);
    for (const r of portfolioState.positions || []) if (r.ticker) wanted.add(r.ticker);
    if (!wanted.size) return; // finally{} still clears quoteInFlight

    const { markets = [] } = await kalshiGET(
      `/markets?tickers=${encodeURIComponent([...wanted].join(","))}&limit=${wanted.size}`
    );
    if (!markets.length) return;

    const byTicker = new Map(markets.map((m) => [m.ticker, m]));
    for (const row of kalshiLadder) {
      const m = byTicker.get(row.ticker);
      if (!m) continue;
      row.bid = parseFloat(m.yes_bid_dollars);
      row.ask = parseFloat(m.yes_ask_dollars);
      row.mid = ladderMid(m);
      row.vol = parseFloat(m.volume_fp) || row.vol;
    }
    recomputeKalshiState();
    repricePortfolio(byTicker);
    quoteStats.lastMs = Date.now() - startedAt;
    quoteStats.lastOkAt = Date.now();
    broadcast({ type: "kalshi", kalshi: kalshiState, portfolio: portfolioState, brti: brtiPublic(), quote: quoteSnapshot() });
  } catch (e) {
    quoteStats.errors++;
    kalshiState = { ...kalshiState, error: e.message };
  } finally {
    quoteInFlight = false;
  }
}

// What the quote loop is actually achieving, as opposed to what the interval
// asks for: if Kalshi round-trips slower than KALSHI_QUOTE_MS from wherever
// this runs, `skipped` climbs and the true refresh rate is lastMs, not 1s.
function quoteSnapshot() {
  return {
    intervalMs: KALSHI_QUOTE_MS,
    portfolioPollMs: PORTFOLIO_POLL_MS,
    lastRoundTripMs: quoteStats.lastMs,
    ageMs: quoteStats.lastOkAt ? Date.now() - quoteStats.lastOkAt : null,
    ticks: quoteStats.ticks,
    skipped: quoteStats.skipped,
    errors: quoteStats.errors,
  };
}

setInterval(pollKalshiStructure, KALSHI_STRUCTURE_MS);
setInterval(refreshQuotes, KALSHI_QUOTE_MS);
pollKalshiStructure();

// ---------- Kalshi portfolio (optional — needs API credentials) ----------
// Set KALSHI_API_KEY_ID and KALSHI_PRIVATE_KEY_PATH (same env vars the
// Python lab uses) and the ticker shows your open contracts marked to the
// live bid, plus cash. Without credentials this whole module is inert.
// Request signing: RSA-PSS/SHA256 over "{timestamp_ms}{METHOD}{path}",
// query string excluded from the signed path — same scheme as
// lab/kalshi_client.py.

const KALSHI_KEY_ID = process.env.KALSHI_API_KEY_ID || null;
const KALSHI_KEY_PATH = process.env.KALSHI_PRIVATE_KEY_PATH || null;
// Selling places REAL orders against a REAL account, and this page is
// reachable by anyone who knows the hostname. It is therefore off unless
// SELL_PIN is set, and every sell must carry that PIN — which lives only
// in the server's environment, never in the page source.
const SELL_PIN = process.env.SELL_PIN || null;
// Position *structure* (which contracts you hold, cost basis, cash) only
// changes when you trade or a market settles; the fast quote tick handles
// marking those positions to market every second.
const PORTFOLIO_POLL_MS = Number(process.env.KALSHI_PORTFOLIO_MS) || 15_000;

let kalshiPrivateKey = null;
let kalshiKeyLoadError = null;
if (KALSHI_KEY_ID && KALSHI_KEY_PATH) {
  try {
    kalshiPrivateKey = crypto.createPrivateKey(fs.readFileSync(KALSHI_KEY_PATH));
    console.log("Kalshi portfolio: credentials loaded");
  } catch (e) {
    kalshiKeyLoadError = e.message;
    console.error("Kalshi portfolio: could not load private key:", e.message);
  }
}

// Why the feature is off, safe to hand to the page — never key material,
// only whether the pieces were present and what happened loading them. This
// is a personal dashboard, not a shared product with a legitimate "off"
// state: when it is off, that is always something to fix, not something to
// stay quiet about the way a genuinely optional feature would.
function portfolioDisabledReason() {
  if (KALSHI_KEY_ID && kalshiPrivateKey) return null; // enabled — nothing to explain
  if (!KALSHI_KEY_ID) return "KALSHI_API_KEY_ID is not set on the server";
  if (!KALSHI_KEY_PATH) return "KALSHI_PRIVATE_KEY_PATH is not set on the server";
  if (kalshiKeyLoadError) return "private key at " + KALSHI_KEY_PATH + " failed to load: " + kalshiKeyLoadError;
  return "Kalshi credentials were not loaded";
}

let portfolioState = {
  enabled: !!(KALSHI_KEY_ID && kalshiPrivateKey),
  disabledReason: portfolioDisabledReason(),
  sellEnabled: !!(KALSHI_KEY_ID && kalshiPrivateKey && SELL_PIN),
  updatedAt: 0,
  error: null,
  cash: null,
  positions: null,
  positionsValue: null,
  totalValue: null,
};
if (portfolioState.sellEnabled) console.log("Kalshi selling: ENABLED (PIN required per order)");

function kalshiSignHeaders(method, signPath) {
  const ts = String(Date.now());
  const sig = crypto.sign("sha256", Buffer.from(ts + method + signPath), {
    key: kalshiPrivateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return {
    "KALSHI-ACCESS-KEY": KALSHI_KEY_ID,
    "KALSHI-ACCESS-SIGNATURE": sig.toString("base64"),
    "KALSHI-ACCESS-TIMESTAMP": ts,
  };
}

async function kalshiAuthGET(pathname) {
  const signPath = "/trade-api/v2" + pathname.split("?")[0];
  const res = await fetch(KALSHI_API + pathname, {
    headers: { Accept: "application/json", ...kalshiSignHeaders("GET", signPath) },
    signal: AbortSignal.timeout(KALSHI_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`kalshi auth ${pathname.split("?")[0]} → ${res.status}`);
  return res.json();
}

// Kalshi errors come back as {error:{code,message,details}} — flatten that
// to something readable instead of "[object Object]".
function kalshiErrText(json, text) {
  const e = json && json.error;
  if (e && typeof e === "object") {
    return [e.code, e.message].filter(Boolean).join(": ") || JSON.stringify(e);
  }
  if (typeof e === "string") return e;
  if (json && json.message) return json.message;
  return (text || "").slice(0, 300);
}

async function kalshiAuthPOST(base, pathname, body) {
  const signPath = "/trade-api/v2" + pathname.split("?")[0];
  const res = await fetch(base + pathname, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...kalshiSignHeaders("POST", signPath),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    console.error("Kalshi order response:", res.status, text.slice(0, 500));
    throw new Error(`kalshi ${res.status}: ${kalshiErrText(json, text)}`);
  }
  return json;
}

// Close an entire open position at the going price.
//
// Uses Kalshi's V2 order API. The old /portfolio/orders endpoint now
// returns 410 deprecated_v1_order_endpoint. V2 differs in three ways that
// matter here:
//   * different host (external-api.kalshi.com) and path
//   * everything is expressed on the YES leg: side "ask" = sell YES,
//     side "bid" = buy YES. Holding NO is short YES, so closing a NO
//     position means BUYING yes.
//   * count and price are fixed-point strings, price in DOLLARS not cents
//
// Priced to cross the spread so it fills right away — hit the yes bid when
// selling yes, lift the yes ask when buying back yes — with
// immediate_or_cancel so nothing is left resting, and reduce_only so a
// mistake here can only ever shrink a position, never open a new one.
const KALSHI_TRADE_API = "https://external-api.kalshi.com/trade-api/v2";
const BUY_COUNT = Number(process.env.BUY_COUNT || 10);

// action "sell" closes the whole position; "buy" adds BUY_COUNT more of
// the side already held. Everything is quoted on the YES leg, and each
// order is priced to cross so it fills immediately:
//
//   hold YES, sell -> ask @ yes_bid      hold YES, buy -> bid @ yes_ask
//   hold NO,  sell -> bid @ yes_ask      hold NO,  buy -> ask @ yes_bid
//
// (buying NO *is* selling YES, so the NO rows are the mirror image; the
// prices reconcile exactly against the no leg, e.g. 1 - yes_bid = no_ask)
async function tradePosition(ticker, action) {
  const row = (portfolioState.positions || []).find((r) => r.ticker === ticker);
  if (!row) throw new Error("no such open position");
  if (action === "sell" && (!Number.isFinite(row.count) || row.count <= 0)) {
    throw new Error("position quantity unknown");
  }

  const { market } = await kalshiGET(`/markets/${encodeURIComponent(ticker)}`);
  if (!market) throw new Error("market not found");
  if (market.status && market.status !== "active") throw new Error(`market is ${market.status}`);

  const holdingYes = row.side === "yes";
  const selling = action === "sell";
  const orderSide = selling ? (holdingYes ? "ask" : "bid") : (holdingYes ? "bid" : "ask");
  const priceKey = selling ? (holdingYes ? "yes_bid" : "yes_ask") : (holdingYes ? "yes_ask" : "yes_bid");
  const price = money(market, priceKey);
  if (price == null || price <= 0 || price >= 1) throw new Error("no usable quote to trade against");

  // The order is priced on the YES leg because that is how V2 quotes
  // everything, but the number shown back to the user has to be the price
  // on the side they actually hold. For a NO position those are opposites:
  // buying NO is selling YES, so a $0.40 yes-leg order means paying $0.60
  // per NO contract. Reporting the raw order price made a 60c fill read as
  // "Bought 10 @ 40c".
  const shownPrice = holdingYes ? price : 1 - price;

  const count = selling ? row.count : BUY_COUNT;
  const order = {
    ticker,
    side: orderSide,
    count: String(count),
    price: price.toFixed(2),
    time_in_force: "immediate_or_cancel",
    self_trade_prevention_type: "taker_at_cross",
    client_order_id: crypto.randomUUID(),
  };
  // reduce_only guarantees a sell can never accidentally open a position.
  // A buy is meant to increase one, so it cannot use that guard — its
  // protection is the fixed lot size: BUY_COUNT contracts cap out at $1
  // each, so the most a single tap can ever commit is BUY_COUNT dollars.
  if (selling) order.reduce_only = true;

  console.log(
    `${action.toUpperCase()} ${row.side.toUpperCase()} x${count} ${ticker} -> ` +
    `${orderSide} @ $${order.price} yes-leg (= ${Math.round(shownPrice * 100)}c on the ${row.side} leg)`
  );
  const resp = await kalshiAuthPOST(KALSHI_TRADE_API, "/portfolio/events/orders", order);
  const filled = resp && (resp.fill_count != null ? resp.fill_count : null);
  console.log("  order ack:", JSON.stringify(resp));
  await pollPortfolio(); // refresh immediately so the card reflects the trade
  return {
    ok: true,
    action,
    ticker,
    side: row.side,
    count,
    priceCents: Math.round(shownPrice * 100),      // on the side actually held
    orderPriceCents: Math.round(price * 100),      // the yes-leg price sent to Kalshi
    filled,
    order: resp,
  };
}

// Opens a brand-new position on any strike — the counterpart to
// tradePosition() above, which only ever acts on a position already held.
// Same YES-leg pricing convention (buying NO is selling YES, priced to
// cross so it fills immediately), but deliberately NOT reduce_only, since
// opening exposure is the entire point. It also takes a user-chosen count
// rather than a fixed lot, so the one safety rail left is a hard ceiling
// (MAX_OPEN_COUNT) against a fat-fingered quantity — everything else
// (PIN, confirm-twice on the client, IOC so nothing rests) is unchanged.
const MAX_OPEN_COUNT = Number(process.env.MAX_OPEN_COUNT || 500);

async function openPosition(ticker, side, count) {
  if (side !== "yes" && side !== "no") throw new Error("side must be yes or no");
  if (!Number.isInteger(count) || count <= 0) throw new Error("count must be a positive whole number");
  if (count > MAX_OPEN_COUNT) throw new Error(`count exceeds the ${MAX_OPEN_COUNT}-contract cap (MAX_OPEN_COUNT)`);

  const { market } = await kalshiGET(`/markets/${encodeURIComponent(ticker)}`);
  if (!market) throw new Error("market not found");
  if (market.status && market.status !== "active") throw new Error(`market is ${market.status}`);

  const buyingYes = side === "yes";
  const orderSide = buyingYes ? "bid" : "ask";
  const priceKey = buyingYes ? "yes_ask" : "yes_bid";
  const price = money(market, priceKey);
  if (price == null || price <= 0 || price >= 1) throw new Error("no usable quote to trade against");
  const shownPrice = buyingYes ? price : 1 - price;

  const order = {
    ticker,
    side: orderSide,
    count: String(count),
    price: price.toFixed(2),
    time_in_force: "immediate_or_cancel",
    self_trade_prevention_type: "taker_at_cross",
    client_order_id: crypto.randomUUID(),
  };

  console.log(
    `OPEN ${side.toUpperCase()} x${count} ${ticker} -> ${orderSide} @ $${order.price} yes-leg ` +
    `(= ${Math.round(shownPrice * 100)}c on the ${side} leg)`
  );
  const resp = await kalshiAuthPOST(KALSHI_TRADE_API, "/portfolio/events/orders", order);
  const filled = resp && (resp.fill_count != null ? resp.fill_count : null);
  console.log("  order ack:", JSON.stringify(resp));
  await pollPortfolio(); // refresh immediately so the new position shows up
  return {
    ok: true,
    action: "open",
    ticker,
    side,
    count,
    priceCents: Math.round(shownPrice * 100),
    orderPriceCents: Math.round(price * 100),
    filled,
    order: resp,
  };
}

function dollars(obj, dollarsKey, centsKey) {
  const d = parseFloat(obj?.[dollarsKey]);
  if (Number.isFinite(d)) return d;
  const c = obj?.[centsKey];
  return typeof c === "number" ? c / 100 : null;
}

// This API version reports quantities under _fp-suffixed keys
// (volume_fp, open_interest_fp, ...) and prices under _dollars, but the
// exact key varies by endpoint and version. Take the first key that
// actually parses to a finite number rather than betting on one name —
// reading a key that doesn't exist yields undefined, and Math.abs(undefined)
// is NaN, which JSON.stringify turns into null ("NO xnull" on the card).
function firstNum(obj, ...keys) {
  for (const k of keys) {
    const v = parseFloat(obj?.[k]);
    if (Number.isFinite(v)) return v;
  }
  return null;
}

// Money fields come as either "<base>_dollars" (a decimal string) or a bare
// "<base>" in integer cents, depending on endpoint and API version.
function money(obj, base) {
  const d = parseFloat(obj?.[`${base}_dollars`]);
  if (Number.isFinite(d)) return d;
  const c = parseFloat(obj?.[base]);
  if (Number.isFinite(c)) return c / 100;
  return null;
}

// ---------- settlement ----------
// A binary contract does not trade at the end — it RESOLVES, paying $1 on the
// winning side and $0 on the losing one. A closed market's bid is 0 on both
// sides, so marking a held position to the bid the way an open one is marked
// reports a winner as a total loss: value $0, P&L equal to the whole stake.
// That is what happened to a NO position on "$64,300 or above" when the
// benchmark settled at $64,281 — it won, and the card showed it wiped out.

function marketResult(m) {
  const r = String(m?.result || "").toLowerCase();
  return r === "yes" || r === "no" ? r : null;
}

function marketClosed(m, closeTime) {
  if (/closed|settled|finalized|determined/i.test(String(m?.status || ""))) return true;
  return closeTime != null && Date.now() >= closeTime;
}

// The settlement figure for an hour: the mean of the sixty benchmark prints
// before it. Same window Kalshi settles on, computed from the ticks this
// server recorded, so an outcome can be called in the gap between the market
// closing and Kalshi publishing its result.
function settlementAverage(closeMs) {
  if (!closeMs) return null;
  const vals = secondTicks.filter((p) => p.t >= closeMs - 60_000 && p.t < closeMs).map((p) => p.avg);
  if (vals.length < 30) return null; // too little of the window to call it
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

// true = this position won, false = lost, null = can't tell yet.
function provisionalOutcome(r) {
  if (r.strike == null || !r.strikeDir) return null;
  const s = settlementAverage(r.closeTime);
  if (s == null) return null;
  const yesWon = r.strikeDir === "above" ? s >= r.strike : s < r.strike;
  return r.side === "yes" ? yesWon : !yesWon;
}

// Mark every held position to the live bid on its own side and derive
// unrealized P&L against its cost basis. Called on the fast quote tick, so
// values and P&L move in step with the market rather than once a poll.
function repricePortfolio(byTicker) {
  const rows = portfolioState.positions;
  if (!rows || !rows.length) return;
  let posValue = 0, totalPnl = 0, anyPnl = false;
  for (const r of rows) {
    const m = byTicker && byTicker.get(r.ticker);
    // The fast batch returns the whole market, not just its quote, so
    // resolution state refreshes every second here instead of waiting on the
    // 15s portfolio poll — a settled market is recognised, and a win
    // announced, within a second of Kalshi publishing it.
    if (m) {
      const res = marketResult(m);
      if (res) r.result = res;
      if (m.status) r.status = m.status;
      r.closed = marketClosed(m, r.closeTime);
    } else if (!r.closed) {
      r.closed = marketClosed(null, r.closeTime); // close_time alone can decide it
    }
    if (r.result || r.closed) r.settleAvg = settlementAverage(r.closeTime);
    if (r.result) {
      // Kalshi has published the outcome — that is the price, full stop
      r.won = r.side === r.result;
      r.perContract = r.won ? 1 : 0;
      r.resolved = true;
      r.pending = false;
    } else if (r.closed) {
      // closed but not yet published: call it from our own settlement window
      // and say plainly that it is provisional
      r.resolved = false;
      r.pending = true;
      r.won = provisionalOutcome(r);
      r.perContract = r.won == null ? null : (r.won ? 1 : 0);
    } else {
      r.resolved = false;
      r.pending = false;
      r.won = null;
      if (m) {
        const per = money(m, r.side === "yes" ? "yes_bid" : "no_bid");
        if (per != null) r.perContract = per;
      }
    }
    if (r.perContract != null && Number.isFinite(r.count)) {
      const v = r.count * r.perContract;
      r.value = Math.round(v * 100) / 100;
      posValue += v;
      if (r.costBasis != null) {
        r.pnl = Math.round((v - r.costBasis) * 100) / 100;
        r.pnlPct = r.costBasis > 0 ? Math.round((r.pnl / r.costBasis) * 1000) / 10 : null;
        totalPnl += v - r.costBasis;
        anyPnl = true;
      }
    }
  }
  portfolioState = {
    ...portfolioState,
    positions: rows,
    positionsValue: Math.round(posValue * 100) / 100,
    totalValue: portfolioState.cash != null ? Math.round((portfolioState.cash + posValue) * 100) / 100 : null,
    unrealizedPnl: anyPnl ? Math.round(totalPnl * 100) / 100 : null,
    updatedAt: Date.now(),
  };
}

const warnedFractional = new Set();
const RESOLVED_HOLD_MS = Number(process.env.KALSHI_RESOLVED_HOLD_MS) || 120_000;
const resolvedMemo = new Map(); // ticker -> { row, until }

async function pollPortfolio() {
  if (!portfolioState.enabled) return;
  try {
    // This endpoint returns POSITION HISTORY, not just what is open now, so
    // ask it to filter. Without settlement_status=unsettled every market ever
    // traded comes back and — now that the quantity field parses to a non-zero
    // number for those old rows rather than undefined — every one of them
    // rendered as a settled loss. Hours of them, stacked up on the card.
    const [bal, pos] = await Promise.all([
      kalshiAuthGET("/portfolio/balance"),
      kalshiAuthGET("/portfolio/positions?limit=200&settlement_status=unsettled")
        .catch(() => kalshiAuthGET("/portfolio/positions?limit=200")),
    ]);
    const cash = dollars(bal, "balance_dollars", "balance");

    const open = (pos.market_positions || [])
      .map((p) => ({ p, qty: firstNum(p, "position", "position_fp", "quantity", "quantity_fp") }))
      .filter((r) => r.qty != null && r.qty !== 0);

    // Contract counts are whole numbers. A fractional one means the field we
    // picked is fixed-point at some scale we have not accounted for, and that
    // scale flows straight into the payout ($1 x count), so log the raw
    // payload once rather than quietly reporting the wrong money.
    for (const { p, qty } of open) {
      if (Number.isInteger(qty) || warnedFractional.has(p.ticker)) continue;
      warnedFractional.add(p.ticker);
      console.warn(
        `Kalshi position ${p.ticker}: quantity parsed as ${qty}, which is not a whole ` +
        `number of contracts. Raw fields: ` +
        JSON.stringify(Object.fromEntries(Object.entries(p).filter(([k]) => /position|quantity|exposure|traded|pnl|fp$/i.test(k))))
      );
    }

    const rows = [];
    for (const { p, qty } of open.slice(0, 20)) {
      let m = null;
      try { m = (await kalshiGET(`/markets/${p.ticker}`)).market; } catch {}
      const side = qty > 0 ? "yes" : "no";
      const count = Math.abs(qty);
      const per = m ? money(m, side === "yes" ? "yes_bid" : "no_bid") : null;
      // What the open position cost: market_exposure is the standard field;
      // fall back to total_traded net of realized P&L. Left null when it
      // can't be determined, so the UI shows no P&L rather than a wrong one.
      let costBasis = money(p, "market_exposure");
      if (costBasis == null) {
        const traded = money(p, "total_traded");
        const realized = money(p, "realized_pnl");
        if (traded != null) costBasis = traded - (realized || 0);
      }
      if (costBasis != null) costBasis = Math.abs(costBasis);
      const label = m
        ? (m.title && m.yes_sub_title && !/^yes$/i.test(m.yes_sub_title)
            ? m.yes_sub_title
            : (m.title || m.yes_sub_title || m.subtitle || p.ticker))
        : p.ticker;

      // A compact strike for the row: "$65,000+" / "$65,000-" instead of
      // "$65,000 or above", which overflows the row and gets ellipsised.
      // Taken from the market's own numeric strike rather than parsed out
      // of the label text. Range markets (both a floor and a cap) can't be
      // expressed as one strike, so those keep the full label.
      let strike = null, strikeDir = null;
      if (m) {
        const floorS = firstNum(m, "floor_strike");
        const capS = firstNum(m, "cap_strike");
        const st = String(m.strike_type || "");
        if (/^greater/.test(st) && floorS != null) { strike = floorS; strikeDir = "above"; }
        else if (/^less/.test(st) && capS != null) { strike = capS; strikeDir = "below"; }
        else if (floorS != null && capS == null) { strike = floorS; strikeDir = "above"; }
        else if (capS != null && floorS == null) { strike = capS; strikeDir = "below"; }
      }

      const closeTime = m ? Date.parse(m.close_time) || null : null;
      // Second line of defence, in case settlement_status is not honoured by
      // this API version: a market that closed longer ago than the hold window
      // has had its outcome shown already and is simply history now.
      if (closeTime != null && Date.now() - closeTime > RESOLVED_HOLD_MS) continue;
      rows.push({
        ticker: p.ticker,
        subtitle: label,
        strike,
        strikeDir,
        closeTime,
        side,
        count,
        perContract: per,
        value: per != null ? Math.round(count * per * 100) / 100 : null,
        costBasis,
        avgCost: costBasis != null && count > 0 ? Math.round((costBasis / count) * 100) / 100 : null,
        pnl: null,
        pnlPct: null,
        status: m ? m.status || null : null,
        result: marketResult(m),
        closed: marketClosed(m, closeTime),
      });
    }

    // A settled position drops out of Kalshi's list the moment it pays out,
    // which would blink the result off the screen at the exact moment it
    // becomes interesting. Hold a decided row for a couple of minutes so the
    // outcome can actually be read.
    const now = Date.now();
    for (const prev of portfolioState.positions || []) {
      if (prev.won == null) continue;
      if (rows.some((r) => r.ticker === prev.ticker)) continue;
      // Anchor the hold to the MARKET'S OWN CLOSE TIME, never to "now".
      // portfolioState.positions already contains the rows this memo added on
      // the previous poll, so deriving the expiry from the current time made
      // every poll push it forward again: the row kept itself alive forever
      // and last hour's settled position never cleared. Anchored to close
      // time the expiry is a fixed instant, so re-setting it is a no-op and
      // it agrees with the close-time filter above — everything decided is
      // visible until close + RESOLVED_HOLD_MS, then gone.
      const until = (prev.closeTime || now) + RESOLVED_HOLD_MS;
      resolvedMemo.set(prev.ticker, { row: { ...prev, settledOut: true }, until });
    }
    for (const [ticker, entry] of resolvedMemo) {
      if (entry.until <= now) { resolvedMemo.delete(ticker); continue; }
      if (!rows.some((r) => r.ticker === ticker)) rows.push(entry.row);
    }

    portfolioState = { ...portfolioState, enabled: true, error: null, cash, positions: rows };
    repricePortfolio(null); // derive values/P&L from the quotes just fetched
    broadcast({ type: "portfolio", ...portfolioState });
  } catch (e) {
    console.error("Kalshi portfolio poll:", e.message);
    portfolioState = { ...portfolioState, error: e.message, updatedAt: Date.now() };
  }
}
if (portfolioState.enabled) {
  setInterval(pollPortfolio, PORTFOLIO_POLL_MS);
  pollPortfolio();
}

// ---------- CF Benchmarks BRTI (the price Kalshi actually settles on) ----------
// Kalshi's hourly BTC markets do NOT settle on Coinbase or Bitstamp. Their
// rules read: "the simple average of the sixty seconds of CF Benchmarks'
// BRTI before {hour}". So the Coinbase/Bitstamp blend is only a proxy for
// the number that decides these markets. Kalshi republishes the BRTI feed,
// including the trailing 60-second average — i.e. the settlement figure
// itself — over an authenticated WebSocket, so the same credentials that
// read the portfolio also get us the real index.
//
// Requires credentials; without them this stays inert and the page simply
// does not show BRTI.

// The docs give the URL as .../cfbenchmarks_value, but that path 404s.
// Probing showed only /trade-api/ws/v2 exists (401 unauthenticated), so the
// value feed is a CHANNEL on Kalshi's main socket, not its own endpoint.
const BRTI_WS = "wss://external-api-ws.kalshi.com/trade-api/ws/v2";
const BRTI_SIGN_PATH = "/trade-api/ws/v2";

let brtiState = {
  enabled: !!(KALSHI_KEY_ID && kalshiPrivateKey),
  connected: false, // socket handshake succeeded
  subscribed: false, // server acknowledged the channel subscription
  value: null,      // latest BRTI print
  ts: null,
  avg60: null,      // trailing 60s average — what settlement uses
  avg60Window: null,
  error: null,
  lastMsg: null,    // last frame seen, so a stuck feed can be diagnosed
  aliveAt: null,    // last time ANY frame arrived — watchdog below uses this,
                     // not ts, so a stall is caught even before a real value
                     // ever comes in (and reconnects a socket that goes
                     // silent without ever firing close/error — ws's own
                     // ping/pong won't save you if the peer just stops
                     // responding without tearing down the TCP connection)
};

let brtiSocket = null, brtiDelay = 1000;

function connectBRTI() {
  if (!brtiState.enabled) return;
  let headers;
  try {
    headers = kalshiSignHeaders("GET", BRTI_SIGN_PATH);
  } catch (e) {
    brtiState = { ...brtiState, error: "signing failed: " + e.message };
    return;
  }
  brtiSocket = new WebSocket(BRTI_WS, { headers });

  brtiSocket.on("open", () => {
    brtiDelay = 1000;
    brtiState = { ...brtiState, connected: true, error: null, aliveAt: Date.now() };
    console.log("BRTI: socket open, sending subscribe attempts");
    // The docs and the live endpoint have already disagreed once (the
    // documented URL 404s), so send both documented shapes. Whichever the
    // server doesn't understand comes back as an error we log; the other
    // starts the stream.
    const attempts = [
      { id: 1, cmd: "subscribe", params: { channels: ["cfbenchmarks_value"], index_ids: ["BRTI"] } },
      { type: "subscribe", channel: "cfbenchmarks_value", index_ids: ["BRTI"] },
    ];
    attempts.forEach((a, i) => {
      setTimeout(() => {
        if (brtiSocket && brtiSocket.readyState === WebSocket.OPEN && !brtiState.subscribed) {
          console.log("BRTI -> subscribe attempt " + (i + 1) + ":", JSON.stringify(a));
          try { brtiSocket.send(JSON.stringify(a)); } catch {}
        }
      }, i * 1500);
    });
  });

  brtiSocket.on("message", (raw) => {
    brtiState.aliveAt = Date.now();
    const text = raw.toString();
    let m;
    try { m = JSON.parse(text); } catch { return; }

    // Log every distinct frame type once so a stuck feed is diagnosable
    // from the server log rather than guessing.
    const kind = m.type || m.cmd || "?";
    if (kind !== "cfbenchmarks_value") console.log("BRTI <-", text.slice(0, 300));
    brtiState.lastMsg = text.slice(0, 200);

    if (m.type === "subscribed" || m.type === "ok" || (m.msg && m.msg.sid != null && m.type !== "cfbenchmarks_value")) {
      brtiState.subscribed = true;
      return;
    }
    if (m.type === "error" || m.error) {
      brtiState.error = text.slice(0, 200);
      return;
    }
    if (m.type !== "cfbenchmarks_value") return;

    brtiState.subscribed = true;
    // envelope has been seen as {type, msg:{...}}; tolerate a flat shape too
    const msg = m.msg || m;
    if (msg.index_id && msg.index_id !== "BRTI") return;

    // msg.data arrives as a JSON *string* — the docs call it the "raw CF
    // Benchmarks frame" and mean that literally:
    //   "data":"{\"type\":\"value\",\"id\":\"BRTI\",\"value\":\"64071.14\"}"
    // (the same double-encoding Bitstamp's feed uses above)
    let frame = msg.data;
    if (typeof frame === "string") {
      try { frame = JSON.parse(frame); } catch { frame = {}; }
    }
    if (!frame || typeof frame !== "object") frame = {};
    const v = parseFloat(frame.value != null ? frame.value : msg.value);
    if (Number.isFinite(v)) {
      brtiState.value = v;
      brtiState.ts = Date.now();
      brtiState.error = null;
      recordTick(v);
    }
    const a = msg.avg_60s_data;
    if (a) {
      const av = parseFloat(a.value != null ? a.value : a.average);
      if (Number.isFinite(av)) brtiState.avg60 = av;
      if (a.window_size != null) brtiState.avg60Window = a.window_size;
    }
  });

  brtiSocket.on("close", (code) => {
    brtiState = { ...brtiState, connected: false, subscribed: false };
    console.log(`BRTI feed disconnected (${code}), retrying in ${brtiDelay}ms`);
    setTimeout(connectBRTI, brtiDelay);
    brtiDelay = Math.min(brtiDelay * 2, 30000);
  });

  brtiSocket.on("error", (err) => {
    brtiState = { ...brtiState, error: err.message };
    console.error("BRTI feed socket error:", err.message);
    try { brtiSocket.terminate(); } catch {}
  });
}
if (brtiState.enabled) connectBRTI();

// Same watchdog idea as the Coinbase/Bitstamp feeds above (STALE_MS) — a
// socket can go silently dead (peer stops responding without ever sending
// a close frame) and ws has no built-in timeout for that, so this is the
// only thing that notices and forces a reconnect. Matters more here than
// for the exchange feeds: headlinePrice() shows BRTI's value with no
// fallback once it's configured, so a zombied BRTI socket means the
// displayed price freezes on its last print indefinitely instead of just
// degrading to a different number.
const BRTI_STALE_MS = 30_000;
setInterval(() => {
  if (!brtiState.enabled) return;
  if (brtiState.connected && brtiState.aliveAt && Date.now() - brtiState.aliveAt > BRTI_STALE_MS) {
    console.log("BRTI feed stale, forcing reconnect");
    try { brtiSocket.terminate(); } catch {}
  }
}, BRTI_STALE_MS);

// ---------- history bucketing for chart ranges ----------

function bucketize(data, bucketCount) {
  const clean = data.filter(Boolean);
  if (!clean.length) return [];
  if (clean.length <= bucketCount) {
    return clean.map((p) => ({ t: p.t, avg: p.avg, high: p.high ?? p.avg, low: p.low ?? p.avg, vol: p.vol || 0 }));
  }
  const bucketSize = clean.length / bucketCount;
  const out = [];
  for (let i = 0; i < bucketCount; i++) {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(Math.floor((i + 1) * bucketSize), start + 1);
    const slice = clean.slice(start, end);
    if (!slice.length) continue;
    let high = -Infinity, low = Infinity, sum = 0, vol = 0;
    for (const p of slice) {
      const h = p.high ?? p.avg, l = p.low ?? p.avg;
      if (h > high) high = h;
      if (l < low) low = l;
      sum += p.avg;
      vol += p.vol || 0;
    }
    out.push({ t: slice[slice.length - 1].t, avg: sum / slice.length, high, low, vol });
  }
  return out;
}

function getHistory(range) {
  const now = Date.now();
  if (range === "2m") {
    const cutoff = now - 2 * 60 * 1000;
    const ticks = secondTicks.filter((p) => p.t >= cutoff);
    // Same backfill as "5m"/"1h" below, scaled down further.
    const from = ticks.length ? ticks[0].t : now;
    const bars = minuteBars
      .concat(currentBar ? [currentBar] : [])
      .filter((b) => b.t >= cutoff && b.t < from);
    // 120 seconds of data at 1 tick/sec is <=120 points, so bucketize
    // returns it untouched — full second resolution.
    return bucketize(bars.concat(ticks), 120);
  }
  if (range === "5m") {
    const cutoff = now - 5 * 60 * 1000;
    const ticks = secondTicks.filter((p) => p.t >= cutoff);
    // Same backfill as "1h" below, scaled down: secondTicks covers a full
    // hour under normal operation, so this only matters in the few minutes
    // right after a restart, when the tick buffer has not caught up yet.
    const from = ticks.length ? ticks[0].t : now;
    const bars = minuteBars
      .concat(currentBar ? [currentBar] : [])
      .filter((b) => b.t >= cutoff && b.t < from);
    // 300 seconds of data at 1 tick/sec is <=300 points, so bucketize
    // returns it untouched — full second resolution, which is the point of
    // a zoomed-in range rather than a cropped view of the same coarse line.
    return bucketize(bars.concat(ticks), 300);
  }
  if (range === "1h") {
    const cutoff = now - 60 * 60 * 1000;
    const ticks = secondTicks.filter((p) => p.t >= cutoff);
    // secondTicks is capped at a COUNT, not a duration: 3600 entries that,
    // across restarts and downtime, can span a whole day rather than the last
    // hour. Whatever part of the window it doesn't reach back to gets filled
    // from the 1-minute bars, which cover 24h and survive the same gaps. The
    // left of the chart then degrades to minute resolution instead of going
    // blank — the fixed-width axis makes that emptiness visible, honestly, but
    // there is no reason to show nothing when coarser data is right there.
    const from = ticks.length ? ticks[0].t : now;
    const bars = minuteBars
      .concat(currentBar ? [currentBar] : [])
      .filter((b) => b.t >= cutoff && b.t < from);
    return bucketize(bars.concat(ticks), 300);
  }
  if (range === "3h") {
    const cutoff = now - 3 * 60 * 60 * 1000;
    const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
    return bucketize(bars, 300);
  }
  if (range === "6h") {
    const cutoff = now - 6 * 60 * 60 * 1000;
    const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
    return bucketize(bars, 360);
  }
  if (range === "12h") {
    const cutoff = now - 12 * 60 * 60 * 1000;
    const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
    return bucketize(bars, 360);
  }
  if (range === "24h") {
    const cutoff = now - 24 * 60 * 60 * 1000;
    const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
    return bucketize(bars, 360);
  }
  if (range === "3d") {
    const cutoff = now - 3 * 24 * 60 * 60 * 1000;
    // Several days at 1 bar/min is thousands of points — MAX_MINUTE_BARS
    // covers the whole window, but only once the buffer has actually run
    // that long since this feature shipped (or since the last restart
    // cleared it).
    const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
    return bucketize(bars, 500);
  }
  // "7d" and any unrecognized range fall through to the full 7-day window —
  // MAX_MINUTE_BARS is sized to hold exactly this much.
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  const bars = minuteBars.concat(currentBar ? [currentBar] : []).filter((b) => b.t >= cutoff);
  return bucketize(bars, 500);
}

// ---------- flight search (SerpApi Google Flights) ----------
// One-way only, and every search runs TWICE — once for economy, once for
// first — because SerpApi's travel_class takes a single value per request.
// The two result sets are merged into one list so the cheapest fare of either
// cabin is visible at a glance rather than buried in a separate tab.
//
// Two searches per query means two API credits, so results are cached: the
// same route/date/cabin inside FLIGHT_CACHE_MS is served from memory.

const SERPAPI_KEY = process.env.SERPAPI_KEY || "";
const FLIGHT_CACHE_MS = Number(process.env.FLIGHT_CACHE_MS) || 5 * 60 * 1000;
const SERP_CLASS = { economy: 1, first: 4 };
const flightCache = new Map(); // key -> { at, itineraries }

// Aircraft with two aisles. Listed as explicit patterns rather than a clever
// regex so a narrowbody can never sneak in: 737 and 757 are single-aisle and
// must not match, and they would under a looser pattern like 7[0-9]7.
const WIDEBODY = [
  /\b747\b/, /\b767\b/, /\b777\b/, /\b787\b/,
  /\bA300\b/i, /\bA310\b/i, /\bA330\b/i, /\bA340\b/i, /\bA350\b/i, /\bA380\b/i,
  /\bDC-?10\b/i, /\bMD-?11\b/i, /\bL-?1011\b/i, /\bIL-?96\b/i,
];
function isWidebody(name) {
  const s = String(name || "");
  return WIDEBODY.some((re) => re.test(s));
}

const LONG_LAYOVER_MIN = 90;

// "2026-08-13 07:05" -> { date: "2026-08-13", label: "7:05 AM" }. Parsed by
// hand on purpose: these are LOCAL times at each airport, and handing them to
// Date() would reinterpret them in the server's zone and shift the clock.
function splitStamp(stamp) {
  const [date, time] = String(stamp || "").split(" ");
  if (!time) return { date: date || null, label: null };
  const [hStr, m] = time.split(":");
  const h = parseInt(hStr, 10);
  return { date, label: String(h).padStart(2, "0") + ":" + m };
}

function fmtDuration(mins) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n <= 0) return null;
  const h = Math.floor(n / 60), m = n % 60;
  return (h ? h + "h" : "") + (h && m ? " " : "") + (m || !h ? m + "m" : "");
}

// SerpApi's Google Flights response carries a per-leg "extensions" array of
// free-text notes (Wi-Fi, power, seatback TV, legroom, delay history, an
// emissions estimate we deliberately ignore here) and, separately, a
// "legroom" field. This reads the notes actually worth surfacing out of
// that text rather than the raw strings, across every leg of the
// itinerary — a connection with a bad leg should still flag it. None of
// this has been checked against a live response (no SerpApi key is
// reachable from where this was written), so it's deliberately
// conservative: anything not clearly matched stays null rather than
// guessing, and it degrades to showing nothing rather than something wrong.
function extractGoodToKnow(it, legs) {
  const notes = [].concat(it.extensions || [], ...legs.map((l) => l.extensions || [])).join(" | ");
  const has = (re) => re.test(notes);
  const legroom = legs.map((l) => l.legroom).find(Boolean) || null;
  let wifi = null;
  if (has(/free wi-?fi/i)) wifi = "free";
  else if (has(/wi-?fi/i)) wifi = "paid";
  let carryOn = null;
  if (has(/carry-?on bag included/i)) carryOn = "included";
  else if (has(/carry-?on bag[^|]*(fee|\$|not included)/i)) carryOn = "fee";
  return {
    legroom,
    wifi,
    power: has(/in-seat power|usb/i) || null,
    liveTv: has(/live tv/i) || null,
    carryOn,
    oftenDelayed: has(/often delayed/i) || null,
  };
}

function normalizeItinerary(it, cabin) {
  const legs = Array.isArray(it.flights) ? it.flights : [];
  if (!legs.length) return null;
  const first = legs[0], last = legs[legs.length - 1];
  const dep = splitStamp(first.departure_airport && first.departure_airport.time);
  const arr = splitStamp(last.arrival_airport && last.arrival_airport.time);
  const layovers = (it.layovers || []).map((l) => ({
    id: l.id || null,
    name: l.name || null,
    minutes: Number(l.duration) || null,
    durationLabel: fmtDuration(l.duration),
    overnight: !!l.overnight,
  }));
  const aircraft = legs.map((l) => l.airplane).filter(Boolean);
  return {
    cabin,
    price: Number(it.price) || null,
    logo: it.airline_logo || first.airline_logo || null,
    airlines: [...new Set(legs.map((l) => l.airline).filter(Boolean))],
    flightNumbers: legs.map((l) => l.flight_number).filter(Boolean),
    depAirport: (first.departure_airport && first.departure_airport.id) || null,
    depTime: dep.label,
    arrAirport: (last.arrival_airport && last.arrival_airport.id) || null,
    arrTime: arr.label,
    // a red-eye landing the next day, so the arrival time is not misread
    dayOffset: dep.date && arr.date && arr.date !== dep.date ? 1 : 0,
    stops: Math.max(legs.length - 1, 0),
    layovers,
    aircraft,
    totalDuration: Number(it.total_duration) || null,
    totalDurationLabel: fmtDuration(it.total_duration),
    nonstop: legs.length === 1,
    widebody: aircraft.some(isWidebody),
    longLayover: layovers.some((l) => l.minutes != null && l.minutes > LONG_LAYOVER_MIN),
    goodToKnow: extractGoodToKnow(it, legs),
  };
}

// The key may come from the server's environment OR from the device making
// the request. The per-device path exists because this runs under launchd,
// which never sees a shell export — and because a key held in one browser's
// localStorage is not sitting on a public-facing box at all. It arrives as a
// header rather than a query parameter so it stays out of request logs.
function serpKeyFrom(req) {
  const h = req && req.headers && req.headers["x-serpapi-key"];
  if (typeof h === "string" && h.trim()) return h.trim();
  return SERPAPI_KEY;
}

async function serpFlights(from, to, date, cabin, apiKey) {
  const key = [from, to, date, cabin].join("|");
  const hit = flightCache.get(key);
  if (hit && Date.now() - hit.at < FLIGHT_CACHE_MS) return hit;

  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google_flights");
  url.searchParams.set("departure_id", from);
  url.searchParams.set("arrival_id", to);
  url.searchParams.set("outbound_date", date);
  url.searchParams.set("type", "2"); // one way
  url.searchParams.set("travel_class", String(SERP_CLASS[cabin]));
  url.searchParams.set("currency", "USD");
  url.searchParams.set("hl", "en");
  url.searchParams.set("api_key", apiKey);

  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error || `serpapi ${res.status}`);
  }
  const raw = [].concat(json.best_flights || [], json.other_flights || []);
  const itineraries = raw.map((it) => normalizeItinerary(it, cabin)).filter(Boolean);
  // the untouched upstream payload, kept only so ?debug=1 can hand it back
  // for troubleshooting — normal searches never send it to the client
  const entry = { at: Date.now(), itineraries, rawResponse: json, priceInsights: json.price_insights || null };
  flightCache.set(key, entry);
  return entry;
}

// Flags are computed across the MERGED list, because "cheapest coach" only
// means anything once both cabins are in hand. Ties all get flagged.
function flagItineraries(list) {
  for (const cabin of Object.keys(SERP_CLASS)) {
    const inCabin = list.filter((r) => r.cabin === cabin && r.price != null);
    if (!inCabin.length) continue;
    const min = Math.min(...inCabin.map((r) => r.price));
    for (const r of inCabin) if (r.price === min) r.cheapest = true;
  }
  return list;
}

async function searchFlights(from, to, date, apiKey) {
  const settled = await Promise.allSettled([
    serpFlights(from, to, date, "economy", apiKey),
    serpFlights(from, to, date, "first", apiKey),
  ]);
  const list = [];
  const errors = [];
  const raw = {};
  settled.forEach((r, i) => {
    const cabin = i === 0 ? "economy" : "first";
    if (r.status === "fulfilled") { list.push(...r.value.itineraries); raw[cabin] = r.value.rawResponse; }
    else errors.push(cabin + ": " + r.reason.message);
  });
  // one cabin failing should not sink the whole search
  if (!list.length && errors.length) throw new Error(errors.join("; "));
  flagItineraries(list);
  list.sort((a, b) => (a.price || 1e9) - (b.price || 1e9) || (a.totalDuration || 0) - (b.totalDuration || 0));
  return { itineraries: list, partialError: errors.length ? errors.join("; ") : null, raw };
}

// ---------- flight price graph (price-by-date) ----------
//
// SerpApi has no single call that returns "price by departure date" the way
// Google Flights' own app draws it — that graph is Google querying many
// dates internally. The only way to build the same picture through the
// public API is one ordinary search per candidate date, so this is real,
// separate API cost every time it runs: 2*days+1 dates, minus one (the
// search's own date is already cached from the main search). Deliberately
// economy-only — the graph is about the cheapest way on a given day, not
// every cabin, and every date shares serpFlights' normal cache, so pulling
// a wider window later only costs the new dates, not the ones already in
// hand from a narrower one.

function addDaysYMD(ymd, delta) {
  const [y, m, d] = String(ymd).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function todayYMD() {
  return new Date().toISOString().slice(0, 10);
}

// Frontier shows up in Google Flights results but this graph should never
// count it toward "the cheapest way on this day" — an airline filter, not
// a data-availability one, so it lives here rather than in serpFlights
// itself (the main search results are untouched).
function isFrontierItinerary(it) {
  return (it.airlines || []).some((a) => /frontier/i.test(a));
}

async function cheapestPriceForDate(from, to, date, apiKey) {
  const entry = await serpFlights(from, to, date, "economy", apiKey);
  const prices = entry.itineraries
    .filter((it) => !isFrontierItinerary(it))
    .map((it) => it.price)
    .filter((p) => p != null);
  if (prices.length) return Math.min(...prices);
  // Falls back to Google's own headline number when no itinerary parsed
  // cleanly but the search itself still returned one — better than a hole
  // in the graph. Only when nothing parsed at all, though: if everything
  // that parsed was Frontier and got filtered out above, Google's one
  // aggregate number can't be un-mixed by airline, so a gap is more honest
  // than quietly letting Frontier back in through this fallback.
  if (!entry.itineraries.length) return (entry.priceInsights && entry.priceInsights.lowest_price) || null;
  return null;
}

// Google Flights has no live quote for a date that's already passed — every
// such date in the window used to come back a silent gap, which is why the
// graph only ever seemed to show "future" prices once the search date was
// anywhere near today. Rather than spend part of the window on days that
// can only ever be empty, the whole window shifts forward just far enough
// that every point is a real, queryable date, extending further into the
// future by however many days got pushed out so the graph still shows the
// same number of points. A center date already in the past (not something
// the date picker itself allows, but defensive either way) just shifts the
// whole thing to start today.
async function flightPriceGraph(from, to, centerDate, days, apiKey) {
  const today = todayYMD();
  const totalPoints = 2 * days + 1;
  let start = -days;
  while (addDaysYMD(centerDate, start) < today) start++;
  const end = start + totalPoints - 1;
  const dates = [];
  for (let i = start; i <= end; i++) dates.push(addDaysYMD(centerDate, i));
  const settled = await Promise.allSettled(dates.map((d) => cheapestPriceForDate(from, to, d, apiKey)));
  return dates.map((date, i) => ({
    date,
    price: settled[i].status === "fulfilled" ? settled[i].value : null,
  }));
}

// ---------- hotels (SerpApi Google Hotels) ----------
//
// Same key as flights — serpKeyFrom() is shared, so a key stored on the device
// for one search works for the other with nothing further to enter. One
// request per search here rather than the flights' two, since there is no
// cabin axis to sweep.

const HOTEL_CACHE_MS = Number(process.env.HOTEL_CACHE_MS) || FLIGHT_CACHE_MS;
const hotelCache = new Map(); // key -> { at, properties }
const MAX_AMENITIES = 8;

// Rate objects arrive as { lowest: "$189", extracted_lowest: 189 }. Only the
// extracted number is trustworthy to compute with — the string carries a
// currency symbol and thousands separators.
function rateAmount(o) {
  if (!o) return null;
  const n = Number(o.extracted_lowest != null ? o.extracted_lowest : o.extracted_before_taxes_fees);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---------- amenities ----------
//
// Google's wording drifts ("Pet-friendly" / "Pet friendly" / "Pets allowed"),
// so every comparison goes through a key with the punctuation and spacing
// stripped out. Matching is on the WHOLE key, never a substring, because
// "Accessible pool" must not read as a pool.
function amenityKey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Things all but universal, plus payment methods, languages and the
// per-facility accessibility entries. They crowd out what actually
// distinguishes one stay from another.
const AMENITY_HIDE = new Set([
  "Kid friendly", "Elevator", "Parking", "Accessible", "Accessible parking",
  "Accessible pool", "Air conditioning", "WiFi in public areas", "Credit cards",
  "Debit cards", "Cash", "Checks", "Front desk", "Activities for kids",
  "Accessible elevator", "Private bathroom", "English", "Bathtub in some rooms",
  "Shower in some rooms", "Smoke-free property", "Currency exchange", "Spanish",
].map(amenityKey));

// "Parking" goes, "Valet parking" stays — whole-key matching is what keeps
// those apart.
function usefulAmenities(list) {
  return (Array.isArray(list) ? list : []).filter((a) => a && !AMENITY_HIDE.has(amenityKey(a)));
}

// The few worth calling out on the card itself. Order here is the order they
// render in.
// Each carries its own colour so the row can be read by hue at a glance.
// Pets are an icon rather than a word: it is the one people scan for.
const AMENITY_BADGES = [
  { label: "Pet friendly", icon: "paw", cls: "b-paw",
    keys: ["petfriendly", "petsallowed", "dogsallowed", "petsallowedfree"] },
  { label: "Indoor pool", cls: "b-pool", keys: ["indoorpool"] },
  { label: "Outdoor pool", cls: "b-pool", keys: ["outdoorpool"] },
  // only when neither of the specific ones matched, so a hotel with an indoor
  // pool is not badged "Indoor pool · Pool"
  { label: "Pool", cls: "b-pool", keys: ["pool"], unless: ["indoorpool", "outdoorpool"] },
  { label: "Spa", cls: "b-spa", keys: ["spa"] },
  { label: "Minibar", cls: "b-bar", keys: ["minibar", "minibarinroom"] },
  { label: "Turndown", cls: "b-turn", keys: ["turndownservice", "turndown"] },
  { label: "In-room dining", cls: "b-dine", keys: ["roomservice", "inroomdining"] },
  { label: "Casino", cls: "b-casino", keys: ["casino"] },
  // Icon-only, same reasoning as the paw: these are common enough that the
  // shape reads faster than the word once you know it.
  { label: "Airport shuttle", icon: "plane", cls: "b-shuttle", keys: ["airportshuttle"] },
  { label: "Bar", icon: "cocktail", cls: "b-drink", keys: ["bar"] },
  { label: "Laundry", icon: "hanger", cls: "b-laundry",
    keys: ["fullservicelaundry", "laundryservice", "laundry"] },
  // Short label on the card, full name on hover/aria — "Business center"
  // doesn't fit the same compact pill the icon badges get away with.
  { label: "Biz Center", title: "Business center", cls: "b-biz", keys: ["businesscenter", "businesscentre"] },
];

function amenityBadges(list) {
  const have = new Set((Array.isArray(list) ? list : []).map(amenityKey));
  const out = [];
  for (const b of AMENITY_BADGES) {
    if (!b.keys.some((k) => have.has(k))) continue;
    if (b.unless && b.unless.some((k) => have.has(k))) continue;
    const badge = { label: b.label, title: b.title || b.label, cls: b.cls };
    if (b.icon) badge.icon = b.icon;
    out.push(badge);
  }
  return out;
}

// Anything a badge can speak for is dropped from the card's text line, so the
// row does not say "Pool · Spa" directly above badges reading POOL and SPA.
// The full listing keeps them: it has no badges to defer to.
const BADGE_KEYS = new Set(AMENITY_BADGES.reduce((a, b) => a.concat(b.keys), []));

// Card-only. Not junk — you want to know a place does breakfast — but so
// nearly universal that four cards in a row read the same four things and the
// line stops telling you anything. The full listing still shows them.
const CARD_AMENITY_HIDE = new Set([
  "Free breakfast", "Breakfast", "Breakfast included",
  "Free Wi-Fi", "Wi-Fi",
  "Free parking",
  "Fitness center", "Fitness centre", "Gym",
  "Restaurant",
].map(amenityKey));

function normalizeProperty(p, nights) {
  const name = p && p.name;
  if (!name) return null;
  const perNight = rateAmount(p.rate_per_night);
  // Google omits the stay total on some properties; derive it so every row can
  // answer "what does the whole trip cost" rather than only the nightly rate.
  const total = rateAmount(p.total_rate) || (perNight != null && nights ? perNight * nights : null);
  const img = Array.isArray(p.images) && p.images.length ? p.images[0] : null;
  const rating = Number(p.overall_rating);
  const reviews = Number(p.reviews);
  const stars = Number(p.extracted_hotel_class);
  const deal = p.deal || null;
  // badges read the FULL list, before it is trimmed for display
  const allAmenities = Array.isArray(p.amenities) ? p.amenities : [];
  return {
    name,
    kind: p.type === "vacation rental" ? "rental" : "hotel",
    // the token is what the details endpoint is addressed by, so it has to
    // survive normalising even though nothing in the list view shows it
    token: p.property_token || null,
    thumb: (img && (img.thumbnail || img.original_image)) || null,
    perNight,
    total,
    rating: Number.isFinite(rating) ? rating : null,
    reviews: Number.isFinite(reviews) ? reviews : null,
    stars: Number.isFinite(stars) ? stars : null,
    amenities: usefulAmenities(allAmenities)
      .filter((a) => !BADGE_KEYS.has(amenityKey(a)) && !CARD_AMENITY_HIDE.has(amenityKey(a)))
      .slice(0, MAX_AMENITIES),
    badges: amenityBadges(allAmenities),
    deal,
    dealPct: dealPercent(deal),
    eco: !!p.eco_certified,
    locationRating: Number(p.location_rating) || null,
  };
}

// "23% less than usual" -> 23. Used to rank one deal above another; a deal
// with no readable percentage still counts as a deal, it just ranks after
// the ones that quantify themselves.
function dealPercent(deal) {
  const m = /(\d+(?:\.\d+)?)\s*%/.exec(String(deal || ""));
  return m ? Number(m[1]) : null;
}

// A hand-picked list of major chain brands. There is no SerpApi/Google
// Hotels query parameter for "only these named brands" — hotel_class is a
// star rating, not a brand — so this is matched against each property's
// name after a real, single search rather than pretending an API-side
// equivalent exists to call instead.
const TOP_HOTEL_BRANDS = [
  "four seasons", "ritz carlton", "edition", "st regis", "luxury collection",
  "autograph", "le meridien", "renaissance", "westin", "marriott", "sheraton",
  "element", "conrad", "hyatt", "park hyatt", "w", "grand hyatt",
  "hyatt regency", "jw marriott", "doubletree", "embassy suites", "hilton",
  "residence inn", "courtyard",
];
// \b-bounded so the lone "w" only matches the standalone word W — not
// "Wyndham" or "Watergate" — and "element" only matches the brand, not
// any other word that happens to contain it.
const TOP_HOTEL_BRAND_RE = new RegExp(
  "\\b(" + TOP_HOTEL_BRANDS.map((b) => b.replace(/\s+/g, "\\s+")).join("|") + ")\\b", "i"
);
function isTopBrand(name) {
  // punctuation folds down to a space rather than disappearing, so
  // "Ritz-Carlton" and "St. Regis" still read as two separate words for the
  // \b boundaries above — collapsing it away entirely would turn "W" into a
  // substring of "Wyndham" instead of two words that never share a boundary.
  const norm = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return TOP_HOTEL_BRAND_RE.test(norm);
}

// brandIds, when given, is sent as SerpApi's own `brands` parameter — a
// genuinely different query, since Google does the brand matching itself
// rather than us guessing from the name afterward.
async function serpHotels(q, checkIn, checkOut, adults, apiKey, brandIds) {
  const key = [q, checkIn, checkOut, adults, brandIds || ""].join("|");
  const hit = hotelCache.get(key);
  if (hit && Date.now() - hit.at < HOTEL_CACHE_MS) return hit.result;

  const nights = nightsBetween(checkIn, checkOut);
  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google_hotels");
  url.searchParams.set("q", q);
  url.searchParams.set("check_in_date", checkIn);
  url.searchParams.set("check_out_date", checkOut);
  url.searchParams.set("adults", String(adults));
  url.searchParams.set("currency", "USD");
  url.searchParams.set("gl", "us");
  url.searchParams.set("hl", "en");
  if (brandIds) url.searchParams.set("brands", brandIds);
  url.searchParams.set("api_key", apiKey);

  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error || `serpapi ${res.status}`);
  }
  const raw = Array.isArray(json.properties) ? json.properties : [];
  const properties = raw.map((p) => normalizeProperty(p, nights)).filter(Boolean);
  // Google's own brand taxonomy for this search — every chain it recognizes
  // here, each with an id and (for a parent like Marriott or Hyatt) its own
  // sub-brands nested as children. This is what lets a real `brands` value
  // be built instead of guessing ids ahead of time.
  const brands = Array.isArray(json.brands) ? json.brands : [];
  const result = { properties, brands };
  hotelCache.set(key, { at: Date.now(), result });
  return result;
}

// Walks that taxonomy looking for the chains on our list, by name — the
// same matcher used as the name-based fallback below — and collects their
// ids so a second request can ask Google for exactly those brands.
function collectTopBrandIds(nodes, out) {
  for (const b of (Array.isArray(nodes) ? nodes : [])) {
    if (b && b.id != null && isTopBrand(b.name)) out.push(b.id);
    if (b && Array.isArray(b.children)) collectTopBrandIds(b.children, out);
  }
  return out;
}

// Dates are plain YYYY-MM-DD with no zone, so they are compared as UTC noon —
// that keeps a DST boundary inside the stay from turning 2 nights into 1.
function nightsBetween(checkIn, checkOut) {
  const a = Date.parse(checkIn + "T12:00:00Z");
  const b = Date.parse(checkOut + "T12:00:00Z");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

// Same idea as the flight flags: computed across the whole result set, ties
// all flagged, so "lowest" is a fact about the search rather than about a row.
function flagProperties(list) {
  const priced = list.filter((p) => p.perNight != null);
  if (priced.length) {
    const min = Math.min(...priced.map((p) => p.perNight));
    for (const p of priced) if (p.perNight === min) p.cheapest = true;
  }
  const rated = list.filter((p) => p.rating != null);
  if (rated.length) {
    const max = Math.max(...rated.map((p) => p.rating));
    // a lone result is not "top rated", it is the only one
    if (rated.length > 1) for (const p of rated) if (p.rating === max) p.topRated = true;
  }
  return list;
}

async function searchHotels(q, checkIn, checkOut, adults, apiKey, brandsOnly) {
  const first = await serpHotels(q, checkIn, checkOut, adults, apiKey);
  let properties = first.properties;
  if (brandsOnly) {
    const ids = [...new Set(collectTopBrandIds(first.brands, []))];
    if (ids.length) {
      // a genuinely different query: Google matches the brands itself
      const filtered = await serpHotels(q, checkIn, checkOut, adults, apiKey, ids.join(","));
      properties = filtered.properties;
    } else {
      // this destination's own taxonomy didn't surface an id for any brand
      // on the list (a market with none of them, or different naming) —
      // fall back to matching the name directly rather than showing
      // nothing when the fetch we already have does contain a match
      properties = first.properties.filter((p) => isTopBrand(p.name));
    }
  }
  flagProperties(properties);
  properties.sort((a, b) => (a.perNight || 1e9) - (b.perNight || 1e9));
  const nights = nightsBetween(checkIn, checkOut);
  logHotelSearch(q, checkIn, checkOut, adults, nights, properties);
  return { properties, nights, total: first.properties.length };
}

// Every search, and the name of everything it turned up — nothing else, so
// the terminal stays readable when several searches run back to back.
function logHotelSearch(q, checkIn, checkOut, adults, nights, properties) {
  console.log(
    `\nHotels: "${q}"  ${checkIn} -> ${checkOut}  ${nights} night${nights === 1 ? "" : "s"}` +
    `, ${adults} guest${adults === 1 ? "" : "s"}  —  ${properties.length} result` +
    `${properties.length === 1 ? "" : "s"}`
  );
  for (const p of properties) console.log(`  ${p.name}`);
}

// ---------- one hotel, in full ----------
//
// Same engine, addressed by property_token instead of a query. It answers
// with far more than the list row carries: every photo, the address and
// coordinates, the price at each booking site, the star histogram, what
// reviewers talk about, the full amenity list and what is nearby.

const detailCache = new Map(); // token|dates|adults -> { at, details }

function ratingHistogram(ratings) {
  const rows = (Array.isArray(ratings) ? ratings : [])
    .map((r) => ({ stars: Number(r.stars), count: Number(r.count) }))
    .filter((r) => Number.isFinite(r.stars) && Number.isFinite(r.count));
  const total = rows.reduce((s, r) => s + r.count, 0);
  // share is what the bar is drawn from, so compute it once here rather than
  // making the page divide by a total it would have to re-derive
  return rows
    .sort((a, b) => b.stars - a.stars)
    .map((r) => ({ ...r, share: total ? r.count / total : 0 }));
}

function priceRows(json) {
  const raw = [].concat(
    Array.isArray(json.featured_prices) ? json.featured_prices : [],
    Array.isArray(json.prices) ? json.prices : []
  );
  const seen = new Set();
  const out = [];
  for (const p of raw) {
    const source = p && p.source;
    if (!source || seen.has(source)) continue;
    seen.add(source);
    out.push({
      source,
      logo: p.logo || null,
      official: !!p.official,
      perNight: rateAmount(p.rate_per_night),
      total: rateAmount(p.total_rate),
    });
  }
  out.sort((a, b) => (a.perNight == null ? 1e9 : a.perNight) - (b.perNight == null ? 1e9 : b.perNight));
  return out;
}

function normalizeDetails(json, nights) {
  const g = json.gps_coordinates || {};
  const lat = Number(g.latitude), lon = Number(g.longitude);
  const perNight = rateAmount(json.rate_per_night);
  const rating = Number(json.overall_rating);
  const reviews = Number(json.reviews);
  const stars = Number(json.extracted_hotel_class);
  const range = json.typical_price_range || null;
  return {
    name: json.name || null,
    kind: json.type === "vacation rental" ? "rental" : "hotel",
    description: json.description || null,
    address: json.address || null,
    phone: json.phone || null,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    checkInTime: json.check_in_time || null,
    checkOutTime: json.check_out_time || null,
    perNight,
    total: rateAmount(json.total_rate) || (perNight != null && nights ? perNight * nights : null),
    typicalLow: range ? rateAmount({ extracted_lowest: range.extracted_lowest }) : null,
    typicalHigh: range && Number.isFinite(Number(range.extracted_highest))
      ? Number(range.extracted_highest) : null,
    // full size where offered, thumbnail as the fallback — this is a gallery,
    // not a 54px row icon
    images: (Array.isArray(json.images) ? json.images : [])
      .map((i) => i && (i.original_image || i.thumbnail))
      .filter(Boolean)
      .slice(0, 24),
    rating: Number.isFinite(rating) ? rating : null,
    reviews: Number.isFinite(reviews) ? reviews : null,
    stars: Number.isFinite(stars) ? stars : null,
    locationRating: Number(json.location_rating) || null,
    histogram: ratingHistogram(json.ratings),
    reviewTopics: (Array.isArray(json.reviews_breakdown) ? json.reviews_breakdown : [])
      .map((r) => ({
        name: r.name || null,
        mentioned: Number(r.total_mentioned) || 0,
        positive: Number(r.positive) || 0,
        negative: Number(r.negative) || 0,
        neutral: Number(r.neutral) || 0,
      }))
      .filter((r) => r.name)
      .sort((a, b) => b.mentioned - a.mentioned)
      .slice(0, 8),
    prices: priceRows(json),
    amenities: usefulAmenities(json.amenities),
    excluded: usefulAmenities(json.excluded_amenities),
    nearby: (Array.isArray(json.nearby_places) ? json.nearby_places : [])
      .map((n) => ({
        name: n.name || null,
        transport: (Array.isArray(n.transportations) ? n.transportations : [])
          .map((t) => [t.type, t.duration].filter(Boolean).join(" "))
          .filter(Boolean),
      }))
      .filter((n) => n.name)
      .slice(0, 10),
    eco: !!json.eco_certified,
  };
}

async function serpHotelDetails(token, checkIn, checkOut, adults, apiKey) {
  const key = [token, checkIn, checkOut, adults].join("|");
  const hit = detailCache.get(key);
  if (hit && Date.now() - hit.at < HOTEL_CACHE_MS) return hit.details;

  const url = new URL("https://serpapi.com/search.json");
  url.searchParams.set("engine", "google_hotels");
  url.searchParams.set("property_token", token);
  // the engine still wants a query and the dates alongside the token,
  // because the rates it quotes are for that stay
  url.searchParams.set("q", "hotel");
  url.searchParams.set("check_in_date", checkIn);
  url.searchParams.set("check_out_date", checkOut);
  url.searchParams.set("adults", String(adults));
  url.searchParams.set("currency", "USD");
  url.searchParams.set("gl", "us");
  url.searchParams.set("hl", "en");
  url.searchParams.set("api_key", apiKey);

  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    throw new Error(json.error || `serpapi ${res.status}`);
  }
  const details = normalizeDetails(json, nightsBetween(checkIn, checkOut));
  detailCache.set(key, { at: Date.now(), details });
  return details;
}

// ---------- LIRR "Next train to..." board ----------
// A live recreation of the LIRR departure board at Moynihan Train Hall / Penn
// Station: for every station in the system, the next train reachable from
// Penn — direct, or via a timed connection at Jamaica. Data is MTA's own
// LIRR GTFS static schedule plus MTA's public GTFS-realtime feed — both
// no key needed. (An earlier version of this gated the realtime half behind
// an API key using a since-abandoned Metro-North-hosted URL; MTA's own
// api-endpoint.mta.info feeds need no key/registration at all and this one
// carries the same per-agency track extension.)

const LIRR_STATIC_GTFS_URL = "https://rrgtfsfeeds.s3.amazonaws.com/gtfslirr.zip";
// The JSON variant of this feed silently drops MTA's LIRR-specific track
// extension (JSON has no extension mechanism) — only the raw protobuf
// carries it, hence decoding it by hand below instead of using /json.
const LIRR_RT_PROTO_URL = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/lirr%2Fgtfs-lirr";
const LIRR_CACHE_DIR = path.join(__dirname, ".lirr-gtfs-cache");
const LIRR_STATIC_REFRESH_MS = 20 * 60 * 60 * 1000; // schedules don't change intraday
const LIRR_BOARD_REFRESH_MS = 30 * 1000;
const LIRR_RT_REFRESH_MS = 30 * 1000;
const LIRR_TRANSFER_BUFFER_MS = 3 * 60 * 1000; // minimum time to change trains at Jamaica

const PENN_STOP_ID = "237";
const JAMAICA_STOP_ID = "102";
const NY_TZ = "America/New_York";

// Stations with no meaningful year-round scheduled Penn/Jamaica connection in
// this data (seasonal North Fork branch, event-only Belmont Park) — the real
// board's own escape hatches, not a gap in this logic.
const SPECIAL_EVENTS_ONLY = new Set(["Belmont Park"]);

// The server this runs on is not guaranteed to be in America/New_York (it
// might be UTC), so every date/time computation here is explicit about the
// railroad's own timezone rather than trusting the host's local clock.
function nyOffsetMinutes(instant) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: NY_TZ, timeZoneName: "shortOffset" }).formatToParts(instant);
  const tz = parts.find((p) => p.type === "timeZoneName").value; // "GMT-4" / "GMT-5"
  const m = tz.match(/GMT([+-]\d+)/);
  return m ? parseInt(m[1], 10) * 60 : -300;
}
function nyDateParts(instant) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: NY_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const get = (t) => +parts.find((p) => p.type === t).value;
  return { y: get("year"), mo: get("month"), d: get("day") };
}
function nyWallTimeToMs(dateParts, h, mi, s) {
  const guessUtcMs = Date.UTC(dateParts.y, dateParts.mo - 1, dateParts.d, h, mi, s);
  const offsetMin = nyOffsetMinutes(new Date(guessUtcMs));
  return guessUtcMs - offsetMin * 60000;
}
// Shared by both GTFS-consuming sections below (LIRR and Amtrak) — a plain
// calendar-date key, not railroad-specific.
function ymdKey(p) { return `${p.y}${String(p.mo).padStart(2, "0")}${String(p.d).padStart(2, "0")}`; }
function gtfsTimeToMs(dateParts, hms) {
  // GTFS times legitimately exceed 24:00:00 for trips that run past midnight
  // as part of the PREVIOUS day's service — adding seconds past midnight to
  // that day's own midnight handles it correctly with no special-casing.
  const [h, m, s] = hms.split(":").map(Number);
  return nyWallTimeToMs(dateParts, 0, 0, 0) + (h * 3600 + m * 60 + s) * 1000;
}

// CSV (quoted-field aware — GTFS quotes every field). Split on \r?\n rather
// than plain \n: a feed built with CRLF line endings (NJ Transit's is; LIRR's
// and Amtrak's aren't) otherwise leaves a trailing \r stuck onto every
// line's last column, renaming it (e.g. "exception_type\r") and corrupting
// every value in that column — which silently emptied calendar_dates.txt's
// exception_type entirely and made the NJT board's active-service lookup
// always miss.
function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const header = splitCSVLine(lines[0]);
  return lines.slice(1).map((line) => {
    const vals = splitCSVLine(line);
    const row = {};
    header.forEach((h, i) => (row[h] = vals[i]));
    return row;
  });
}
function splitCSVLine(line) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { inQ = !inQ; continue; }
    if (c === "," && !inQ) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}

async function ensureStaticGTFS() {
  fs.mkdirSync(LIRR_CACHE_DIR, { recursive: true });
  const zipPath = path.join(LIRR_CACHE_DIR, "gtfslirr.zip");
  const stampPath = path.join(LIRR_CACHE_DIR, ".fetched-at");
  let fresh = false;
  try {
    const stamp = +fs.readFileSync(stampPath, "utf8");
    fresh = Date.now() - stamp < LIRR_STATIC_REFRESH_MS && fs.existsSync(path.join(LIRR_CACHE_DIR, "stops.txt"));
  } catch {}
  if (fresh) return;

  console.log("LIRR: fetching static GTFS schedule...");
  const res = await fetch(LIRR_STATIC_GTFS_URL);
  if (!res.ok) throw new Error(`GTFS static fetch failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(zipPath, buf);
  // `unzip` ships with macOS and virtually every Linux distro; avoids
  // pulling in a zip-parsing dependency for a file refreshed once a day.
  execFileSync("unzip", ["-o", zipPath, "-d", LIRR_CACHE_DIR], { stdio: "ignore" });
  fs.writeFileSync(stampPath, String(Date.now()));
  console.log("LIRR: static GTFS refreshed");
}

let lirrModel = null; // { stops, routeById, tripById, stByTrip, servicesByDate }

function loadLirrModel() {
  const read = (f) => fs.readFileSync(path.join(LIRR_CACHE_DIR, f), "utf8");
  const stops = parseCSV(read("stops.txt"));
  const routes = parseCSV(read("routes.txt"));
  const trips = parseCSV(read("trips.txt"));
  const stopTimes = parseCSV(read("stop_times.txt"));
  const calDates = parseCSV(read("calendar_dates.txt"));

  const routeById = new Map(routes.map((r) => [r.route_id, r]));
  const tripById = new Map(trips.map((t) => [t.trip_id, t]));

  const stByTrip = new Map();
  for (const st of stopTimes) {
    if (!stByTrip.has(st.trip_id)) stByTrip.set(st.trip_id, []);
    stByTrip.get(st.trip_id).push(st);
  }
  for (const arr of stByTrip.values()) arr.sort((a, b) => +a.stop_sequence - +b.stop_sequence);

  const servicesByDate = new Map(); // yyyymmdd -> Set(service_id)
  for (const row of calDates) {
    if (row.exception_type !== "1") continue;
    if (!servicesByDate.has(row.date)) servicesByDate.set(row.date, new Set());
    servicesByDate.get(row.date).add(row.service_id);
  }

  lirrModel = { stops, routeById, tripById, stByTrip, servicesByDate };
  console.log(`LIRR: loaded ${stops.length} stops, ${routes.length} routes, ${trips.length} trips`);
}

function buildLirrCandidates(now, stByTrip, tripById, servicesByDate) {
  const nowParts = nyDateParts(now);
  const yParts = nyDateParts(new Date(now.getTime() - 86400000));
  const tParts = nyDateParts(new Date(now.getTime() + 86400000));
  const dateContexts = [yParts, nowParts, tParts].map((parts) => ({
    parts, services: servicesByDate.get(ymdKey(parts)) || new Set(),
  }));

  const candidates = [];
  for (const [tripId, sts] of stByTrip) {
    const trip = tripById.get(tripId);
    if (!trip) continue;
    for (const ctx of dateContexts) {
      if (!ctx.services.has(trip.service_id)) continue;
      candidates.push({
        tripId, routeId: trip.route_id,
        stops: sts.map((st) => ({
          stopId: st.stop_id, seq: +st.stop_sequence,
          depMs: gtfsTimeToMs(ctx.parts, st.departure_time),
          arrMs: gtfsTimeToMs(ctx.parts, st.arrival_time),
        })),
      });
    }
  }
  return candidates;
}

function lirrNextDirect(candidates, destStopId, nowMs) {
  let best = null;
  for (const c of candidates) {
    const pennStop = c.stops.find((s) => s.stopId === PENN_STOP_ID);
    const destStop = c.stops.find((s) => s.stopId === destStopId);
    if (!pennStop || !destStop || pennStop.seq >= destStop.seq) continue;
    if (pennStop.depMs < nowMs) continue;
    if (!best || pennStop.depMs < best.depMs) best = { depMs: pennStop.depMs, tripId: c.tripId, routeId: c.routeId, candidate: c };
  }
  return best;
}

function lirrNextViaJamaica(candidates, destStopId, nowMs) {
  let bestLeg2 = null;
  for (const c of candidates) {
    const jamStop = c.stops.find((s) => s.stopId === JAMAICA_STOP_ID);
    const destStop = c.stops.find((s) => s.stopId === destStopId);
    if (!jamStop || !destStop || jamStop.seq >= destStop.seq) continue;
    if (jamStop.depMs < nowMs) continue;
    if (!bestLeg2 || jamStop.depMs < bestLeg2.depMs) bestLeg2 = { jamDepMs: jamStop.depMs, tripId: c.tripId, routeId: c.routeId };
  }
  if (!bestLeg2) return null;
  let bestLeg1 = null;
  for (const c of candidates) {
    const pennStop = c.stops.find((s) => s.stopId === PENN_STOP_ID);
    const jamStop = c.stops.find((s) => s.stopId === JAMAICA_STOP_ID);
    if (!pennStop || !jamStop || pennStop.seq >= jamStop.seq) continue;
    if (pennStop.depMs < nowMs) continue;
    if (jamStop.arrMs + LIRR_TRANSFER_BUFFER_MS > bestLeg2.jamDepMs) continue;
    if (!bestLeg1 || pennStop.depMs < bestLeg1.depMs) bestLeg1 = { depMs: pennStop.depMs, tripId: c.tripId, candidate: c };
  }
  if (!bestLeg1) return null;
  return { depMs: bestLeg1.depMs, tripId: bestLeg2.tripId, routeId: bestLeg2.routeId, penn2JamaicaTripId: bestLeg1.tripId, candidate: bestLeg1.candidate };
}

// Pure and independently testable: model + candidates + "now" in, board out.
function computeLirrBoard(model, candidates, now) {
  const nowMs = now.getTime();
  const results = [];
  for (const stop of model.stops) {
    if (stop.stop_id === PENN_STOP_ID) continue;
    if (SPECIAL_EVENTS_ONLY.has(stop.stop_name)) {
      results.push({ stopId: stop.stop_id, name: stop.stop_name, kind: "special", depMs: null, route: null });
      continue;
    }
    const direct = lirrNextDirect(candidates, stop.stop_id, nowMs);
    if (direct) {
      const route = model.routeById.get(direct.routeId);
      results.push({
        stopId: stop.stop_id, name: stop.stop_name, kind: "direct", depMs: direct.depMs, tripId: direct.tripId,
        route: route ? { name: route.route_long_name, color: route.route_color, textColor: route.route_text_color } : null,
        _candidate: direct.candidate,
      });
      continue;
    }
    const viaJ = lirrNextViaJamaica(candidates, stop.stop_id, nowMs);
    if (viaJ) {
      const route = model.routeById.get(viaJ.routeId);
      results.push({
        stopId: stop.stop_id, name: stop.stop_name, kind: "jamaica", depMs: viaJ.depMs, tripId: viaJ.penn2JamaicaTripId,
        route: route ? { name: route.route_long_name, color: route.route_color, textColor: route.route_text_color } : null,
        _candidate: viaJ.candidate,
      });
      continue;
    }
    results.push({ stopId: stop.stop_id, name: stop.stop_name, kind: "unknown", depMs: null, route: null });
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

// Builds the passenger-relevant slice of one trip's schedule for the detail
// view: everything from Penn onward (boarding at Penn is the point of this
// board), each stop's scheduled time shifted by the trip's one known delay
// figure — the realtime feed only ever gives one delay per trip, not one per
// stop, so every stop after Penn is assumed equally early/late.
function lirrTripStops(candidate, stopNameById, delaySec) {
  if (!candidate) return [];
  const pennStop = candidate.stops.find((s) => s.stopId === PENN_STOP_ID);
  if (!pennStop) return [];
  const shiftMs = (delaySec || 0) * 1000;
  return candidate.stops
    .filter((s) => s.seq >= pennStop.seq)
    .sort((a, b) => a.seq - b.seq)
    .map((s) => ({
      stopId: s.stopId,
      name: stopNameById.get(s.stopId) || s.stopId,
      arrMs: s.arrMs + shiftMs,
      depMs: s.depMs + shiftMs,
    }));
}

// A plain-English estimate of where the train is right now, since LIRR's
// public feed carries delay but not GPS — "at Jamaica" / "between Jamaica
// and Woodside" is inferred from the (delay-adjusted) schedule, not measured.
function lirrPositionEstimate(stops, nowMs) {
  if (!stops.length) return null;
  if (nowMs < stops[0].depMs) return `Boarding at ${stops[0].name}`;
  const last = stops[stops.length - 1];
  if (nowMs >= last.arrMs) return `Arrived at ${last.name}`;
  for (let i = 0; i < stops.length - 1; i++) {
    if (nowMs >= stops[i].arrMs && nowMs < stops[i].depMs) return `At ${stops[i].name}`;
    if (nowMs >= stops[i].depMs && nowMs < stops[i + 1].arrMs) {
      return `Between ${stops[i].name} and ${stops[i + 1].name}`;
    }
  }
  return null;
}

// ---------- LIRR network-wide live train map ----------
// Every currently-running trip network-wide, not just ones touching a board
// station. Same idea as lirrPositionEstimate's plain-English guess, just
// turned into an actual lat/lon: linear interpolation between the two stops
// a train is currently between, using the (delay-adjusted) schedule times —
// there's no GPS for most of these trips, so "extrapolate from timing" is
// the position, not just a fallback for when GPS is missing.
function lirrActiveTrains(nowMs) {
  if (!lirrModel) return [];
  const stopInfoById = new Map(lirrModel.stops.map((s) => [s.stop_id, {
    name: s.stop_name,
    lat: Number.isFinite(+s.stop_lat) ? +s.stop_lat : null,
    lon: Number.isFinite(+s.stop_lon) ? +s.stop_lon : null,
  }]));

  const seenTrip = new Set();
  const trains = [];
  for (const c of lirrCandidatesCache) {
    if (seenTrip.has(c.tripId) || !c.stops.length) continue;
    const rt = lirrRealtimeByTrip.get(c.tripId);
    const delayMs = (rt && rt.delaySec ? rt.delaySec : 0) * 1000;
    const first = c.stops[0], last = c.stops[c.stops.length - 1];
    const startMs = first.depMs + delayMs, endMs = last.arrMs + delayMs;
    if (nowMs < startMs || nowMs > endMs) continue;

    let fromIdx = -1;
    for (let i = 0; i < c.stops.length - 1; i++) {
      const fromDep = c.stops[i].depMs + delayMs, toArr = c.stops[i + 1].arrMs + delayMs;
      if (nowMs >= fromDep && nowMs <= toArr) { fromIdx = i; break; }
    }
    if (fromIdx === -1) continue; // sitting exactly on a zero-dwell boundary — vanishingly rare, skip rather than guess

    const fromStop = c.stops[fromIdx], toStop = c.stops[fromIdx + 1];
    const fromInfo = stopInfoById.get(fromStop.stopId) || {};
    const toInfo = stopInfoById.get(toStop.stopId) || {};
    if (fromInfo.lat == null || toInfo.lat == null) continue;

    const fromDep = fromStop.depMs + delayMs, toArr = toStop.arrMs + delayMs;
    const progress = Math.max(0, Math.min(1, (nowMs - fromDep) / Math.max(toArr - fromDep, 1)));
    const lat = fromInfo.lat + (toInfo.lat - fromInfo.lat) * progress;
    const lon = fromInfo.lon + (toInfo.lon - fromInfo.lon) * progress;
    const heading = calculateBearing([fromInfo.lat, fromInfo.lon], [toInfo.lat, toInfo.lon]);

    const trip = lirrModel.tripById.get(c.tripId);
    const route = trip && lirrModel.routeById.get(c.routeId);

    seenTrip.add(c.tripId);
    trains.push({
      tripId: c.tripId,
      trainNum: trip ? trip.trip_short_name : c.tripId,
      routeName: route ? route.route_long_name : "",
      color: (route && route.route_color) || "6a6a6a",
      textColor: (route && route.route_text_color) || "ffffff",
      lat, lon, heading,
      delaySec: rt ? rt.delaySec : null,
      stations: c.stops.map((s) => {
        const info = stopInfoById.get(s.stopId) || {};
        return {
          stopId: s.stopId, name: info.name || s.stopId,
          lat: info.lat, lon: info.lon,
          schedArrMs: s.arrMs, schedDepMs: s.depMs,
          arrMs: s.arrMs + delayMs, depMs: s.depMs + delayMs,
        };
      }),
    });
  }
  return trains;
}

// ---------- minimal protobuf wire-format reader (no dependency) ----------
// Just enough to walk a GTFS-realtime FeedMessage by hand. The JSON variant
// of this feed silently drops MTA's per-agency track extension (JSON has no
// extension mechanism), so getting track numbers means reading the raw
// protobuf — not worth a whole library dependency for this one feed.

function pbReadVarint(buf, pos) {
  let result = 0n, shift = 0n, b;
  do {
    b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    shift += 7n;
  } while (b & 0x80);
  return { value: result, pos };
}
// proto2 plain (non-zigzag) signed ints are varint-encoded as their 64-bit
// two's complement, so a negative value takes the full 10-byte form.
function pbVarintToSignedInt(v) {
  if (v > 0x7fffffffn) v -= 1n << 64n;
  return Number(v);
}
// Walks the top-level fields of one message, returning
// { [fieldNumber]: Array<{ wireType, raw }> } — raw is a BigInt for
// varints, a Buffer slice for length-delimited fields (submessages/strings).
function pbParseFields(buf, start, end) {
  const fields = {};
  let pos = start;
  while (pos < end) {
    const tag = pbReadVarint(buf, pos);
    pos = tag.pos;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    let raw;
    if (wireType === 0) {
      const v = pbReadVarint(buf, pos); pos = v.pos; raw = v.value;
    } else if (wireType === 1) {
      raw = buf.subarray(pos, pos + 8); pos += 8;
    } else if (wireType === 2) {
      const len = pbReadVarint(buf, pos); pos = len.pos;
      const l = Number(len.value);
      raw = buf.subarray(pos, pos + l); pos += l;
    } else if (wireType === 5) {
      raw = buf.subarray(pos, pos + 4); pos += 4;
    } else {
      break; // unsupported wire type (groups) — bail out of this message
    }
    if (!fields[fieldNum]) fields[fieldNum] = [];
    fields[fieldNum].push({ wireType, raw });
  }
  return fields;
}
function pbString(entry) {
  return entry && entry.raw instanceof Uint8Array ? Buffer.from(entry.raw).toString("utf8") : null;
}
function pbInt(entry) {
  return entry && typeof entry.raw === "bigint" ? pbVarintToSignedInt(entry.raw) : null;
}
// GTFS-RT's Position.latitude/longitude are proto "float" — 4-byte IEEE 754,
// wire type 5 (fixed32). Only user of this one so far: LIRR's VehiclePosition.
function pbFloat(entry) {
  return entry && entry.raw instanceof Uint8Array && entry.raw.length === 4 ? entry.raw.readFloatLE(0) : null;
}

// Decodes one FeedMessage into tripId -> { delaySec, tracks: Map(stopId ->
// track), vehicle: {lat, lon} | null }. MTA's LIRR track extension (a
// StopTimeUpdate submessage holding one string field, following the same
// pattern documented for Metro-North) isn't published at a confirmed field
// number, so rather than hardcode a guess, every extension field in
// StopTimeUpdate's reserved [1000,1999] range is opportunistically decoded
// and kept only if it looks like a real track label (short alphanumeric) —
// best-effort, matching how every other gap in this feed already degrades
// to "don't show it" rather than guess.
//
// A trip's TripUpdate and its VehiclePosition are published as two SEPARATE
// top-level FeedEntity objects (not one entity carrying both), so both are
// checked independently per entity and merged into the same per-trip record.
function decodeLirrRealtimeProto(buf) {
  const result = new Map();
  const getOrCreate = (tripId) => {
    let rec = result.get(tripId);
    if (!rec) { rec = { delaySec: null, tracks: new Map(), vehicle: null }; result.set(tripId, rec); }
    return rec;
  };

  const top = pbParseFields(buf, 0, buf.length);
  const entities = top[2] || []; // FeedMessage.entity = 2
  for (const ent of entities) {
    const entFields = pbParseFields(ent.raw, 0, ent.raw.length);

    const tuEntries = entFields[3] || []; // FeedEntity.trip_update = 3
    if (tuEntries.length) {
      const tuFields = pbParseFields(tuEntries[0].raw, 0, tuEntries[0].raw.length);
      const tripEntries = tuFields[1] || []; // TripUpdate.trip = 1
      const tripFields = tripEntries.length ? pbParseFields(tripEntries[0].raw, 0, tripEntries[0].raw.length) : null;
      const tripId = tripFields ? pbString((tripFields[1] || [])[0]) : null; // TripDescriptor.trip_id = 1
      if (tripId) {
        const rec = getOrCreate(tripId);
        const stopUpdates = tuFields[2] || []; // TripUpdate.stop_time_update = 2
        for (const su of stopUpdates) {
          const suFields = pbParseFields(su.raw, 0, su.raw.length);
          const stopId = pbString((suFields[4] || [])[0]); // StopTimeUpdate.stop_id = 4
          const depEntries = suFields[3] || suFields[2] || []; // departure = 3, arrival = 2
          if (depEntries.length) {
            const depFields = pbParseFields(depEntries[0].raw, 0, depEntries[0].raw.length);
            const d = pbInt((depFields[1] || [])[0]); // StopTimeEvent.delay = 1
            if (d != null && rec.delaySec == null) rec.delaySec = d;
          }
          if (stopId) {
            for (let fn = 1000; fn <= 1010; fn++) {
              const ext = (suFields[fn] || [])[0];
              if (!ext || ext.wireType !== 2) continue;
              const extFields = pbParseFields(ext.raw, 0, ext.raw.length);
              const track = pbString((extFields[1] || [])[0]);
              if (track && /^[A-Za-z0-9]{1,4}$/.test(track.trim())) {
                rec.tracks.set(stopId, track.trim());
                break;
              }
            }
          }
        }
      }
    }

    const vEntries = entFields[4] || []; // FeedEntity.vehicle = 4
    if (vEntries.length) {
      const vFields = pbParseFields(vEntries[0].raw, 0, vEntries[0].raw.length);
      const tripEntries = vFields[1] || []; // VehiclePosition.trip = 1
      const tripFields = tripEntries.length ? pbParseFields(tripEntries[0].raw, 0, tripEntries[0].raw.length) : null;
      const tripId = tripFields ? pbString((tripFields[1] || [])[0]) : null;
      const posEntries = vFields[2] || []; // VehiclePosition.position = 2
      if (tripId && posEntries.length) {
        const posFields = pbParseFields(posEntries[0].raw, 0, posEntries[0].raw.length);
        const lat = pbFloat((posFields[1] || [])[0]); // Position.latitude = 1
        const lon = pbFloat((posFields[2] || [])[0]); // Position.longitude = 2
        if (lat != null && lon != null) getOrCreate(tripId).vehicle = { lat, lon };
      }
    }
  }
  return result;
}

// Merges live delay + track from the realtime feed onto the trip a board
// row is actually using. Pure (realtime map in, board out).
function applyLirrRealtime(board, realtimeByTrip) {
  if (!realtimeByTrip || !realtimeByTrip.size) return board;
  return board.map((row) => {
    if (!row.tripId) return row;
    const rt = realtimeByTrip.get(row.tripId);
    if (!rt) return row;
    let next = row;
    if (rt.delaySec) next = { ...next, depMs: next.depMs + rt.delaySec * 1000, delayed: true };
    // row.tripId always refers to the leg departing FROM Penn (direct, or
    // the Penn->Jamaica leg for a jamaica-transfer row) — track is only
    // meaningful, and only ever posted, at that boarding point.
    const track = rt.tracks.get(PENN_STOP_ID);
    if (track) next = { ...next, track };
    return next;
  });
}

let lirrRealtimeByTrip = new Map();
async function refreshLirrRealtime() {
  try {
    const res = await fetch(LIRR_RT_PROTO_URL);
    if (!res.ok) throw new Error(`RT fetch ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    lirrRealtimeByTrip = decodeLirrRealtimeProto(buf);
  } catch (e) {
    console.error("LIRR realtime feed error (falling back to schedule only):", e.message);
  }
}

// Same "stays on the board a little past its own moment" window every other
// board (Amtrak, NJT) already uses, now shared by LIRR's two per-station
// functions below too.
const LIRR_DEP_GRACE_MS = 4 * 60 * 1000; // stays listed as "Departed" this long, then drops off
const LIRR_ARR_GRACE_MS = 6 * 60 * 1000; // stays listed as "Arrived" this long if this is the train's final stop, then drops off
const LIRR_DELAY_THRESHOLD_MS = 60 * 1000; // how far off schedule counts as "delayed" rather than noise

// Real per-station departure board: unlike computeLirrBoard() (which answers
// "what's the next train from Penn to destination X", one row per
// destination), this answers "what actually leaves from station X next",
// which is what a physical station board shows. Scans every trip's stop
// list for one that stops at `stationId` with unused seats ahead of it
// (i.e. it doesn't terminate there), grabs the real departure time straight
// off that stop, and layers on realtime delay/track posted for that exact
// stop — track assignments are per-boarding-station, not just Penn.
function computeStationDepartures(candidates, model, stationId, nowMs, realtimeByTrip, limit) {
  const stopInfoById = new Map(model.stops.map((s) => [s.stop_id, { name: s.stop_name, lat: +s.stop_lat, lon: +s.stop_lon }]));
  const out = [];
  for (const c of candidates) {
    const stop = c.stops.find((s) => s.stopId === stationId);
    if (!stop || stop.depMs == null) continue;
    const later = c.stops.filter((s) => s.seq > stop.seq);
    if (!later.length) continue; // train terminates here — not a departure
    const finalStop = later.reduce((a, b) => (b.seq > a.seq ? b : a));
    const route = model.routeById.get(c.routeId);
    const rt = realtimeByTrip.get(c.tripId);
    let depMs = stop.depMs;
    let track = null;
    let delayMs = 0;
    if (rt) {
      if (rt.delaySec) { depMs += rt.delaySec * 1000; delayMs = rt.delaySec * 1000; }
      const t = rt.tracks.get(stationId);
      if (t) track = t;
    }
    const passed = nowMs >= depMs;
    if (passed && nowMs - depMs > LIRR_DEP_GRACE_MS) continue;
    const state = passed ? "departed" : !rt ? "scheduled" : delayMs > LIRR_DELAY_THRESHOLD_MS ? "delayed" : "on-time";
    // Jamaica is the transfer point for JFK AirTrain — every branch except
    // Port Washington stops there, so whether THIS trip does is what tells
    // a rider "you can reach JFK from this train" vs "this one skips it".
    const stopsJamaica = stationId !== JAMAICA_STOP_ID && later.some((s) => s.stopId === JAMAICA_STOP_ID);
    // The WHOLE trip — true origin through true terminus, not just the
    // boarding station onward — so the tap-through detail view's map and
    // stop list show the entire route a rider can see it laid out on, not
    // just the portion still ahead of them. Same one-delay-figure-shifts-
    // every-stop assumption as lirrTripStops(), since the realtime feed
    // only posts one delay per trip, not one per stop.
    const rideStops = c.stops.map((s) => {
      const info = stopInfoById.get(s.stopId) || {};
      return {
        stopId: s.stopId,
        name: info.name || s.stopId,
        lat: Number.isFinite(info.lat) ? info.lat : null,
        lon: Number.isFinite(info.lon) ? info.lon : null,
        arrMs: s.arrMs + delayMs,
        depMs: s.depMs + delayMs,
      };
    });
    out.push({
      tripId: c.tripId,
      depMs,
      schedDepMs: stop.depMs,
      delayMs,
      state,
      destName: stopInfoById.get(finalStop.stopId)?.name || finalStop.stopId,
      route: route ? { name: route.route_long_name, color: route.route_color, textColor: route.route_text_color } : null,
      track,
      viaJamaica: stopsJamaica,
      skipsJamaica: stationId !== JAMAICA_STOP_ID && !stopsJamaica,
      boardStopId: stationId,
      // The train's live GPS, when the realtime feed is currently reporting
      // one for this trip — lets the tap-through detail map show where the
      // train actually is right now instead of just the static route.
      vehicle: rt && rt.vehicle ? rt.vehicle : null,
      stops: rideStops,
    });
  }
  out.sort((a, b) => a.depMs - b.depMs);
  return out.slice(0, limit);
}

// Mirror of computeStationDepartures for the OTHER direction — a train
// whose next stop here is an arrival (it originated somewhere earlier on
// this same trip), for the Penn Station merged board's Arrivals column.
// LIRR's own per-station board never needed this (it's departures-only,
// same as the real physical board at a terminal), but the merged board
// covers both directions the way Amtrak/NJT's own boards already do.
function computeStationArrivals(candidates, model, stationId, nowMs, realtimeByTrip, limit) {
  const stopInfoById = new Map(model.stops.map((s) => [s.stop_id, { name: s.stop_name, lat: +s.stop_lat, lon: +s.stop_lon }]));
  const out = [];
  for (const c of candidates) {
    const stop = c.stops.find((s) => s.stopId === stationId);
    if (!stop || stop.arrMs == null) continue;
    const earlier = c.stops.filter((s) => s.seq < stop.seq);
    if (!earlier.length) continue; // train originates here — not an arrival
    // Whether this trip has any stop after this one — i.e. whether it's
    // actually departing again from the SAME physical stop (a real
    // intermediate stop's stop_times row always carries both an arrival
    // and a departure), vs. this being the train's true final stop.
    const later = c.stops.filter((s) => s.seq > stop.seq);
    const originStop = earlier.reduce((a, b) => (b.seq < a.seq ? b : a));
    const route = model.routeById.get(c.routeId);
    const rt = realtimeByTrip.get(c.tripId);
    let arrMs = stop.arrMs;
    let depMs = stop.depMs;
    let track = null;
    let delayMs = 0;
    if (rt) {
      if (rt.delaySec) {
        arrMs += rt.delaySec * 1000;
        if (depMs != null) depMs += rt.delaySec * 1000;
        delayMs = rt.delaySec * 1000;
      }
      const t = rt.tracks.get(stationId);
      if (t) track = t;
    }
    const passed = nowMs >= arrMs;
    if (later.length) {
      // Not this train's final stop — it boards again from this same
      // platform, so it keeps reading "Arrived" for as long as that takes,
      // not a fixed window, and drops only once it's actually left.
      if (passed && depMs != null && nowMs >= depMs) continue;
    } else if (passed && nowMs - arrMs > LIRR_ARR_GRACE_MS) {
      continue;
    }
    const state = passed ? "arrived" : !rt ? "scheduled" : delayMs > LIRR_DELAY_THRESHOLD_MS ? "delayed" : "on-time";
    const rideStops = c.stops.map((s) => {
      const info = stopInfoById.get(s.stopId) || {};
      return {
        stopId: s.stopId,
        name: info.name || s.stopId,
        lat: Number.isFinite(info.lat) ? info.lat : null,
        lon: Number.isFinite(info.lon) ? info.lon : null,
        arrMs: s.arrMs + delayMs,
        depMs: s.depMs + delayMs,
      };
    });
    out.push({
      tripId: c.tripId,
      arrMs,
      schedArrMs: stop.arrMs,
      delayMs,
      state,
      originName: stopInfoById.get(originStop.stopId)?.name || originStop.stopId,
      route: route ? { name: route.route_long_name, color: route.route_color, textColor: route.route_text_color } : null,
      track,
      boardStopId: stationId,
      vehicle: rt && rt.vehicle ? rt.vehicle : null,
      stops: rideStops,
    });
  }
  out.sort((a, b) => a.arrMs - b.arrMs);
  return out.slice(0, limit);
}

let lirrCandidatesCache = [];
let lirrBoardCache = { rows: [], updatedAt: 0 };
function refreshLirrBoard() {
  if (!lirrModel) return;
  const now = new Date();
  const nowMs = now.getTime();
  const candidates = buildLirrCandidates(now, lirrModel.stByTrip, lirrModel.tripById, lirrModel.servicesByDate);
  lirrCandidatesCache = candidates;
  let rows = computeLirrBoard(lirrModel, candidates, now);
  rows = applyLirrRealtime(rows, lirrRealtimeByTrip);

  // Enrich each row with the full ride (for the tap-through detail view) and
  // a plain-English position estimate. Uses the EXACT candidate instance
  // computeLirrBoard already matched (row._candidate) rather than re-looking
  // it up by trip ID — a trip ID alone is ambiguous here, since the same
  // trip can have a separate candidate for yesterday/today/tomorrow's
  // service, each with its own timestamps a day apart.
  const stopNameById = new Map(lirrModel.stops.map((s) => [s.stop_id, s.stop_name]));
  rows = rows.map((row) => {
    if (!row._candidate) return row;
    const rt = lirrRealtimeByTrip.get(row.tripId);
    const stops = lirrTripStops(row._candidate, stopNameById, rt ? rt.delaySec : null);
    const { _candidate, ...clean } = row;
    return { ...clean, stops, position: lirrPositionEstimate(stops, nowMs) };
  });

  lirrBoardCache = { rows, updatedAt: Date.now() };
}

async function startLirrBoard() {
  try {
    await ensureStaticGTFS();
    loadLirrModel();
    refreshLirrBoard();
    setInterval(refreshLirrBoard, LIRR_BOARD_REFRESH_MS);
    await refreshLirrRealtime();
    setInterval(refreshLirrRealtime, LIRR_RT_REFRESH_MS);
    console.log("LIRR: realtime delay + track feed enabled");
  } catch (e) {
    console.error("LIRR board failed to start:", e.message);
  }
}

// ---------- NY Penn Station Departures / Arrivals board (Amtrak) ----------
// A live recreation of the physical departures/arrivals board at Penn
// Station, built from two Amtrak sources: their public real-time API
// (amtraker.com — a long-running community project, not an official Amtrak
// product; needs no key, publishes live GPS per train) for trains Amtrak is
// actively tracking, and Amtrak's own official static GTFS schedule for
// everything else — a train doesn't stop existing just because Amtrak
// hasn't started tracking it live yet, so the board always shows the full
// printed schedule and fills in live times/position/status wherever that's
// available.

const AMTRAK_TRAINS_URL = "https://api-v3.amtraker.com/v3/trains";
const AMTRAK_STATIONS_URL = "https://api-v3.amtraker.com/v3/stations";
const AMTRAK_REFRESH_MS = 30 * 1000;
const AMTRAK_STATIONS_REFRESH_MS = 20 * 60 * 60 * 1000; // station locations don't move
const AMTRAK_STATIC_GTFS_URL = "https://content.amtrak.com/content/gtfs/GTFS.zip";
// Amtrak's published GTFS feed also bundles in other operators that run on
// Amtrak-dispatched track under their own agency_id (MARC, Shore Line East,
// Via Rail Canada, thruway-connecting buses, FLIX) — this is Amtrak's own
// agency_id, the only one that means a train is actually Amtrak-operated.
const AMTRAK_AGENCY_ID = "51";
const AMTRAK_CACHE_DIR = path.join(__dirname, ".amtrak-gtfs-cache");
const AMTRAK_STATIC_REFRESH_MS = 20 * 60 * 60 * 1000; // schedules don't change intraday
// The boards can be pointed at any of these three stations (dropdown on the
// page) — a small allowlist rather than the whole 955-station network, since
// each one adds trips to the static model below that have to be parsed and
// held in memory for the life of the process.
const AMTRAK_BOARD_STATIONS = { NYP: "New York", PHL: "Philadelphia", WAS: "Washington" };
// The plain city names above are fine for the station-picker dropdown, but
// the "Departures" header reads as ambiguous with just a city name (New
// York has more than one train station) — this is the fuller name used
// only there.
const AMTRAK_BOARD_STATION_TITLES = { NYP: "New York Penn", PHL: "Philadelphia", WAS: "Washington Union" };
const AMTRAK_DEFAULT_STATION = "NYP";
const AMTRAK_DEP_GRACE_MS = 4 * 60 * 1000; // stays listed as "Departed" this long, then drops off
const AMTRAK_ARR_GRACE_MS = 6 * 60 * 1000; // stays listed as "Arrived" this long if this is the train's final stop, then drops off
const AMTRAK_DELAY_THRESHOLD_MS = 60 * 1000; // how far off schedule counts as "delayed" rather than noise
const AMTRAK_BOARD_MIN_ROWS = 5; // the schedule fallback exists specifically to guarantee this
const AMTRAK_BOARD_MAX_ROWS = 20; // a physical board doesn't scroll two days out

function amtrakParseMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

// Station coordinates, keyed by station code — fetched once from amtraker's
// station database (not the per-train feed, which carries no lat/lon at all)
// and refreshed roughly daily since stations don't move. Backs the route map
// in the detail sheet: every stop on a train's route gets its own point.
let amtrakStationCoords = new Map(); // code -> { lat, lon }
async function refreshAmtrakStations() {
  try {
    const res = await fetch(AMTRAK_STATIONS_URL);
    if (!res.ok) throw new Error(`Amtrak stations fetch ${res.status}`);
    const json = await res.json();
    const next = new Map();
    for (const code of Object.keys(json)) {
      const s = json[code];
      if (Number.isFinite(s.lat) && Number.isFinite(s.lon)) next.set(code, { lat: s.lat, lon: s.lon });
    }
    amtrakStationCoords = next;
  } catch (e) {
    console.error("Amtrak station coordinates fetch failed (keeping last good data):", e.message);
  }
}

// A handful of stations where the "just the city name" rule (applied below)
// would either lose real information — Boston and Baltimore each have two
// stations Amtrak actually serves — or where the official GTFS name isn't
// even unique on its own (GTFS calls all three Boston-area stops "Boston").
const AMTRAK_CITY_OVERRIDES = {
  BOS: "Boston South", BBY: "Boston Back Bay",
  BAL: "Baltimore Penn", BWI: "Baltimore Airport",
  // NYP's GTFS name ("Ny Moynihan Train Hall At Penn Station") only ever
  // needed shortening because it can now show up as a to/from city too,
  // once a board is pointed at Philadelphia or DC instead of Penn itself.
  NYP: "NY Penn",
  // "30th Street" doesn't match any of the generic suffix rules below, and
  // it's the only Amtrak station these boards ever point at in the city.
  PHL: "Philadelphia",
};
// Everywhere else, Amtrak's own station names are the city name plus a
// generic suffix ("Washington Union Station", "Trenton Transit Center") that
// only ever matters when a city has a second station to tell it apart from —
// which the override list above already covers — so it's dropped.
function amtrakCityName(code, rawName) {
  if (AMTRAK_CITY_OVERRIDES[code]) return AMTRAK_CITY_OVERRIDES[code];
  if (!rawName) return rawName;
  return rawName
    .replace(/\s+(Regional\s+)?Transportation Center$/i, "")
    .replace(/\s+Transit Center$/i, "")
    .replace(/\s+Amtrak Station$/i, "")
    .replace(/\s+Union Station$/i, "")
    .replace(/\s+Station$/i, "")
    .replace(/\s+Amtrak$/i, "")
    // the live feed already shortens "Union Station" to just "Union" itself
    // (e.g. "Washington Union", "Chicago Union") — same single-station cities,
    // so it comes off same as the "Union Station" case above.
    .replace(/\s+Union$/i, "")
    .trim() || rawName;
}

// One train's stations array, normalized — used both for the board row and
// verbatim for the detail view, so the two can never disagree with each
// other. Each stop's lat/lon comes from the separate station database above
// (the per-train feed itself carries no coordinates), for the route map.
function amtrakNormalizeStations(stations) {
  return (Array.isArray(stations) ? stations : []).map((s) => {
    const coords = amtrakStationCoords.get(s.code);
    return {
      code: s.code, name: amtrakCityName(s.code, s.name),
      lat: coords ? coords.lat : null, lon: coords ? coords.lon : null,
      schedArrMs: amtrakParseMs(s.schArr), schedDepMs: amtrakParseMs(s.schDep),
      arrMs: amtrakParseMs(s.arr), depMs: amtrakParseMs(s.dep),
      status: s.status || null, track: s.platform || null,
    };
  });
}

// Pure: one train's raw /v3/trains entry in, the board entries it
// contributes out, for whichever reference station the board is currently
// pointed at. A train can contribute to neither board (doesn't stop at that
// station), one, or both — a train that arrives and continues on shows up
// on both boards, same as the real one.
function amtrakTrainEntries(train, stationCode) {
  const stations = amtrakNormalizeStations(train.stations);
  const idx = stations.findIndex((s) => s.code === stationCode);
  if (idx === -1) return [];
  const at = stations[idx];
  const common = {
    trainNum: train.trainNum, trainID: train.trainID, routeName: train.routeName,
    color: train.iconColor || "0039a6", textColor: train.textColor || "ffffff",
    lat: Number.isFinite(train.lat) ? train.lat : null, lon: Number.isFinite(train.lon) ? train.lon : null,
    velocity: Number.isFinite(train.velocity) ? train.velocity : null, heading: train.heading || null,
    stations, live: true,
  };
  const entries = [];
  if (idx > 0) {
    const from = stations[0];
    entries.push({
      ...common, event: "arr", other: amtrakCityName(from.code, from.name),
      schedMs: at.schedArrMs, atMs: at.arrMs != null ? at.arrMs : at.schedArrMs, track: at.track, status: at.status,
    });
  }
  if (idx < stations.length - 1) {
    const to = stations[stations.length - 1];
    entries.push({
      ...common, event: "dep", other: amtrakCityName(to.code, to.name),
      schedMs: at.schedDepMs, atMs: at.depMs != null ? at.depMs : at.schedDepMs, track: at.track, status: at.status,
    });
  }
  return entries;
}

// ---- Amtrak's official static GTFS schedule — the printed timetable,
// independent of whether amtraker.com has started tracking a given run yet.
// Same download/cache/parse shape as the LIRR static feed above.

async function ensureAmtrakStaticGTFS() {
  fs.mkdirSync(AMTRAK_CACHE_DIR, { recursive: true });
  const zipPath = path.join(AMTRAK_CACHE_DIR, "gtfs.zip");
  const stampPath = path.join(AMTRAK_CACHE_DIR, ".fetched-at");
  let fresh = false;
  try {
    const stamp = +fs.readFileSync(stampPath, "utf8");
    fresh = Date.now() - stamp < AMTRAK_STATIC_REFRESH_MS && fs.existsSync(path.join(AMTRAK_CACHE_DIR, "stops.txt"));
  } catch {}
  if (fresh) return;

  console.log("Amtrak: fetching static GTFS schedule...");
  const res = await fetch(AMTRAK_STATIC_GTFS_URL);
  if (!res.ok) throw new Error(`Amtrak GTFS static fetch failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(zipPath, buf);
  execFileSync("unzip", ["-o", zipPath, "-d", AMTRAK_CACHE_DIR], { stdio: "ignore" });
  fs.writeFileSync(stampPath, String(Date.now()));
  console.log("Amtrak: static GTFS refreshed");
}

let amtrakModel = null; // { stopNameById, routeById, tripById, stByTrip, calendarById, shapeById }

// A spline drawn through just a trip's stops cuts corners a real train never
// does — visibly off to one side of the actual track on a curvy stretch like
// the Hudson Line, with the live GPS dot sitting off the line instead of on
// it. Amtrak's shapes.txt has the real rail alignment per trip, but it's
// national (hundreds of thousands of points) and shape_id isn't in the same
// file as the stop times that already got filtered down to board-relevant
// trips — so this only builds full row objects for the handful of shape_ids
// those trips actually reference, via a cheap prefix check (shape_id is
// always the unquoted first field) before paying for a full CSV-line parse.
// A full national long-distance shape can run 3,000+ points — harmless for
// the one train actually open in the detail sheet, but costly once the
// static-schedule fallback (loadAmtrakModel's safety net, above) populates
// a whole board with distinct long-haul trains at once: every board row
// carries its own full shape, and 20+ of those together pushed a single
// board response past 2MB — slow enough on a phone connection to look like
// the board never loaded at all. A curve rendered into a small inline map
// doesn't need anywhere near that many points to look smooth, so this caps
// each shape at AMTRAK_SHAPE_MAX_POINTS, evenly strided, always keeping the
// first and last point so the curve's endpoints never drift from the
// train's actual first/last stop.
const AMTRAK_SHAPE_MAX_POINTS = 300;
function downsampleShape(points) {
  if (points.length <= AMTRAK_SHAPE_MAX_POINTS) return points;
  const stride = (points.length - 1) / (AMTRAK_SHAPE_MAX_POINTS - 1);
  const out = [];
  for (let i = 0; i < AMTRAK_SHAPE_MAX_POINTS; i++) out.push(points[Math.round(i * stride)]);
  return out;
}

function loadAmtrakShapes(shapeIds) {
  const shapeById = new Map();
  if (!shapeIds.size) return shapeById;
  const lines = fs.readFileSync(path.join(AMTRAK_CACHE_DIR, "shapes.txt"), "utf8").split("\n");
  const header = splitCSVLine(lines[0]);
  const latIdx = header.indexOf("shape_pt_lat");
  const lonIdx = header.indexOf("shape_pt_lon");
  const seqIdx = header.indexOf("shape_pt_sequence");
  const pointsById = new Map();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const commaIdx = line.indexOf(",");
    const shapeId = commaIdx === -1 ? line : line.slice(0, commaIdx);
    if (!shapeIds.has(shapeId)) continue;
    const vals = splitCSVLine(line);
    if (!pointsById.has(shapeId)) pointsById.set(shapeId, []);
    pointsById.get(shapeId).push({ lat: +vals[latIdx], lon: +vals[lonIdx], seq: +vals[seqIdx] });
  }
  for (const [id, pts] of pointsById) {
    pts.sort((a, b) => a.seq - b.seq);
    shapeById.set(id, downsampleShape(pts.map((p) => [p.lat, p.lon])));
  }
  return shapeById;
}

function loadAmtrakModel() {
  const read = (f) => fs.readFileSync(path.join(AMTRAK_CACHE_DIR, f), "utf8");
  const stops = parseCSV(read("stops.txt"));
  const routes = parseCSV(read("routes.txt"));
  const trips = parseCSV(read("trips.txt"));
  const stopTimes = parseCSV(read("stop_times.txt"));
  const calendar = parseCSV(read("calendar.txt"));

  const stopNameById = new Map(stops.map((s) => [s.stop_id, s.stop_name]));
  const routeById = new Map(routes.map((r) => [r.route_id, r]));
  const tripById = new Map(trips.map((t) => [t.trip_id, t]));
  const calendarById = new Map(calendar.map((c) => [c.service_id, c]));

  const rawByTrip = new Map();
  for (const st of stopTimes) {
    if (!rawByTrip.has(st.trip_id)) rawByTrip.set(st.trip_id, []);
    rawByTrip.get(st.trip_id).push(st);
  }
  // Only trips that touch one of the board's reference stations are ever
  // read again — dropping the rest here keeps the in-memory model to a
  // small fraction of Amtrak's full national stop_times.txt.
  const boardCodes = Object.keys(AMTRAK_BOARD_STATIONS);
  // Amtrak's own published feed also carries other operators that share its
  // dispatched track — MARC's Penn Line trains between Washington and
  // Baltimore, Shore Line East, thruway-connecting buses run by outside
  // charter companies, Via Rail Canada — all bundled in as their own
  // agencies rather than filed under Amtrak itself. An "Amtrak" board
  // showing one of those (as "9400 Commuter Rail", say) reads as a mistake,
  // not a scheduling quirk, so only agency 51 ("Amtrak") makes the cut.
  const stByTrip = new Map();
  for (const [tripId, sts] of rawByTrip) {
    const trip = tripById.get(tripId);
    const route = trip && routeById.get(trip.route_id);
    if (!route || route.agency_id !== AMTRAK_AGENCY_ID) continue;
    if (!sts.some((s) => boardCodes.includes(s.stop_id))) continue;
    sts.sort((a, b) => +a.stop_sequence - +b.stop_sequence);
    stByTrip.set(tripId, sts);
  }

  const usedShapeIds = new Set();
  for (const tripId of stByTrip.keys()) {
    const trip = tripById.get(tripId);
    if (trip && trip.shape_id) usedShapeIds.add(trip.shape_id);
  }
  // A healthy feed has well over a thousand trips touching a board station,
  // and hundreds of calendar.txt service_ids — either count being this low
  // means the on-disk GTFS files are stale or corrupt (say, a prior download
  // that got truncated partway through) even though they parsed without
  // throwing. calendar.txt matters on its own: stByTrip is built from
  // stop_times/trips/routes alone, so a trip can "load" fine while every
  // service_id it references is missing, which silently makes every trip
  // look inactive forever (amtrakServiceActive always false) without
  // stByTrip's own count ever looking wrong. Accepting either case would
  // quietly zero out the one job this static schedule has: backing up the
  // board whenever amtraker.com's live feed is down. Throwing here instead
  // means that shows up as a loud, logged failure (caught by the caller)
  // rather than a board that's quietly empty with no error anywhere.
  if (stByTrip.size < 100 || calendarById.size < 20) {
    throw new Error(`Amtrak static GTFS looks stale or corrupt (${stByTrip.size} trips, ${calendarById.size} calendar entries) — refusing to use it`);
  }

  const shapeById = loadAmtrakShapes(usedShapeIds);

  amtrakModel = { stopNameById, routeById, tripById, stByTrip, calendarById, shapeById };
  console.log(`Amtrak: loaded ${stByTrip.size} trips touching a board station (of ${trips.length} nationwide), ${shapeById.size} route shapes`);
}

const DOW_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
function amtrakServiceActive(serviceId, dateParts) {
  const cal = amtrakModel.calendarById.get(serviceId);
  if (!cal) return false;
  const ymd = ymdKey(dateParts);
  if (ymd < cal.start_date || ymd > cal.end_date) return false;
  const dow = DOW_NAMES[new Date(Date.UTC(dateParts.y, dateParts.mo - 1, dateParts.d)).getUTCDay()];
  return cal[dow] === "1";
}

// The printed schedule's own version of amtrakTrainEntries — same output
// shape (so the two merge without special-casing) but every stop's time
// comes straight from GTFS, none of it confirmed live. Every stop's clock
// time is read in Penn Station's own timezone (America/New_York); Amtrak's
// GTFS times are not guaranteed to be authored per-stop-local for legs
// outside the Eastern time zone, so a schedule-only train's OTHER stops
// (outside NY) can be off by an hour where the country changes time zones —
// a known, accepted approximation since this data only ever backs up the
// live feed, never replaces it once amtraker.com is actually tracking a run.
function amtrakScheduleEntries(now, stationCode) {
  if (!amtrakModel) return [];
  const nowParts = nyDateParts(now);
  const yParts = nyDateParts(new Date(now.getTime() - 86400000));
  const tParts = nyDateParts(new Date(now.getTime() + 86400000));
  const dateContexts = [yParts, nowParts, tParts];

  const entries = [];
  for (const [tripId, sts] of amtrakModel.stByTrip) {
    const trip = amtrakModel.tripById.get(tripId);
    if (!trip) continue;
    const route = amtrakModel.routeById.get(trip.route_id);
    for (const parts of dateContexts) {
      if (!amtrakServiceActive(trip.service_id, parts)) continue;
      const stations = sts.map((s) => {
        const coords = amtrakStationCoords.get(s.stop_id);
        return {
          code: s.stop_id, name: amtrakCityName(s.stop_id, amtrakModel.stopNameById.get(s.stop_id) || s.stop_id),
          lat: coords ? coords.lat : null, lon: coords ? coords.lon : null,
          schedArrMs: gtfsTimeToMs(parts, s.arrival_time), schedDepMs: gtfsTimeToMs(parts, s.departure_time),
          arrMs: null, depMs: null, status: null, track: null,
        };
      });
      const idx = stations.findIndex((s) => s.code === stationCode);
      if (idx === -1) continue;
      const at = stations[idx];
      const common = {
        trainNum: trip.trip_short_name, trainID: null, routeName: route ? route.route_long_name : "",
        color: (route && route.route_color) || "0039a6", textColor: (route && route.route_text_color) || "ffffff",
        lat: null, lon: null, velocity: null, heading: null, stations, live: false,
        shape: amtrakModel.shapeById.get(trip.shape_id) || null,
      };
      if (idx > 0) {
        const from = stations[0];
        entries.push({ ...common, event: "arr", other: amtrakCityName(from.code, from.name), schedMs: at.schedArrMs, atMs: at.schedArrMs, track: null });
      }
      if (idx < stations.length - 1) {
        const to = stations[stations.length - 1];
        entries.push({ ...common, event: "dep", other: amtrakCityName(to.code, to.name), schedMs: at.schedDepMs, atMs: at.schedDepMs, track: null });
      }
    }
  }
  return entries;
}

// The live feed's entries for one reference station, computed at request
// time from the last full fetch — cheap enough (a few hundred trains
// nationwide) that there is no need to precompute this per station on every
// 30s refresh, only to throw two of the three away.
function amtrakLiveEntries(stationCode) {
  if (!amtrakTrainsJson) return [];
  const entries = [];
  for (const num of Object.keys(amtrakTrainsJson)) {
    for (const train of amtrakTrainsJson[num]) entries.push(...amtrakTrainEntries(train, stationCode));
  }
  return entries;
}

// Live data wins where both exist (matched by train number + which board it's
// on — Amtrak train numbers are unique per direction per day) since it's
// strictly more informative; the schedule fills in everything live tracking
// hasn't picked up yet, and stays as the record for anything live tracking
// never mentions at all (a schedule change amtraker.com hasn't caught, etc).
function amtrakMergedEntries(now, stationCode) {
  const nowMs = now.getTime();
  const merged = new Map();
  // amtrakScheduleEntries checks yesterday/today/tomorrow's service calendar
  // for each trip, so a train that runs daily shows up here three times —
  // once per candidate day — under the same trainNum+event key. Naively
  // keeping whichever came last always picked tomorrow's occurrence (last
  // in that day order) even when today's later-this-day run was the one
  // that actually belonged on the board, so this keeps whichever candidate
  // is closest to right now instead.
  for (const e of amtrakScheduleEntries(now, stationCode)) {
    const key = e.trainNum + "|" + e.event;
    const existing = merged.get(key);
    const better = !existing || existing.schedMs == null ||
      (e.schedMs != null && Math.abs(e.schedMs - nowMs) < Math.abs(existing.schedMs - nowMs));
    if (better) merged.set(key, e);
  }
  // amtraker.com's live feed has the same daily-train wrinkle as the static
  // schedule above: a long-distance train that runs once a day (Crescent,
  // Silver Meteor, ...) can show up under its train number for a DIFFERENT
  // day's run than the one that belongs on this board — a once-daily train
  // is typically still finishing yesterday's multi-day trip when today's
  // instance hasn't left yet (amtraker only reports the currently-active
  // run, not a future one), so without a proximity check a live entry for
  // a train still rolling through Alabama from yesterday's 2pm NYP
  // departure silently overwrote today's correct, not-yet-departed 2pm
  // entry from the static schedule. This used to only compare against an
  // existing LIVE entry's proximity, never against a static one's — live
  // "always wins" is only true when the live entry is actually the same
  // real-world occurrence, which proximity-to-now is what actually tells
  // you, regardless of which side (live or static) got there first.
  //
  // amtraker.com's live feed also has no route-shape data of its own, so a
  // live entry overwriting a schedule entry would otherwise silently drop
  // the real rail-alignment shape the schedule side already looked up —
  // carry it forward whenever the live entry doesn't have one of its own.
  for (const e of amtrakLiveEntries(stationCode)) {
    const key = e.trainNum + "|" + e.event;
    const existing = merged.get(key);
    if (existing && existing.schedMs != null && e.schedMs != null &&
        Math.abs(existing.schedMs - nowMs) < Math.abs(e.schedMs - nowMs)) {
      continue;
    }
    const prevShape = existing && existing.shape;
    merged.set(key, prevShape && !e.shape ? { ...e, shape: prevShape } : e);
  }
  return [...merged.values()];
}

// Turns a raw arrival/departure entry into what the board actually shows,
// evaluated fresh against "now" — the departed/arrived grace windows are a
// function of the current instant, not of whenever the feed last refreshed,
// so this runs at request time rather than being baked into the fetch cache.
function amtrakBoardRow(entry, nowMs, companionDep) {
  if (entry.schedMs == null || entry.atMs == null) return null;
  // Amtrak's own per-stop status, when available, overrides a stale atMs
  // estimate — amtraker.com doesn't reliably forecast a growing delay
  // onto a stop/event the train hasn't reached yet, so a late train's
  // estimate can sit stale near its original schedule while the train is
  // genuinely still Enroute (or, for a departure, still sitting at the
  // Station, not yet gone). Without this, "now" passing that stale
  // estimate by the grace window dropped the row off the board — read as
  // "already arrived/departed and gone" — well before it actually was.
  const notYetHappened = entry.event === "dep"
    ? entry.status === "Enroute" || entry.status === "Station"
    : entry.status === "Enroute";
  const passed = !notYetHappened && nowMs >= entry.atMs;
  if (entry.event === "dep") {
    if (passed && nowMs - entry.atMs > AMTRAK_DEP_GRACE_MS) return null;
  } else if (companionDep && companionDep.atMs != null) {
    // Not this train's final stop — it's scheduled to leave again from the
    // same station, so it keeps reading "Arrived" for as long as that
    // takes, not a fixed window, and drops only once it's actually left.
    if (passed && nowMs >= companionDep.atMs) return null;
  } else if (passed && nowMs - entry.atMs > AMTRAK_ARR_GRACE_MS) {
    return null;
  }
  let state;
  if (passed) state = entry.event === "dep" ? "departed" : "arrived";
  else if (entry.live === false) state = "scheduled"; // on the printed timetable, not live-tracked yet
  else state = entry.atMs - entry.schedMs > AMTRAK_DELAY_THRESHOLD_MS ? "delayed" : "on-time";

  // amtraker.com occasionally reports a GPS fix that's just stuck at an
  // earlier stop (the train's actual per-stop arrival/departure times keep
  // moving normally, but lat/lon never updates past, say, its origin) — the
  // live dot then sits a city away from where the train's own schedule says
  // it actually is. amtrakEstimatePosition gives an independent, actual-
  // time estimate; when the two disagree by more than a sane GPS-lag
  // margin, the live fix is almost certainly stale, so this falls back to
  // that estimate instead (flagged the same way NJT already flags its own
  // estimated positions) rather than show something visibly wrong on the
  // map.
  const AMTRAK_LIVE_FIX_SANITY_MILES = 50;
  let lat = entry.lat, lon = entry.lon, estimated = false;
  if (entry.live && lat != null && lon != null) {
    const interp = amtrakEstimatePosition(entry, nowMs);
    if (interp && haversineMiles(lat, lon, interp[0], interp[1]) > AMTRAK_LIVE_FIX_SANITY_MILES) {
      lat = interp[0];
      lon = interp[1];
      estimated = true;
    }
  }

  return {
    trainNum: entry.trainNum, trainID: entry.trainID, routeName: amtrakDisplayRouteName(entry.routeName),
    color: entry.color, textColor: entry.textColor, lat, lon, estimated,
    velocity: estimated ? null : entry.velocity, heading: estimated ? null : entry.heading,
    other: entry.other, schedMs: entry.schedMs, atMs: entry.atMs, track: entry.track,
    state, stations: entry.stations, shape: entry.shape || null,
    serviceType: amtrakServiceType(entry.routeName),
    direction: amtrakRowDirection(entry.stations),
  };
}

let amtrakTrainsJson = null; // last fetch's raw /v3/trains payload, not yet filtered to any station
// The static-schedule load and the first live fetch both take a few real
// seconds after a (re)start — long enough that a request can land in
// between and see a board that's actually just not warmed up yet, not one
// that's genuinely empty. Lets the client tell "still loading" from "there
// really is nothing right now" instead of reporting the former as the latter.
let amtrakBoardWarmedUp = false;
async function refreshAmtrakBoard() {
  try {
    const res = await fetch(AMTRAK_TRAINS_URL);
    if (!res.ok) throw new Error(`Amtrak fetch ${res.status}`);
    amtrakTrainsJson = await res.json();
  } catch (e) {
    console.error("Amtrak board fetch failed (keeping last good data):", e.message);
  }
}

function amtrakBoard(stationCode) {
  const now = new Date();
  const nowMs = now.getTime();
  const entries = amtrakMergedEntries(now, stationCode);
  // One trainNum can have both an "arr" and a "dep" entry for this same
  // reference station (it arrives, then continues on) — the arrival row
  // needs to know whether its companion departure exists, and if so
  // whether it's happened yet, to decide how long to keep saying "Arrived".
  const depByTrain = new Map();
  for (const e of entries) if (e.event === "dep") depByTrain.set(e.trainNum, e);
  const departures = [], arrivals = [];
  for (const entry of entries) {
    const row = amtrakBoardRow(entry, nowMs, entry.event === "arr" ? depByTrain.get(entry.trainNum) : null);
    if (!row) continue;
    (entry.event === "dep" ? departures : arrivals).push(row);
  }
  departures.sort((a, b) => a.schedMs - b.schedMs);
  arrivals.sort((a, b) => a.schedMs - b.schedMs);
  // Below the floor means the static schedule isn't backing up the live feed
  // the way it's supposed to (failed to load, or genuinely ran dry) — worth
  // knowing about, since the whole point of merging it in was to never see
  // this. Not worth knowing about during the few seconds after a (re)start
  // before the first live fetch has even landed — every board is "below
  // floor" then, and it says so below via `warming` instead.
  if (amtrakBoardWarmedUp && (departures.length < AMTRAK_BOARD_MIN_ROWS || arrivals.length < AMTRAK_BOARD_MIN_ROWS)) {
    console.warn(`Amtrak board (${stationCode}) below the ${AMTRAK_BOARD_MIN_ROWS}-row floor: ${departures.length} departures, ${arrivals.length} arrivals`);
  }
  return {
    station: stationCode,
    departures: departures.slice(0, AMTRAK_BOARD_MAX_ROWS),
    arrivals: arrivals.slice(0, AMTRAK_BOARD_MAX_ROWS),
    updatedAt: nowMs,
    warming: !amtrakBoardWarmedUp,
  };
}

// ---------- fake Amtrak board (/settings toggle) ----------
// Standing in for amtrakBoard() above while amtraker.com's own feed is
// misbehaving — a representative mix of Acela/Regional/Keystone/Empire/
// long-distance trains, both directions, spread across a typical day.
// Builds plain "entries" in exactly the shape amtrakMergedEntries() would
// (see amtrakTrainEntries above) and runs them through the real
// amtrakBoardRow()/amtrakServiceType()/amtrakRowDirection() — so a fake
// row behaves identically to a real one everywhere downstream: grace
// windows, delay badges, service colors, the northbound overrides, and a
// tapped row's own detail sheet (map, wedge, stop list) all just work.
//
// Each stop's time is a minute-of-day offset — recomputed against TODAY's
// actual date on every call (see nyWallTimeToMs below), not a timestamp
// baked in once — so the same fixed daily "schedule" keeps producing a
// believable live-looking board (scheduled -> on-time/delayed ->
// departed/arrived -> dropped) for as long as this stays switched on,
// with no day-rollover logic needed.
const FAKE_AMTRAK_STATIONS = {
  BOS: { name: "Boston", lat: 42.3519, lon: -71.0552 },
  PVD: { name: "Providence", lat: 41.8296, lon: -71.4147 },
  NHV: { name: "New Haven", lat: 41.2968, lon: -72.9273 },
  STM: { name: "Stamford", lat: 41.0467, lon: -73.5423 },
  NYP: { name: "New York", lat: 40.7506, lon: -73.9935 },
  NWK: { name: "Newark", lat: 40.7342, lon: -74.1644 },
  TRE: { name: "Trenton", lat: 40.2171, lon: -74.7429 },
  PHL: { name: "Philadelphia", lat: 39.9566, lon: -75.1819 },
  WIL: { name: "Wilmington", lat: 39.7378, lon: -75.5496 },
  BAL: { name: "Baltimore", lat: 39.3098, lon: -76.6155 },
  BWI: { name: "BWI Airport", lat: 39.1954, lon: -76.6946 },
  WAS: { name: "Washington", lat: 38.8973, lon: -77.0063 },
  YNY: { name: "Yonkers", lat: 40.9312, lon: -73.8987 },
  PKO: { name: "Poughkeepsie", lat: 41.7004, lon: -73.9327 },
  ALB: { name: "Albany", lat: 42.6526, lon: -73.7549 },
  LNC: { name: "Lancaster", lat: 40.0379, lon: -76.3055 },
  HAR: { name: "Harrisburg", lat: 40.2663, lon: -76.8861 },
  RVR: { name: "Richmond", lat: 37.6185, lon: -77.4925 },
  SAV: { name: "Savannah", lat: 32.0772, lon: -81.1066 },
  JAX: { name: "Jacksonville", lat: 30.3274, lon: -81.6386 },
  MIA: { name: "Miami", lat: 25.7807, lon: -80.1900 },
  CLT: { name: "Charlotte", lat: 35.2143, lon: -80.8411 },
  ATL: { name: "Atlanta", lat: 33.7576, lon: -84.3908 },
  NOL: { name: "New Orleans", lat: 29.9469, lon: -90.0703 },
};
// legs[0] is the origin (travelMin/dwellMin ignored); every later leg is
// `travelMin` after the previous stop's departure, dwelling `dwellMin`
// (default 2) before its own departure — unless it's the last leg, which
// gets only an arrival (the train's actual terminus).
function fakeAmtrakStops(startMinOfDay, legs) {
  let clock = startMinOfDay;
  return legs.map((leg, i) => {
    if (i === 0) return { code: leg.code, dep: clock };
    clock += leg.travelMin;
    const arr = clock;
    if (i === legs.length - 1) return { code: leg.code, arr };
    clock += leg.dwellMin || 2;
    return { code: leg.code, arr, dep: clock };
  });
}
const FAKE_AMTRAK_TRAINS = [
  { trainNum: "2151", routeName: "Acela", mph: 125, delayMin: 0,
    stops: fakeAmtrakStops(365, [{ code: "BOS" }, { code: "NHV", travelMin: 100 }, { code: "NYP", travelMin: 70, dwellMin: 3 }, { code: "PHL", travelMin: 60, dwellMin: 3 }, { code: "BAL", travelMin: 85 }, { code: "WAS", travelMin: 40 }]) },
  { trainNum: "2254", routeName: "Acela", mph: 125, delayMin: 3,
    stops: fakeAmtrakStops(600, [{ code: "WAS" }, { code: "BAL", travelMin: 40 }, { code: "PHL", travelMin: 85, dwellMin: 3 }, { code: "NYP", travelMin: 60, dwellMin: 3 }, { code: "NHV", travelMin: 70 }, { code: "BOS", travelMin: 100 }]) },
  { trainNum: "2173", routeName: "Acela", mph: 125, delayMin: 0,
    stops: fakeAmtrakStops(1010, [{ code: "BOS" }, { code: "NHV", travelMin: 100 }, { code: "NYP", travelMin: 70, dwellMin: 3 }, { code: "PHL", travelMin: 60, dwellMin: 3 }, { code: "BAL", travelMin: 85 }, { code: "WAS", travelMin: 40 }]) },
  { trainNum: "2160", routeName: "Acela", mph: 125, delayMin: 1,
    stops: fakeAmtrakStops(780, [{ code: "WAS" }, { code: "BAL", travelMin: 40 }, { code: "PHL", travelMin: 85, dwellMin: 3 }, { code: "NYP", travelMin: 60, dwellMin: 3 }, { code: "NHV", travelMin: 70 }, { code: "BOS", travelMin: 100 }]) },
  { trainNum: "95", routeName: "Northeast Regional", mph: 80, delayMin: 0,
    stops: fakeAmtrakStops(420, [{ code: "BOS" }, { code: "PVD", travelMin: 47 }, { code: "NHV", travelMin: 53 }, { code: "STM", travelMin: 27 }, { code: "NYP", travelMin: 45, dwellMin: 3 }, { code: "NWK", travelMin: 10 }, { code: "TRE", travelMin: 35 }, { code: "PHL", travelMin: 32 }, { code: "WIL", travelMin: 20 }, { code: "BAL", travelMin: 26 }, { code: "BWI", travelMin: 12 }, { code: "WAS", travelMin: 32 }]) },
  { trainNum: "66", routeName: "Northeast Regional", mph: 80, delayMin: 22,
    stops: fakeAmtrakStops(690, [{ code: "WAS" }, { code: "BWI", travelMin: 32 }, { code: "BAL", travelMin: 12 }, { code: "WIL", travelMin: 26 }, { code: "PHL", travelMin: 20 }, { code: "TRE", travelMin: 32 }, { code: "NWK", travelMin: 35 }, { code: "NYP", travelMin: 10, dwellMin: 3 }, { code: "STM", travelMin: 45 }, { code: "NHV", travelMin: 27 }, { code: "PVD", travelMin: 53 }, { code: "BOS", travelMin: 47 }]) },
  { trainNum: "171", routeName: "Northeast Regional", mph: 80, delayMin: 0,
    stops: fakeAmtrakStops(920, [{ code: "BOS" }, { code: "PVD", travelMin: 47 }, { code: "NHV", travelMin: 53 }, { code: "STM", travelMin: 27 }, { code: "NYP", travelMin: 45, dwellMin: 3 }, { code: "NWK", travelMin: 10 }, { code: "TRE", travelMin: 35 }, { code: "PHL", travelMin: 32 }, { code: "WIL", travelMin: 20 }, { code: "BAL", travelMin: 26 }, { code: "BWI", travelMin: 12 }, { code: "WAS", travelMin: 32 }]) },
  { trainNum: "94", routeName: "Northeast Regional", mph: 80, delayMin: 5,
    stops: fakeAmtrakStops(1130, [{ code: "WAS" }, { code: "BWI", travelMin: 32 }, { code: "BAL", travelMin: 12 }, { code: "WIL", travelMin: 26 }, { code: "PHL", travelMin: 20 }, { code: "TRE", travelMin: 32 }, { code: "NWK", travelMin: 35 }, { code: "NYP", travelMin: 10, dwellMin: 3 }, { code: "STM", travelMin: 45 }, { code: "NHV", travelMin: 27 }, { code: "PVD", travelMin: 53 }, { code: "BOS", travelMin: 47 }]) },
  { trainNum: "643", routeName: "Keystone Service", mph: 70, delayMin: 0,
    stops: fakeAmtrakStops(530, [{ code: "HAR" }, { code: "LNC", travelMin: 35 }, { code: "PHL", travelMin: 75, dwellMin: 3 }, { code: "NYP", travelMin: 75 }]) },
  { trainNum: "648", routeName: "Keystone Service", mph: 70, delayMin: 8,
    stops: fakeAmtrakStops(1050, [{ code: "NYP" }, { code: "PHL", travelMin: 75, dwellMin: 3 }, { code: "LNC", travelMin: 75 }, { code: "HAR", travelMin: 35 }]) },
  { trainNum: "283", routeName: "Empire Service", mph: 70, delayMin: 0,
    stops: fakeAmtrakStops(480, [{ code: "ALB" }, { code: "PKO", travelMin: 70 }, { code: "YNY", travelMin: 70 }, { code: "NYP", travelMin: 35 }]) },
  { trainNum: "280", routeName: "Empire Service", mph: 70, delayMin: 4,
    stops: fakeAmtrakStops(960, [{ code: "NYP" }, { code: "YNY", travelMin: 35 }, { code: "PKO", travelMin: 70 }, { code: "ALB", travelMin: 70 }]) },
  { trainNum: "19", routeName: "Crescent", mph: 79, delayMin: 12,
    stops: fakeAmtrakStops(740, [{ code: "NYP" }, { code: "PHL", travelMin: 65, dwellMin: 3 }, { code: "WAS", travelMin: 125, dwellMin: 3 }, { code: "CLT", travelMin: 390, dwellMin: 3 }, { code: "ATL", travelMin: 150, dwellMin: 3 }, { code: "NOL", travelMin: 480 }]) },
  { trainNum: "91", routeName: "Silver Meteor", mph: 79, delayMin: 0,
    stops: fakeAmtrakStops(830, [{ code: "NYP" }, { code: "PHL", travelMin: 65, dwellMin: 3 }, { code: "WAS", travelMin: 125, dwellMin: 3 }, { code: "RVR", travelMin: 130, dwellMin: 3 }, { code: "SAV", travelMin: 330, dwellMin: 3 }, { code: "JAX", travelMin: 90, dwellMin: 3 }, { code: "MIA", travelMin: 360 }]) },
  { trainNum: "55", routeName: "Vermonter", mph: 79, delayMin: 30,
    stops: fakeAmtrakStops(650, [{ code: "WAS" }, { code: "BAL", travelMin: 40, dwellMin: 2 }, { code: "PHL", travelMin: 70, dwellMin: 2 }, { code: "NYP", travelMin: 115, dwellMin: 3 }, { code: "NHV", travelMin: 100 }]) },
  { trainNum: "89", routeName: "Palmetto", mph: 79, delayMin: 0,
    stops: fakeAmtrakStops(1090, [{ code: "NYP" }, { code: "PHL", travelMin: 65, dwellMin: 3 }, { code: "WAS", travelMin: 125, dwellMin: 3 }, { code: "RVR", travelMin: 130, dwellMin: 3 }, { code: "SAV", travelMin: 330 }]) },
];
// A stop's status is the one real per-stop field amtrakBoardRow() leans on
// to override a stale timestamp (see notYetHappened there) — derived the
// same way Amtrak's own feed reports it: "Enroute" until the train's
// actually reached this stop, "Station" while it's sitting here having
// arrived but not yet left, "Departed" once it has.
function fakeAmtrakStopStatus(nowMs, arrAtMs, depAtMs) {
  if (depAtMs != null && nowMs >= depAtMs) return "Departed";
  if (arrAtMs != null && nowMs >= arrAtMs) return "Station";
  return "Enroute";
}
function fakeAmtrakEntries(stationCode, nowMs) {
  const dateParts = nyDateParts(new Date(nowMs));
  const minToMs = (min) => min == null ? null : nyWallTimeToMs(dateParts, Math.floor(min / 60), min - Math.floor(min / 60) * 60, 0);
  const entries = [];
  for (const train of FAKE_AMTRAK_TRAINS) {
    const idx = train.stops.findIndex((s) => s.code === stationCode);
    if (idx === -1) continue;
    const delayMs = train.delayMin * 60000;
    const stations = train.stops.map((s) => {
      const info = FAKE_AMTRAK_STATIONS[s.code];
      const schedArrMs = minToMs(s.arr), schedDepMs = minToMs(s.dep);
      const arrMs = schedArrMs != null ? schedArrMs + delayMs : null;
      const depMs = schedDepMs != null ? schedDepMs + delayMs : null;
      return {
        code: s.code, name: info.name, lat: info.lat, lon: info.lon,
        schedArrMs, schedDepMs, arrMs, depMs,
        status: fakeAmtrakStopStatus(nowMs, arrMs, depMs), track: null,
      };
    });
    const at = stations[idx];
    const first = stations[0], last = stations[stations.length - 1];
    // Only moving (nonzero speed) once genuinely underway — sitting at a
    // station, or not yet reached it at all, shows no speed, same as a
    // real train's wedge.
    const moving = at.status === "Enroute" && idx > 0;
    const common = {
      trainNum: train.trainNum, trainID: train.trainNum, routeName: train.routeName,
      color: "0039a6", textColor: "ffffff",
      lat: moving ? at.lat : null, lon: moving ? at.lon : null,
      velocity: moving ? train.mph : null, heading: null,
      stations, live: true,
    };
    if (idx > 0) {
      entries.push({ ...common, event: "arr", other: first.name, schedMs: at.schedArrMs, atMs: at.arrMs, track: at.track, status: at.status });
    }
    if (idx < stations.length - 1) {
      entries.push({ ...common, event: "dep", other: last.name, schedMs: at.schedDepMs, atMs: at.depMs, track: at.track, status: at.status });
    }
  }
  return entries;
}
function fakeAmtrakBoard(stationCode) {
  const nowMs = Date.now();
  const entries = fakeAmtrakEntries(stationCode, nowMs);
  const depByTrain = new Map();
  for (const e of entries) if (e.event === "dep") depByTrain.set(e.trainNum, e);
  const departures = [], arrivals = [];
  for (const entry of entries) {
    const row = amtrakBoardRow(entry, nowMs, entry.event === "arr" ? depByTrain.get(entry.trainNum) : null);
    if (!row) continue;
    (entry.event === "dep" ? departures : arrivals).push(row);
  }
  departures.sort((a, b) => a.schedMs - b.schedMs);
  arrivals.sort((a, b) => a.schedMs - b.schedMs);
  return {
    station: stationCode,
    departures: departures.slice(0, AMTRAK_BOARD_MAX_ROWS),
    arrivals: arrivals.slice(0, AMTRAK_BOARD_MAX_ROWS),
    updatedAt: nowMs,
    warming: false,
    fake: true,
  };
}

// LIRR's own trip_short_name is a real train number (e.g. "2607"), same
// idea as Amtrak/NJT's — the raw GTFS tripId ("GO202_26_2") is an internal
// schedule-generator ID, never something a rider would recognize.
function lirrTrainNum(tripId) {
  const trip = lirrModel && lirrModel.tripById.get(tripId);
  return (trip && trip.trip_short_name) || tripId;
}
// LIRR's GTFS has no route_short_name at all (unlike NJT's) — every branch
// is "<Name> Branch"/"<Name> Service"/"<Name> Zone" in route_long_name, and
// combined with a train number that's consistently too long for the
// board's train column to fit on one line. Hand-picked short forms, same
// idea as NJT's own shortRouteName.
const LIRR_ROUTE_ABBR = {
  "Babylon Branch": "Babylon",
  "Hempstead Branch": "Hempstead",
  "Oyster Bay Branch": "Oyster Bay",
  "Ronkonkoma Branch": "Ronkonkoma",
  "Montauk Branch": "Montauk",
  "Long Beach Branch": "Long Beach",
  "Far Rockaway Branch": "Far Rockaway",
  "West Hempstead Branch": "W. Hempstead",
  "Port Washington Branch": "Port Wash.",
  "Port Jefferson Branch": "Port Jeff.",
  "Belmont Park": "Belmont Park",
  "City Terminal Zone": "City Terminal",
  "Greenport Service": "Greenport",
};
function lirrShortRouteName(name) {
  return LIRR_ROUTE_ABBR[name] || (name || "").replace(/ (Branch|Service|Zone)$/, "");
}
// LIRR's own per-station board (/lirr-board) is departures-only, same as a
// real terminal board — this is the one spot in the app that also needs
// LIRR arrivals (the /trains page's own Penn-anchored LIRR board), so both
// directions get normalized into the same shape Amtrak/NJT's board rows
// already use: { trainNum, routeName, color, textColor, other, schedMs,
// atMs, state, track, stations, vehicle }. computeStationDepartures/
// computeStationArrivals already classify state themselves (including the
// departed/arrived grace windows), so these just carry it through.
function lirrPennDepartureRow(row) {
  return {
    trainNum: lirrTrainNum(row.tripId), routeName: lirrShortRouteName(row.route && row.route.name),
    color: (row.route && row.route.color) || "6a6a6a", textColor: (row.route && row.route.textColor) || "ffffff",
    other: row.destName, schedMs: row.schedDepMs, atMs: row.depMs,
    state: row.state,
    track: row.track, stations: row.stops, vehicle: row.vehicle,
  };
}
function lirrPennArrivalRow(row) {
  return {
    trainNum: lirrTrainNum(row.tripId), routeName: lirrShortRouteName(row.route && row.route.name),
    color: (row.route && row.route.color) || "6a6a6a", textColor: (row.route && row.route.textColor) || "ffffff",
    other: row.originName, schedMs: row.schedArrMs, atMs: row.arrMs,
    state: row.state,
    track: row.track, stations: row.stops, vehicle: row.vehicle,
  };
}
const LIRR_PENN_BOARD_MAX_ROWS = 40;
function lirrPennBoard() {
  if (!lirrModel) return { departures: [], arrivals: [] };
  const nowMs = Date.now();
  return {
    departures: computeStationDepartures(lirrCandidatesCache, lirrModel, PENN_STOP_ID, nowMs, lirrRealtimeByTrip, LIRR_PENN_BOARD_MAX_ROWS).map(lirrPennDepartureRow),
    arrivals: computeStationArrivals(lirrCandidatesCache, lirrModel, PENN_STOP_ID, nowMs, lirrRealtimeByTrip, LIRR_PENN_BOARD_MAX_ROWS).map(lirrPennArrivalRow),
  };
}

async function startAmtrakBoard() {
  await refreshAmtrakStations();
  setInterval(refreshAmtrakStations, AMTRAK_STATIONS_REFRESH_MS);
  const loadStaticSchedule = async () => {
    try {
      await ensureAmtrakStaticGTFS();
      loadAmtrakModel();
    } catch (e) {
      console.error("Amtrak static schedule failed to load (board will be live-only):", e.message);
      // Whatever's on disk just failed to produce a usable model — force a
      // real re-download on the next attempt instead of silently reusing the
      // same stale/corrupt files for a full day under the normal freshness
      // window.
      try { fs.unlinkSync(path.join(AMTRAK_CACHE_DIR, ".fetched-at")); } catch {}
    }
  };
  await loadStaticSchedule();
  setInterval(loadStaticSchedule, AMTRAK_STATIC_REFRESH_MS);
  await refreshAmtrakBoard();
  amtrakBoardWarmedUp = true;
  setInterval(refreshAmtrakBoard, AMTRAK_REFRESH_MS);
}

// ---------- Amtrak Northeast Corridor map ----------

// Named long-distance trains (Crescent, Silver Meteor, Cardinal, Lake Shore
// Limited, ...) never actually say "long distance" in their route name, so
// that used to be a dead check that fell through to the gray "other"
// bucket for every one of them. There is no real "other" category in
// Amtrak's board — anything that isn't one of the four short/named
// corridor services (Acela, Regional, Keystone, Empire/Adirondack) *is*
// a long-distance train, so that's the fallback now instead of a check
// that could never match.
function amtrakServiceType(routeName) {
  if (!routeName) return "longdist";
  const name = routeName.toLowerCase();
  if (name.includes("acela")) return "acela";
  if (name.includes("keystone")) return "keystone";
  // Adirondack, Maple Leaf, and Ethan Allen Express all share the Empire
  // Corridor's Hudson Line trackage out of NYP before splitting off toward
  // Montreal, Toronto, or Vermont respectively — same family as Empire
  // Service itself, just with a different final destination. Matching on
  // just "empire" also caught Empire Builder (Chicago–Seattle/Portland), a
  // long-distance train that has nothing to do with the Empire Corridor —
  // "empire service" is specific enough to exclude it.
  if (name.includes("empire service") || name.includes("adirondack") || name.includes("maple leaf") || name.includes("ethan allen")) return "empire";
  if (name.includes("northeast regional")) return "regional";
  if (name.includes("northeast direct")) return "regional";
  if (name.includes("auto train")) return "autotrain";
  if (name.includes("pacific surfliner")) return "surfliner";
  if (name.includes("capitol corridor")) return "capitolcorridor";
  if (name.includes("san joaquin")) return "sanjoaquin";
  if (name.includes("heartland flyer")) return "heartlandflyer";
  return "longdist";
}

// Northbound/southbound for a board row, used to invert Northeast Regional's
// row color (see the board pages' SERVICE_COLORS note). The NEC runs
// roughly south-to-north (DC/Virginia up through Boston), so a trip's own
// origin-to-destination latitude change already says which way it's
// running — no live heading needed, so this works for a schedule-only row
// exactly as well as a live-tracked one.
function amtrakRowDirection(stations) {
  if (!Array.isArray(stations) || stations.length < 2) return null;
  const first = stations[0], last = stations[stations.length - 1];
  if (first.lat == null || last.lat == null || last.lat === first.lat) return null;
  return last.lat > first.lat ? "north" : "south";
}

// Shortens a couple of Amtrak's own route names for display everywhere a
// train's route name shows up (board rows, the detail sheet, the NEC map).
// Classification above always runs on the untouched name first — shortening
// here never feeds back into amtrakServiceType.
function amtrakDisplayRouteName(routeName) {
  if (!routeName) return routeName;
  if (routeName === "Keystone Service") return "Keystone";
  if (routeName === "Northeast Regional") return "NE Regional";
  return routeName;
}

// Position a train along its shape at the given time, interpolating between stops
function trainPositionOnShape(entry, nowMs) {
  if (!entry.stations || entry.stations.length < 2) return null;
  if (!entry.shape || entry.shape.length < 2) return null;

  // Find the train's current segment
  let fromIdx = -1, toIdx = -1;
  for (let i = 0; i < entry.stations.length - 1; i++) {
    const from = entry.stations[i];
    const to = entry.stations[i + 1];
    if (from.depMs == null || to.arrMs == null) continue;
    if (nowMs >= from.depMs && nowMs <= to.arrMs) {
      fromIdx = i;
      toIdx = i + 1;
      break;
    }
  }

  if (fromIdx === -1) return null;

  const fromStop = entry.stations[fromIdx];
  const toStop = entry.stations[toIdx];
  const totalMs = toStop.arrMs - fromStop.depMs;
  const elapsedMs = nowMs - fromStop.depMs;
  const progress = Math.max(0, Math.min(1, elapsedMs / totalMs));

  // Interpolate along shape between from and to coordinates
  const fromCoord = fromStop.lat != null && fromStop.lon != null ? [fromStop.lat, fromStop.lon] : null;
  const toCoord = toStop.lat != null && toStop.lon != null ? [toStop.lat, toStop.lon] : null;

  if (fromCoord && toCoord) {
    return [
      fromCoord[0] + (toCoord[0] - fromCoord[0]) * progress,
      fromCoord[1] + (toCoord[1] - fromCoord[1]) * progress,
    ];
  }

  return null;
}

// trainPositionOnShape only resolves a position while the train is strictly
// between two stops' own ACTUAL times (depMs of one, arrMs of the next) —
// it comes back empty while a train is dwelling at a stop (arrived but not
// yet past its own recorded departure, which amtraker.com sometimes pads
// well past when it realistically should have left) or when a stop's
// actual times are missing. The client's own "next stop" determination
// already has to handle exactly that with a looser, arrival-only rule —
// this uses the same rule to fall back to a straight line between those
// same two stops, so the two never disagree about which segment the
// train is in.
function amtrakEstimatePosition(entry, nowMs) {
  const shaped = trainPositionOnShape(entry, nowMs);
  if (shaped) return shaped;
  const stations = entry.stations;
  if (!stations || stations.length < 2) return null;
  let nextIdx = -1;
  for (let i = 0; i < stations.length; i++) {
    const ref = stations[i].arrMs != null ? stations[i].arrMs : stations[i].depMs;
    if (ref == null || nowMs < ref) { nextIdx = i; break; }
  }
  if (nextIdx <= 0 || nextIdx >= stations.length) return null;
  const prev = stations[nextIdx - 1], next = stations[nextIdx];
  if (prev.lat == null || next.lat == null) return null;
  const prevMs = prev.depMs != null ? prev.depMs : prev.arrMs;
  const nextMs = next.arrMs != null ? next.arrMs : next.schedArrMs;
  if (prevMs == null || nextMs == null || nextMs <= prevMs) {
    // No usable timing to interpolate with — the midpoint is still a far
    // better guess than a GPS fix that's a whole state away.
    return [(prev.lat + next.lat) / 2, (prev.lon + next.lon) / 2];
  }
  const progress = Math.max(0, Math.min(1, (nowMs - prevMs) / (nextMs - prevMs)));
  return [prev.lat + (next.lat - prev.lat) * progress, prev.lon + (next.lon - prev.lon) * progress];
}

// Great-circle distance in miles — only ever used to sanity-check a live GPS
// fix against where the train ought to be, so it doesn't need to be exact.
function haversineMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Convert compass direction to bearing (0-360 degrees)
function compassToBearing(compass) {
  if (!compass) return 0;
  const map = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  return map[compass.toUpperCase()] || 0;
}

// The reverse — a numeric bearing back to a compass label, for the detail
// panel's "68 mph NE" line. Works whether the bearing came from amtraker's
// own compass reading or was calculated from two stops' coordinates, since
// by this point it's just a number either way.
const COMPASS_LABELS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
function bearingToCompass(bearing) {
  if (bearing == null || !Number.isFinite(bearing)) return null;
  const idx = Math.round((((bearing % 360) + 360) % 360) / 22.5) % 16;
  return COMPASS_LABELS[idx];
}

// Calculate bearing (0-360 degrees) from two points
function calculateBearing(from, to) {
  const lat1 = from[0] * Math.PI / 180;
  const lat2 = to[0] * Math.PI / 180;
  const dlon = (to[1] - from[1]) * Math.PI / 180;

  const y = Math.sin(dlon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dlon);
  let bearing = Math.atan2(y, x) * 180 / Math.PI;
  bearing = (bearing + 360) % 360;
  return bearing;
}

// Every currently-tracked train nationwide, not just the Northeast Corridor
// (the map this feeds started as NEC-only; the name stuck around after the
// scope grew, but nothing about the function itself is NEC-specific anymore).
function getActiveNationalTrains() {
  if (!amtrakTrainsJson) return [];

  const now = new Date();
  const nowMs = now.getTime();
  const trains = [];

  for (const num of Object.keys(amtrakTrainsJson)) {
    for (const train of amtrakTrainsJson[num]) {
      const stations = amtrakNormalizeStations(train.stations);

      // Find the segment the train is currently in, or will be in next
      let fromIdx = -1;
      let lat, lon, bearing = train.heading;

      for (let i = 0; i < stations.length - 1; i++) {
        const from = stations[i];
        const to = stations[i + 1];
        if (from.depMs == null || to.arrMs == null) continue;

        if (nowMs >= from.depMs && nowMs <= to.arrMs) {
          // Currently in transit between these stops
          fromIdx = i;
          break;
        } else if (nowMs < from.depMs) {
          // Future train, show from current position
          if (train.lat != null && train.lon != null) {
            lat = train.lat;
            lon = train.lon;
          }
          break;
        }
      }

      // If we didn't find a position yet (train hasn't started or is completed), use actual position
      if (lat == null && train.lat != null && train.lon != null) {
        lat = train.lat;
        lon = train.lon;
      }

      // If we're in a segment, interpolate
      if (fromIdx >= 0 && lat == null) {
        const from = stations[fromIdx];
        const to = stations[fromIdx + 1];
        const totalMs = to.arrMs - from.depMs;
        const elapsedMs = nowMs - from.depMs;
        const progress = Math.max(0, Math.min(1, elapsedMs / totalMs));

        if (from.lat != null && from.lon != null && to.lat != null && to.lon != null) {
          lat = from.lat + (to.lat - from.lat) * progress;
          lon = from.lon + (to.lon - from.lon) * progress;

          if (!bearing) {
            bearing = calculateBearing([lat, lon], [to.lat, to.lon]);
          }
        } else if (train.lat != null && train.lon != null) {
          lat = train.lat;
          lon = train.lon;
        }
      }

      if (lat == null || lon == null) continue;

      // Convert heading to numeric bearing if it's a compass direction
      const numericBearing = typeof bearing === 'string' ? compassToBearing(bearing) : bearing;

      trains.push({
        trainNum: train.trainNum,
        routeName: amtrakDisplayRouteName(train.routeName),
        serviceType: amtrakServiceType(train.routeName),
        direction: amtrakRowDirection(stations),
        lat,
        lon,
        heading: numericBearing,
        directionLabel: bearingToCompass(numericBearing),
        velocity: Number.isFinite(train.velocity) ? Math.round(train.velocity) : null,
        color: train.iconColor || "0039a6",
        textColor: train.textColor || "ffffff",
        stations: stations.map(s => ({
          code: s.code,
          name: amtrakCityName(s.code, s.name),
          schedArrMs: s.schedArrMs,
          schedDepMs: s.schedDepMs,
          arrMs: s.arrMs,
          depMs: s.depMs,
          status: s.status,
        })),
      });
    }
  }

  return trains;
}

// ---------- Video transcription (local Whisper) ----------
// Given a video URL, downloads just its audio with yt-dlp, converts it to
// the 16kHz mono WAV whisper.cpp wants with ffmpeg, then transcribes it
// with a local whisper.cpp build — no API key and no per-video cost, at
// the price of needing all three tools installed wherever this server
// actually runs. None of them exist in the sandbox this was written in;
// only the iMac running the real server needs them. A missing binary
// surfaces as a normal failed-job error rather than crashing the server.
// Jobs run one at a time — whisper.cpp is CPU-bound and a second one
// competing for the same cores would just slow both down — so a second
// request queues behind whatever's already transcribing.
const YTDLP_BIN = process.env.YTDLP_BIN || "yt-dlp";
const FFMPEG_BIN = process.env.FFMPEG_BIN || "ffmpeg";
const WHISPER_BIN = process.env.WHISPER_BIN || "whisper-cli";
const WHISPER_MODEL = process.env.WHISPER_MODEL || path.join(__dirname, ".whisper-models", "ggml-base.en.bin");
const TRANSCRIBE_DIR = path.join(__dirname, ".transcribe-tmp");
const TRANSCRIBE_JOB_TTL_MS = 60 * 60 * 1000; // finished jobs are forgotten an hour after they land

const transcribeJobs = new Map(); // id -> { status, phase, title, text, error, createdAt }
const transcribeQueue = [];
let transcribeRunning = false;

// A launchd-run process (which is how this server actually runs on the
// iMac) doesn't inherit the interactive shell's PATH, so it never sees
// Homebrew's /opt/homebrew/bin (Apple Silicon) or /usr/local/bin (Intel) —
// yt-dlp, ffmpeg, and whisper-cli all live there. Appending both paths
// here means this works launchd or not, without needing the plist edited.
const SPAWN_ENV = {
  ...process.env,
  PATH: `${process.env.PATH || ""}:/opt/homebrew/bin:/usr/local/bin`,
};

function runCmd(bin, args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { env: SPAWN_ENV });
    } catch (e) {
      return reject(new Error(`${bin} failed to start: ${e.message}`));
    }
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (e) => {
      reject(new Error(e.code === "ENOENT" ? `${bin} is not installed (or not on PATH)` : `${bin} failed to start: ${e.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited with code ${code}${stderr ? ": " + stderr.trim().slice(-500) : ""}`));
    });
  });
}

function queueTranscription(videoUrl) {
  const id = crypto.randomUUID();
  transcribeJobs.set(id, { status: "queued", phase: "Queued", title: null, text: null, error: null, createdAt: Date.now() });
  transcribeQueue.push({ id, videoUrl });
  processTranscribeQueue();
  return id;
}

async function processTranscribeQueue() {
  if (transcribeRunning) return;
  const next = transcribeQueue.shift();
  if (!next) return;
  transcribeRunning = true;
  try {
    await runTranscriptionJob(next.id, next.videoUrl);
  } finally {
    transcribeRunning = false;
    processTranscribeQueue();
  }
}

// Parses whisper.cpp's SRT output into { startMs, text } cues, keeping just
// enough (each cue's start time and its text) to lay timecodes back over
// the transcript — the cue end times and index numbers aren't needed here.
function parseSrt(srtContent) {
  const blocks = srtContent.replace(/\r/g, "").split(/\n\n+/).map((b) => b.trim()).filter(Boolean);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const m = (lines[1] || "").match(/(\d{2}):(\d{2}):(\d{2}),(\d{3})\s*-->/);
    if (!m) continue;
    const startMs = ((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 1000) + +m[4];
    const text = lines.slice(2).join(" ").trim();
    if (text) cues.push({ startMs, text });
  }
  return cues;
}

// "(:00)", "(:10)", ... "(:50)", then "(1:00)", "(1:10)", ... — the plain
// ":SS" form once past a minute would be ambiguous (which minute?), so only
// the first minute gets the bare seconds shorthand editors write by hand.
function formatTimeMark(totalSec) {
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, "0");
  return m === 0 ? `(:${s})` : `(${m}:${s})`;
}

// Walks the cues in order, dropping in every 10-second mark up through
// (and including) whatever boundary each cue's start time has reached —
// a long silent gap gets several marks in a row before the next spoken
// line, rather than being skipped, so the timeline stays accurate.
function buildTimestampedTranscript(cues) {
  let nextBoundarySec = 0;
  const parts = [];
  for (const cue of cues) {
    const startSec = Math.floor(cue.startMs / 1000);
    while (nextBoundarySec <= startSec) {
      parts.push(formatTimeMark(nextBoundarySec));
      nextBoundarySec += 10;
    }
    parts.push(cue.text);
  }
  return parts.join(" ").replace(/[ \t]+/g, " ").trim();
}

async function runTranscriptionJob(id, videoUrl) {
  const job = transcribeJobs.get(id);
  const dir = path.join(TRANSCRIBE_DIR, id);
  try {
    fs.mkdirSync(dir, { recursive: true });

    job.status = "running";

    // Best-effort title lookup, kept strictly separate from the download
    // call below — combining --print with an actual download turned out
    // to make yt-dlp print the title and stop there, downloading nothing,
    // with no error to explain why. --skip-download here makes this call's
    // job unambiguous, and a failure here is not fatal to the transcription.
    try {
      const meta = await runCmd(YTDLP_BIN, ["--skip-download", "--no-playlist", "--print", "%(title)s", videoUrl]);
      job.title = meta.stdout.trim().split("\n").filter(Boolean).pop() || null;
    } catch (e) {
      console.warn(`Transcription ${id}: title lookup failed (continuing without one):`, e.message);
    }

    job.phase = "Downloading audio…";
    const audioBase = path.join(dir, "audio");
    const dl = await runCmd(YTDLP_BIN, ["-f", "bestaudio/best", "--no-playlist", "-o", audioBase + ".%(ext)s", videoUrl]);

    const downloaded = fs.readdirSync(dir).find((f) => f.startsWith("audio."));
    if (!downloaded) {
      const detail = (dl.stderr || dl.stdout || "").trim().slice(-800);
      throw new Error("yt-dlp did not produce an audio file" + (detail ? ` — yt-dlp said: ${detail}` : ""));
    }

    job.phase = "Converting audio…";
    const wavPath = path.join(dir, "audio16k.wav");
    await runCmd(FFMPEG_BIN, ["-y", "-i", path.join(dir, downloaded), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath]);

    job.phase = "Transcribing… (this can take a while)";
    const outBase = path.join(dir, "out");
    await runCmd(WHISPER_BIN, ["-m", WHISPER_MODEL, "-f", wavPath, "-osrt", "-of", outBase]);
    job.text = buildTimestampedTranscript(parseSrt(fs.readFileSync(outBase + ".srt", "utf8")));

    job.status = "done";
    job.phase = "Done";
  } catch (e) {
    job.status = "error";
    job.phase = "Failed";
    job.error = e.message;
    console.error(`Transcription ${id} failed:`, e.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    setTimeout(() => transcribeJobs.delete(id), TRANSCRIBE_JOB_TTL_MS);
  }
}

// ---------- YouTube audio download (best-quality MP3) ----------
// A separate feature from the transcription job above, sharing only its
// yt-dlp/ffmpeg binaries: pulls just the best available audio stream and
// hands it straight to yt-dlp's own --extract-audio postprocessor (which
// shells out to ffmpeg itself), rather than the manual yt-dlp-then-ffmpeg
// two-step the whisper pipeline needs for its specific 16kHz mono WAV.
// Unlike that pipeline, the output file has to survive the job finishing —
// it's the thing being downloaded — so cleanup here is a timer (the file
// is deleted some time after it's done, whether or not it was ever
// fetched) instead of the transcribe job's immediate rm in `finally`.
const AUDIO_DL_DIR = path.join(__dirname, ".audio-downloads-tmp");
const AUDIO_DL_JOB_TTL_MS = 2 * 60 * 60 * 1000; // give a phone on a slow connection time to actually fetch it

const audioDlJobs = new Map(); // id -> { status, phase, title, fileName, filePath, error, createdAt }
const audioDlQueue = [];
let audioDlRunning = false;

function queueAudioDownload(videoUrl) {
  const id = crypto.randomUUID();
  audioDlJobs.set(id, { status: "queued", phase: "Queued", title: null, fileName: null, filePath: null, error: null, createdAt: Date.now() });
  audioDlQueue.push({ id, videoUrl });
  processAudioDlQueue();
  return id;
}

async function processAudioDlQueue() {
  if (audioDlRunning) return;
  const next = audioDlQueue.shift();
  if (!next) return;
  audioDlRunning = true;
  try {
    await runAudioDownloadJob(next.id, next.videoUrl);
  } finally {
    audioDlRunning = false;
    processAudioDlQueue();
  }
}

async function runAudioDownloadJob(id, videoUrl) {
  const job = audioDlJobs.get(id);
  const dir = path.join(AUDIO_DL_DIR, id);
  try {
    fs.mkdirSync(dir, { recursive: true });
    job.status = "running";

    try {
      const meta = await runCmd(YTDLP_BIN, ["--skip-download", "--no-playlist", "--print", "%(title)s", videoUrl]);
      job.title = meta.stdout.trim().split("\n").filter(Boolean).pop() || null;
    } catch (e) {
      console.warn(`Audio download ${id}: title lookup failed (continuing without one):`, e.message);
    }

    job.phase = "Downloading & converting to MP3…";
    // --audio-quality 0 is yt-dlp's best-VBR setting (0 = best, 9 = worst),
    // applied to whatever the best available audio stream already is.
    await runCmd(YTDLP_BIN, [
      "-f", "bestaudio/best", "--no-playlist",
      "-x", "--audio-format", "mp3", "--audio-quality", "0",
      "-o", path.join(dir, "audio.%(ext)s"),
      videoUrl,
    ]);

    const mp3Name = fs.readdirSync(dir).find((f) => f.endsWith(".mp3"));
    if (!mp3Name) throw new Error("yt-dlp did not produce an MP3 file");

    const safeTitle = (job.title || "audio").replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-+|-+$/g, "").slice(0, 60) || "audio";
    job.fileName = safeTitle + ".mp3";
    job.filePath = path.join(dir, mp3Name);
    job.status = "done";
    job.phase = "Done";
    setTimeout(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      audioDlJobs.delete(id);
    }, AUDIO_DL_JOB_TTL_MS);
  } catch (e) {
    job.status = "error";
    job.phase = "Failed";
    job.error = e.message;
    console.error(`Audio download ${id} failed:`, e.message);
    fs.rmSync(dir, { recursive: true, force: true });
    setTimeout(() => audioDlJobs.delete(id), TRANSCRIBE_JOB_TTL_MS);
  }
}

// ---------- YouTube video download (highest quality) ----------
// Same shape as the audio download job above (its own queue, its own
// timed cleanup instead of the transcribe job's immediate one), just
// pulling video+audio instead of audio alone. "Highest quality" is
// yt-dlp's own best-video + best-audio pick, merged into one MP4 file —
// --merge-output-format only takes effect when a merge actually happens
// (two separate streams), so a source that only ever offers one combined
// stream is left in whatever container it already came in.
const VIDEO_DL_DIR = path.join(__dirname, ".video-downloads-tmp");
const VIDEO_DL_JOB_TTL_MS = 2 * 60 * 60 * 1000; // give a phone on a slow connection time to actually fetch it
const VIDEO_EXT_CONTENT_TYPES = {
  mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime",
};

const videoDlJobs = new Map(); // id -> { status, phase, title, fileName, filePath, error, createdAt }
const videoDlQueue = [];
let videoDlRunning = false;

function queueVideoDownload(videoUrl) {
  const id = crypto.randomUUID();
  videoDlJobs.set(id, { status: "queued", phase: "Queued", title: null, fileName: null, filePath: null, error: null, createdAt: Date.now() });
  videoDlQueue.push({ id, videoUrl });
  processVideoDlQueue();
  return id;
}

async function processVideoDlQueue() {
  if (videoDlRunning) return;
  const next = videoDlQueue.shift();
  if (!next) return;
  videoDlRunning = true;
  try {
    await runVideoDownloadJob(next.id, next.videoUrl);
  } finally {
    videoDlRunning = false;
    processVideoDlQueue();
  }
}

async function runVideoDownloadJob(id, videoUrl) {
  const job = videoDlJobs.get(id);
  const dir = path.join(VIDEO_DL_DIR, id);
  try {
    fs.mkdirSync(dir, { recursive: true });
    job.status = "running";

    try {
      const meta = await runCmd(YTDLP_BIN, ["--skip-download", "--no-playlist", "--print", "%(title)s", videoUrl]);
      job.title = meta.stdout.trim().split("\n").filter(Boolean).pop() || null;
    } catch (e) {
      console.warn(`Video download ${id}: title lookup failed (continuing without one):`, e.message);
    }

    job.phase = "Downloading video (highest quality)…";
    await runCmd(YTDLP_BIN, [
      "-f", "bestvideo*+bestaudio/best", "--no-playlist",
      "--merge-output-format", "mp4",
      "-o", path.join(dir, "video.%(ext)s"),
      videoUrl,
    ]);

    const videoName = fs.readdirSync(dir).find((f) => f.startsWith("video."));
    if (!videoName) throw new Error("yt-dlp did not produce a video file");

    const ext = videoName.slice(videoName.lastIndexOf(".") + 1).toLowerCase();
    const safeTitle = (job.title || "video").replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-+|-+$/g, "").slice(0, 60) || "video";
    job.fileName = safeTitle + "." + ext;
    job.filePath = path.join(dir, videoName);
    job.contentType = VIDEO_EXT_CONTENT_TYPES[ext] || "application/octet-stream";
    job.status = "done";
    job.phase = "Done";
    setTimeout(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      videoDlJobs.delete(id);
    }, VIDEO_DL_JOB_TTL_MS);
  } catch (e) {
    job.status = "error";
    job.phase = "Failed";
    job.error = e.message;
    console.error(`Video download ${id} failed:`, e.message);
    fs.rmSync(dir, { recursive: true, force: true });
    setTimeout(() => videoDlJobs.delete(id), TRANSCRIBE_JOB_TTL_MS);
  }
}

// ---------- NJ Transit rail (official GTFS/GTFSRT API) ----------
// Same static-schedule + realtime-delay-overlay shape as the LIRR board
// above, fed by NJT's own developer API instead of the MTA's public feed.
// The one real wrinkle: minting or checking a token (getToken/isValidToken)
// is capped at 10 combined calls per account per day, resetting at
// midnight — so unlike every other feed in this file, the token is never
// refreshed on a timer. It's minted once, persisted to disk so a server
// restart doesn't cost another mint, and only re-minted reactively, when a
// real data call comes back reporting the token invalid. getGTFS,
// getAlerts, getTripUpdates, and getVehiclePositions have no stated limit.
const NJT_USERNAME = process.env.NJT_USERNAME || null;
const NJT_PASSWORD = process.env.NJT_PASSWORD || null;
const NJT_API_BASE = "https://raildata.njtransit.com/api/GTFSRT";
const NJT_CACHE_DIR = path.join(__dirname, ".njt-cache");
const NJT_TOKEN_FILE = path.join(NJT_CACHE_DIR, "token.json");
const NJT_STATIC_REFRESH_MS = 20 * 60 * 60 * 1000; // schedules don't change intraday
const NJT_RT_REFRESH_MS = 30 * 1000;
// These are NJT's real GTFS stop_ids (verified against the live /api/njt-stations
// data, which is sourced straight from njtModel) — NOT the same numbering as
// the old hardcoded values here used to assume. That earlier guess ("109" etc.)
// actually pointed at unrelated stations (North Elizabeth, Summit, New Bridge
// Landing, Atco, Radburn), which went unnoticed everywhere except Philadelphia,
// whose Atlantic City Line trains are distinct enough from Radburn's that the
// mismatch was obvious.
const NJT_BOARD_STATIONS = {
  "105": "New York Penn",
  "38187": "Secaucus",
  "37953": "Newark Airport",
  "10": "Atlantic City",
  "1": "Philadelphia",
};
// JS reorders plain-object keys that look like array indices into ascending
// numeric order regardless of insertion order, which silently scrambles the
// station picker's intended display order — this list is what the dropdown
// actually iterates, kept separate from the lookup object above.
const NJT_BOARD_STATION_ORDER = ["105", "38187", "37953", "10", "1"];
const NJT_DEFAULT_STATION = "105";
const NJT_DEP_GRACE_MS = 4 * 60 * 1000; // stays listed as "Departed" this long, then drops off
const NJT_ARR_GRACE_MS = 6 * 60 * 1000; // stays listed as "Arrived" this long if this is the train's final stop, then drops off
const NJT_DELAY_THRESHOLD_MS = 60 * 1000; // how far off schedule counts as "delayed" rather than noise
const NJT_BOARD_MAX_ROWS = 20;

function njtLoadCachedToken() {
  try {
    const data = JSON.parse(fs.readFileSync(NJT_TOKEN_FILE, "utf8"));
    return (data && typeof data.token === "string" && data.token) || null;
  } catch {
    return null;
  }
}
function njtSaveToken(token) {
  fs.mkdirSync(NJT_CACHE_DIR, { recursive: true });
  fs.writeFileSync(NJT_TOKEN_FILE, JSON.stringify({ token, mintedAt: Date.now() }));
}

let njtToken = njtLoadCachedToken();
let njtTokenMintInFlight = null;

async function njtMintToken() {
  if (!NJT_USERNAME || !NJT_PASSWORD) throw new Error("NJT credentials not configured");
  if (njtTokenMintInFlight) return njtTokenMintInFlight;
  njtTokenMintInFlight = (async () => {
    const body = new FormData();
    body.append("username", NJT_USERNAME);
    body.append("password", NJT_PASSWORD);
    const res = await fetch(`${NJT_API_BASE}/getToken`, { method: "POST", body });
    const json = await res.json().catch(() => null);
    if (!json || json.Authenticated !== "True" || !json.UserToken) {
      throw new Error("NJT token mint failed" + (json && json.errorMessage ? `: ${json.errorMessage}` : ""));
    }
    njtToken = json.UserToken;
    njtSaveToken(njtToken);
    console.log("NJT: minted a fresh token (this counts against the 10/day cap)");
    return njtToken;
  })();
  try {
    return await njtTokenMintInFlight;
  } finally {
    njtTokenMintInFlight = null;
  }
}

async function njtEnsureToken() {
  return njtToken || njtMintToken();
}

// Every data endpoint (getGTFS, getAlerts, getTripUpdates,
// getVehiclePositions) returns either the real binary payload or a small
// JSON error body like {"errorMessage":"Invalid token."} — both come back
// under the same generic content type, so the only way to tell them apart
// is to notice the payload starts with "{" and actually parse it. On a
// token error this mints exactly one fresh token and retries exactly
// once — it never loops, since a failed mint still counts against the
// 10/day cap same as a successful one.
async function njtApiCall(endpoint) {
  const attempt = async () => {
    const token = await njtEnsureToken();
    const body = new FormData();
    body.append("token", token);
    const res = await fetch(`${NJT_API_BASE}/${endpoint}`, { method: "POST", body });
    if (!res.ok) throw new Error(`NJT ${endpoint} ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf[0] === 0x7b) { // '{' — likely a JSON error body, not a real payload
      try {
        const asJson = JSON.parse(buf.toString("utf8"));
        if (asJson && asJson.errorMessage) throw { njtInvalidToken: true, message: asJson.errorMessage };
      } catch (e) {
        if (e && e.njtInvalidToken) throw e;
      }
    }
    return buf;
  };
  try {
    return await attempt();
  } catch (e) {
    if (e && e.njtInvalidToken) {
      njtToken = null;
      await njtMintToken();
      return attempt();
    }
    throw e;
  }
}

// A second, separate NJT API ("RailData", not "GTFS") that backs their own
// app's physical departure boards — discovered by reading the Swagger spec
// behind raildata.njtransit.com/swagger/index.html (the PDF reference guide
// only documents the GTFS/GTFSRT side; this one isn't mentioned there at
// all). Its getStationSchedule endpoint returns exactly the TRACK number
// per train that the GTFS-RT feed never carries. Same account credentials,
// but a completely separate getToken endpoint.
//
// Found out the hard way that this API's limit is NOT the GTFS side's
// "10/day, token calls only" — every call here, including plain data calls
// like getStationSchedule, shares one combined budget of just 5/day
// ("Daily usage limit:5"). Polling all 5 board stations every 30s (the
// original plan) would exhaust an entire day's budget in the first refresh
// cycle. So this only ever runs once, at server startup — track data stays
// whatever it was at boot until the next restart, which is a real
// limitation (NJT only assigns a track a few minutes before departure), but
// it's the only way to show real track data at all without burning the
// day's entire quota for nothing.
const NJT_RAILDATA_API_BASE = "https://raildata.njtransit.com/api/TrainData";
const NJT_RAILDATA_TOKEN_FILE = path.join(NJT_CACHE_DIR, "raildata-token.json");
// stop_id -> NJT's own 2-letter station code (stops.txt's stop_code field),
// which is what getStationSchedule's "station" parameter actually expects.
const NJT_STATION_2CHAR = { "105": "NY", "38187": "SE", "37953": "NA", "10": "AC", "1": "PH" };

function njtRailDataLoadCachedToken() {
  try {
    const data = JSON.parse(fs.readFileSync(NJT_RAILDATA_TOKEN_FILE, "utf8"));
    return (data && typeof data.token === "string" && data.token) || null;
  } catch {
    return null;
  }
}
function njtRailDataSaveToken(token) {
  fs.mkdirSync(NJT_CACHE_DIR, { recursive: true });
  fs.writeFileSync(NJT_RAILDATA_TOKEN_FILE, JSON.stringify({ token, mintedAt: Date.now() }));
}

let njtRailDataToken = njtRailDataLoadCachedToken();
let njtRailDataTokenMintInFlight = null;

async function njtRailDataMintToken() {
  if (!NJT_USERNAME || !NJT_PASSWORD) throw new Error("NJT credentials not configured");
  if (njtRailDataTokenMintInFlight) return njtRailDataTokenMintInFlight;
  njtRailDataTokenMintInFlight = (async () => {
    const body = new FormData();
    body.append("username", NJT_USERNAME);
    body.append("password", NJT_PASSWORD);
    const res = await fetch(`${NJT_RAILDATA_API_BASE}/getToken`, { method: "POST", body });
    const json = await res.json().catch(() => null);
    if (!json || json.Authenticated !== "True" || !json.UserToken) {
      throw new Error("NJT RailData token mint failed" + (json && json.errorMessage ? `: ${json.errorMessage}` : ""));
    }
    njtRailDataToken = json.UserToken;
    njtRailDataSaveToken(njtRailDataToken);
    console.log("NJT: minted a fresh RailData token");
    return njtRailDataToken;
  })();
  try {
    return await njtRailDataTokenMintInFlight;
  } finally {
    njtRailDataTokenMintInFlight = null;
  }
}

async function njtRailDataEnsureToken() {
  return njtRailDataToken || njtRailDataMintToken();
}

async function njtRailDataApiCall(endpoint, extraFields) {
  const attempt = async () => {
    const token = await njtRailDataEnsureToken();
    const body = new FormData();
    body.append("token", token);
    for (const [k, v] of Object.entries(extraFields || {})) body.append(k, v);
    const res = await fetch(`${NJT_RAILDATA_API_BASE}/${endpoint}`, { method: "POST", body });
    if (!res.ok) throw new Error(`NJT RailData ${endpoint} ${res.status}`);
    const json = await res.json();
    if (json && !Array.isArray(json) && json.errorMessage) throw { njtInvalidToken: true, message: json.errorMessage };
    return json;
  };
  try {
    return await attempt();
  } catch (e) {
    if (e && e.njtInvalidToken) {
      njtRailDataToken = null;
      await njtRailDataMintToken();
      return attempt();
    }
    throw e;
  }
}

// stationId|TRAIN_ID -> track string. NJT's RailData API (the only one that
// exposes track) caps usage at 5 calls/day for the WHOLE api, shared across
// every endpoint including plain data calls - not just token minting like the
// GTFS api. That's too tight for periodic polling, so this only runs once at
// server startup; track numbers go stale over the course of the day but never
// cost more than 5 of today's calls.
let njtTrackByKey = new Map();
async function refreshNjtTrackData() {
  const next = new Map();
  for (const [stationId, code] of Object.entries(NJT_STATION_2CHAR)) {
    try {
      const items = await njtRailDataApiCall("getStationSchedule", { station: code, NJTOnly: "false" });
      for (const station of items || []) {
        for (const item of station.ITEMS || []) {
          if (item.TRACK) next.set(stationId + "|" + item.TRAIN_ID, item.TRACK);
        }
      }
    } catch (e) {
      console.error(`NJT: track fetch failed for station ${code}:`, e.message);
    }
  }
  if (next.size) njtTrackByKey = next;
}

async function ensureNjtStaticGTFS() {
  fs.mkdirSync(NJT_CACHE_DIR, { recursive: true });
  const zipPath = path.join(NJT_CACHE_DIR, "gtfs.zip");
  const stampPath = path.join(NJT_CACHE_DIR, ".fetched-at");
  let fresh = false;
  try {
    const stamp = +fs.readFileSync(stampPath, "utf8");
    fresh = Date.now() - stamp < NJT_STATIC_REFRESH_MS && fs.existsSync(path.join(NJT_CACHE_DIR, "stops.txt"));
  } catch {}
  if (fresh) return;

  console.log("NJT: fetching static GTFS schedule...");
  const buf = await njtApiCall("getGTFS");
  fs.writeFileSync(zipPath, buf);
  execFileSync("unzip", ["-o", zipPath, "-d", NJT_CACHE_DIR], { stdio: "ignore" });
  fs.writeFileSync(stampPath, String(Date.now()));
  console.log("NJT: static GTFS refreshed");
}

let njtModel = null; // { stopInfoById, routeById, tripById, stByTrip, activeByDate }

function loadNjtModel() {
  const read = (f) => fs.readFileSync(path.join(NJT_CACHE_DIR, f), "utf8");
  const stops = parseCSV(read("stops.txt"));
  const routes = parseCSV(read("routes.txt"));
  const trips = parseCSV(read("trips.txt"));
  const stopTimes = parseCSV(read("stop_times.txt"));
  const calDates = parseCSV(read("calendar_dates.txt"));

  const stopInfoById = new Map();
  for (const s of stops) {
    stopInfoById.set(s.stop_id, {
      name: s.stop_name,
      lat: Number.isFinite(+s.stop_lat) ? +s.stop_lat : null,
      lon: Number.isFinite(+s.stop_lon) ? +s.stop_lon : null,
    });
  }

  const routeById = new Map();
  for (const r of routes) routeById.set(r.route_id, { name: r.route_long_name, shortName: r.route_short_name, color: r.route_color, textColor: r.route_text_color });

  const tripById = new Map();
  for (const t of trips) tripById.set(t.trip_id, t);

  const stByTrip = new Map();
  for (const st of stopTimes) {
    if (!stByTrip.has(st.trip_id)) stByTrip.set(st.trip_id, []);
    stByTrip.get(st.trip_id).push(st);
  }
  // Unlike Amtrak's nationwide model (filtered down to trips touching a
  // handful of board stations, since the full nationwide stop_times.txt is
  // huge), NJT's own rail-only GTFS is tiny — ~17k stop_times rows across
  // the whole state — so every trip is kept. That's what makes the
  // systemwide live map possible: it needs every branch's trips, not just
  // the 5 the per-station board happens to be pointed at.
  for (const sts of stByTrip.values()) sts.sort((a, b) => +a.stop_sequence - +b.stop_sequence);

  const activeByDate = new Map(); // "YYYYMMDD" -> Set(service_id)
  for (const cd of calDates) {
    if (cd.exception_type !== "1") continue;
    if (!activeByDate.has(cd.date)) activeByDate.set(cd.date, new Set());
    activeByDate.get(cd.date).add(cd.service_id);
  }

  njtModel = { stopInfoById, routeById, tripById, stByTrip, activeByDate };
  console.log(`NJT: loaded ${stByTrip.size} trips statewide, ${routes.length} routes`);
}

// Standard GTFS-realtime TripUpdate parsing (field numbers are the public
// gtfs-realtime.proto schema, not an NJT-specific extension) — one entry per
// trip, with a per-stop arrival/departure delay (seconds) where NJT
// publishes one, and a CANCELED flag off TripDescriptor.schedule_relationship
// (enum value 3).
function njtDecodeTripUpdates(buf) {
  const top = pbParseFields(buf, 0, buf.length);
  const byTrip = new Map(); // tripId -> { canceled, stopDelays: Map(stopId -> {arrDelaySec, depDelaySec}) }
  for (const ent of top[2] || []) {
    const entFields = pbParseFields(ent.raw, 0, ent.raw.length);
    const tuEntry = entFields[3] && entFields[3][0];
    if (!tuEntry) continue;
    const tu = pbParseFields(tuEntry.raw, 0, tuEntry.raw.length);
    const tripDescEntry = tu[1] && tu[1][0];
    if (!tripDescEntry) continue;
    const td = pbParseFields(tripDescEntry.raw, 0, tripDescEntry.raw.length);
    const tripId = pbString(td[1] && td[1][0]);
    if (!tripId) continue;
    const schedRel = td[4] ? pbInt(td[4][0]) : 0;

    const stopDelays = new Map();
    for (const stuEntry of tu[2] || []) {
      const stu = pbParseFields(stuEntry.raw, 0, stuEntry.raw.length);
      const stopId = pbString(stu[4] && stu[4][0]);
      if (!stopId) continue;
      let arrDelaySec = null, depDelaySec = null;
      if (stu[2]) {
        const arr = pbParseFields(stu[2][0].raw, 0, stu[2][0].raw.length);
        if (arr[1]) arrDelaySec = pbInt(arr[1][0]);
      }
      if (stu[3]) {
        const dep = pbParseFields(stu[3][0].raw, 0, stu[3][0].raw.length);
        if (dep[1]) depDelaySec = pbInt(dep[1][0]);
      }
      stopDelays.set(stopId, { arrDelaySec, depDelaySec });
    }
    byTrip.set(tripId, { canceled: schedRel === 3, stopDelays });
  }
  return byTrip;
}

// getVehiclePositions is a SEPARATE feed/call from getTripUpdates (unlike
// LIRR, where both entity types ride in one combined feed) — same
// VehiclePosition schema though: trip descriptor at field 1, Position
// (lat=1, lon=2, both float/wiretype5) at field 2.
function njtDecodeVehiclePositions(buf) {
  const top = pbParseFields(buf, 0, buf.length);
  const byTrip = new Map(); // tripId -> { lat, lon }
  for (const ent of top[2] || []) {
    const entFields = pbParseFields(ent.raw, 0, ent.raw.length);
    const vEntry = entFields[4] && entFields[4][0];
    if (!vEntry) continue;
    const v = pbParseFields(vEntry.raw, 0, vEntry.raw.length);
    const tripDescEntry = v[1] && v[1][0];
    if (!tripDescEntry) continue;
    const td = pbParseFields(tripDescEntry.raw, 0, tripDescEntry.raw.length);
    const tripId = pbString(td[1] && td[1][0]);
    if (!tripId) continue;
    const posEntry = v[2] && v[2][0];
    if (!posEntry) continue;
    const p = pbParseFields(posEntry.raw, 0, posEntry.raw.length);
    const lat = pbFloat(p[1] && p[1][0]);
    const lon = pbFloat(p[2] && p[2][0]);
    if (lat == null || lon == null) continue;
    byTrip.set(tripId, { lat, lon });
  }
  return byTrip;
}

// Falls back to a schedule+delay interpolated position when NJT's own
// VehiclePositions feed has no GPS fix for this trip at all — not every
// vehicle reports, so a trip can have real-time arrival/departure
// estimates (and so a perfectly good "between X and Y" position pill)
// while still having nothing to put a dot on the map at. Same
// progress-along-the-segment approach njtActiveTrains already uses for
// the systemwide live map, applied here so a board's detail sheet isn't
// left showing the route with no train on it just because this one
// trip's AVL unit didn't check in.
function njtInterpolatePosition(stations, nowMs) {
  for (let i = 0; i < stations.length - 1; i++) {
    const fromStop = stations[i], toStop = stations[i + 1];
    const fromDep = fromStop.depMs != null ? fromStop.depMs : fromStop.schedDepMs;
    const toArr = toStop.arrMs != null ? toStop.arrMs : toStop.schedArrMs;
    if (fromDep == null || toArr == null) continue;
    if (nowMs < fromDep || nowMs > toArr) continue;
    if (fromStop.lat == null || toStop.lat == null) continue;
    const progress = Math.max(0, Math.min(1, (nowMs - fromDep) / Math.max(toArr - fromDep, 1)));
    return {
      lat: fromStop.lat + (toStop.lat - fromStop.lat) * progress,
      lon: fromStop.lon + (toStop.lon - fromStop.lon) * progress,
      estimated: true,
    };
  }
  return null;
}

let njtRealtimeByTrip = new Map();
let njtVehicleByTrip = new Map();
async function refreshNjtRealtime() {
  try {
    njtRealtimeByTrip = njtDecodeTripUpdates(await njtApiCall("getTripUpdates"));
  } catch (e) {
    console.error("NJT realtime fetch failed (keeping last good data):", e.message);
  }
  try {
    njtVehicleByTrip = njtDecodeVehiclePositions(await njtApiCall("getVehiclePositions"));
  } catch (e) {
    console.error("NJT vehicle position fetch failed (keeping last good data):", e.message);
  }
}

// Every currently-running NJT trip statewide, positioned by schedule +
// delay interpolation between its current stop pair — same approach as
// LIRR's lirrActiveTrains, for the same reason: the systemwide live map
// needs continuous motion for every train, not just the ones NJT's
// realtime feed happens to have a current GPS fix for. When a real fix
// IS available (njtVehicleByTrip), it's used instead of the interpolated
// point — real position wins over an estimate whenever we actually have it.
function njtActiveTrains(nowMs) {
  if (!njtModel) return [];
  const dateContexts = [
    nyDateParts(new Date(nowMs - 86400000)),
    nyDateParts(new Date(nowMs)),
    nyDateParts(new Date(nowMs + 86400000)),
  ];
  const trains = [];
  for (const [tripId, sts] of njtModel.stByTrip) {
    if (!sts.length) continue;
    const trip = njtModel.tripById.get(tripId);
    if (!trip) continue;
    const route = njtModel.routeById.get(trip.route_id);
    const rt = njtRealtimeByTrip.get(tripId);
    if (rt && rt.canceled) continue;
    const vehicle = njtVehicleByTrip.get(tripId);

    for (const parts of dateContexts) {
      const activeSet = njtModel.activeByDate.get(ymdKey(parts));
      if (!activeSet || !activeSet.has(trip.service_id)) continue;

      const stations = sts.map((s) => {
        const info = njtModel.stopInfoById.get(s.stop_id);
        const schedArrMs = gtfsTimeToMs(parts, s.arrival_time);
        const schedDepMs = gtfsTimeToMs(parts, s.departure_time);
        const delays = rt && rt.stopDelays.get(s.stop_id);
        return {
          stopId: s.stop_id, name: (info && info.name) || s.stop_id,
          lat: info ? info.lat : null, lon: info ? info.lon : null,
          schedArrMs, schedDepMs,
          arrMs: delays && delays.arrDelaySec != null && schedArrMs != null ? schedArrMs + delays.arrDelaySec * 1000 : schedArrMs,
          depMs: delays && delays.depDelaySec != null && schedDepMs != null ? schedDepMs + delays.depDelaySec * 1000 : schedDepMs,
        };
      });
      const first = stations[0], last = stations[stations.length - 1];
      if (first.depMs == null || last.arrMs == null) continue;
      if (nowMs < first.depMs || nowMs > last.arrMs) continue;

      let fromIdx = -1;
      for (let i = 0; i < stations.length - 1; i++) {
        const fromDep = stations[i].depMs, toArr = stations[i + 1].arrMs;
        if (fromDep == null || toArr == null) continue;
        if (nowMs >= fromDep && nowMs <= toArr) { fromIdx = i; break; }
      }
      if (fromIdx === -1) continue;

      const fromStop = stations[fromIdx], toStop = stations[fromIdx + 1];
      if (fromStop.lat == null || toStop.lat == null) continue;

      let lat, lon;
      if (vehicle) {
        lat = vehicle.lat; lon = vehicle.lon;
      } else {
        const progress = Math.max(0, Math.min(1, (nowMs - fromStop.depMs) / Math.max(toStop.arrMs - fromStop.depMs, 1)));
        lat = fromStop.lat + (toStop.lat - fromStop.lat) * progress;
        lon = fromStop.lon + (toStop.lon - fromStop.lon) * progress;
      }
      const heading = calculateBearing([fromStop.lat, fromStop.lon], [toStop.lat, toStop.lon]);

      trains.push({
        tripId, trainNum: trip.trip_short_name || tripId,
        routeName: route ? route.name : "",
        color: (route && route.color) || "0039a6",
        textColor: (route && route.textColor) || "ffffff",
        lat, lon, heading, live: !!vehicle,
        stations,
      });
      break; // matched a date context — the other two are yesterday/tomorrow's copy of this same trip
    }
  }
  return trains;
}

// NJT's GTFS stop names carry generic suffixes ("TRANSIT CENTER", "UPPER
// LEVEL", "LOWER LEVEL") that are real information in a stop-by-stop route
// list but just get truncated off in the board's single-line destination
// column ("TRENTON TRANSIT ..." instead of "TRENTON") — stripped only where
// that column actually renders the name, not in the fuller stop list.
// One-off renames for names that don't read as the place a rider expects at
// all (Philadelphia's Atlantic City Line terminus) go in the client-side
// STOP_ABBR/NJT_STOP_ABBR maps instead, alongside their other overrides.
function njtDisplayStationName(name) {
  return (name || "").replace(/ (TRANSIT CENTER|UPPER LEVEL|LOWER LEVEL)$/i, "");
}

// The static schedule checks yesterday/today/tomorrow's service calendar for
// each trip (a weekday trip's service_id is typically active on all three),
// so a merge step below keeps whichever candidate is closest to right now —
// same reasoning, and same fix, as Amtrak's multi-day dedup.
function njtScheduleEntries(now, stationId) {
  if (!njtModel) return [];
  const dateContexts = [
    nyDateParts(new Date(now.getTime() - 86400000)),
    nyDateParts(now),
    nyDateParts(new Date(now.getTime() + 86400000)),
  ];

  const entries = [];
  for (const [tripId, sts] of njtModel.stByTrip) {
    const trip = njtModel.tripById.get(tripId);
    if (!trip) continue;
    const route = njtModel.routeById.get(trip.route_id);
    const rt = njtRealtimeByTrip.get(tripId);
    if (rt && rt.canceled) continue;

    for (const parts of dateContexts) {
      const activeSet = njtModel.activeByDate.get(ymdKey(parts));
      if (!activeSet || !activeSet.has(trip.service_id)) continue;

      const stations = sts.map((s) => {
        const info = njtModel.stopInfoById.get(s.stop_id);
        const schedArrMs = gtfsTimeToMs(parts, s.arrival_time);
        const schedDepMs = gtfsTimeToMs(parts, s.departure_time);
        const delays = rt && rt.stopDelays.get(s.stop_id);
        return {
          code: s.stop_id, name: (info && info.name) || s.stop_id,
          lat: info ? info.lat : null, lon: info ? info.lon : null,
          schedArrMs, schedDepMs,
          arrMs: delays && delays.arrDelaySec != null && schedArrMs != null ? schedArrMs + delays.arrDelaySec * 1000 : null,
          depMs: delays && delays.depDelaySec != null && schedDepMs != null ? schedDepMs + delays.depDelaySec * 1000 : null,
        };
      });
      const idx = stations.findIndex((s) => s.code === stationId);
      if (idx === -1) continue;
      const at = stations[idx];
      const common = {
        tripId, trainNum: trip.trip_short_name || tripId,
        routeName: route ? route.name : "", routeShortName: route ? route.shortName : null,
        color: (route && route.color) || "0039a6",
        textColor: (route && route.textColor) || "ffffff", stations, live: !!rt,
        vehicle: njtVehicleByTrip.get(tripId) || njtInterpolatePosition(stations, now.getTime()),
      };
      if (idx > 0) {
        const from = stations[0];
        entries.push({ ...common, event: "arr", other: njtDisplayStationName(from.name), schedMs: at.schedArrMs, atMs: at.arrMs != null ? at.arrMs : at.schedArrMs });
      }
      if (idx < stations.length - 1) {
        const to = stations[stations.length - 1];
        entries.push({ ...common, event: "dep", other: njtDisplayStationName(to.name), schedMs: at.schedDepMs, atMs: at.depMs != null ? at.depMs : at.schedDepMs });
      }
    }
  }
  return entries;
}

function njtMergedEntries(now, stationId) {
  const nowMs = now.getTime();
  const merged = new Map();
  for (const e of njtScheduleEntries(now, stationId)) {
    const key = e.tripId + "|" + e.event;
    const existing = merged.get(key);
    const better = !existing || existing.schedMs == null ||
      (e.schedMs != null && Math.abs(e.schedMs - nowMs) < Math.abs(existing.schedMs - nowMs));
    if (better) merged.set(key, e);
  }
  return [...merged.values()];
}

function njtBoardRow(entry, nowMs, stationId, companionDep) {
  if (entry.schedMs == null || entry.atMs == null) return null;
  const passed = nowMs >= entry.atMs;
  if (entry.event === "dep") {
    if (passed && nowMs - entry.atMs > NJT_DEP_GRACE_MS) return null;
  } else if (companionDep && companionDep.atMs != null) {
    // Not this train's final stop — it's scheduled to leave again from the
    // same station, so it keeps reading "Arrived" for as long as that
    // takes, not a fixed window, and drops only once it's actually left.
    if (passed && nowMs >= companionDep.atMs) return null;
  } else if (passed && nowMs - entry.atMs > NJT_ARR_GRACE_MS) {
    return null;
  }
  let state;
  if (passed) state = entry.event === "dep" ? "departed" : "arrived";
  else if (!entry.live) state = "scheduled";
  else state = entry.atMs - entry.schedMs > NJT_DELAY_THRESHOLD_MS ? "delayed" : "on-time";
  return {
    trainNum: entry.trainNum, routeName: entry.routeName, routeShortName: entry.routeShortName,
    color: entry.color, textColor: entry.textColor,
    other: entry.other, schedMs: entry.schedMs, atMs: entry.atMs, state, stations: entry.stations,
    track: njtTrackByKey.get(stationId + "|" + entry.trainNum) || null,
    vehicle: entry.vehicle,
  };
}

let njtWarmedUp = false;
function njtBoard(stationId) {
  const now = new Date();
  const nowMs = now.getTime();
  const entries = njtMergedEntries(now, stationId);
  // One tripId can have both an "arr" and a "dep" entry for this same
  // reference station (it arrives, then continues on) — the arrival row
  // needs to know whether its companion departure exists, and if so
  // whether it's happened yet, to decide how long to keep saying "Arrived".
  const depByTrip = new Map();
  for (const e of entries) if (e.event === "dep") depByTrip.set(e.tripId, e);
  const departures = [], arrivals = [];
  for (const entry of entries) {
    const row = njtBoardRow(entry, nowMs, stationId, entry.event === "arr" ? depByTrip.get(entry.tripId) : null);
    if (!row) continue;
    (entry.event === "dep" ? departures : arrivals).push(row);
  }
  departures.sort((a, b) => a.schedMs - b.schedMs);
  arrivals.sort((a, b) => a.schedMs - b.schedMs);
  return {
    station: stationId,
    departures: departures.slice(0, NJT_BOARD_MAX_ROWS),
    arrivals: arrivals.slice(0, NJT_BOARD_MAX_ROWS),
    updatedAt: nowMs,
    warming: !njtWarmedUp,
  };
}

async function startNjtBoard() {
  if (!NJT_USERNAME || !NJT_PASSWORD) {
    console.log("NJT: no credentials configured (NJT_USERNAME / NJT_PASSWORD) — board stays disabled");
    return;
  }
  try {
    await ensureNjtStaticGTFS();
    loadNjtModel();
  } catch (e) {
    console.error("NJT: static GTFS load failed:", e.message);
  }
  await refreshNjtRealtime();
  await refreshNjtTrackData().catch((e) => console.error("NJT: initial track fetch failed:", e.message));
  njtWarmedUp = true;
  setInterval(() => refreshNjtRealtime(), NJT_RT_REFRESH_MS);
  setInterval(() => {
    ensureNjtStaticGTFS().then(loadNjtModel).catch((e) => console.error("NJT: static refresh failed:", e.message));
  }, NJT_STATIC_REFRESH_MS);
}

// ---------- HTTP + WebSocket server ----------

const clients = new Set();
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of clients) if (c.readyState === WebSocket.OPEN) c.send(data);
}
setInterval(() => {
  const forecast = computeForecast();
  maybeLogPrediction(forecast);
  broadcast({ type: "trend", ...forecast });
}, 10000);

// ---------- settings ----------
// A small set of runtime-editable flags, persisted to disk next to
// server.js so they survive a restart (this runs under launchd, which can
// restart the process at any time without anyone asking it to). Both
// settings below are read fresh at request time rather than baked into a
// page template at startup (the way AMTRAK_DEFAULT_STATION etc. are, see
// the trainsPage/amtrakBoardPage template literals) — a change here takes
// effect on the very next request, no restart needed.
const SETTINGS_PATH = path.join(__dirname, "settings.json");
let SETTINGS = {
  // Amtrak's own feed has been misbehaving — this stands in a representative
  // mix of fake departures/arrivals on the Amtrak board until someone
  // switches it back off from /settings.
  fakeAmtrakBoard: true,
  activityLoggingEnabled: true,
};
try {
  const loadedSettings = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  SETTINGS = { ...SETTINGS, ...loadedSettings };
} catch (e) {
  // No settings.json yet (first run) or it's unreadable — defaults above stand.
}
function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(SETTINGS, null, 2));
  } catch (e) {
    console.error("Could not write settings.json:", e.message);
  }
}

// ---------- activity log ----------
// A verbose, human-readable record of every real interaction with this
// server — which module was touched, what was requested, and when —
// written to its own file next to server.js (so it survives independent
// of however stdout happens to be captured) and echoed to the console.
// Wrapping res.end once here catches every route's response in one
// place, rather than threading a log call through each of the 50-odd
// route branches below.
const ACTIVITY_LOG_PATH = path.join(__dirname, "activity.log");
let activityLogStream = null;
try {
  activityLogStream = fs.createWriteStream(ACTIVITY_LOG_PATH, { flags: "a" });
} catch (e) {
  console.error("Could not open activity log file (logging to console only):", e.message);
}

// Static files and polling noise that aren't a real "interaction" with
// any module — board logos, decoy thumbnails, the favicon — served
// constantly but not something a human actually did.
const ACTIVITY_LOG_SKIP = new Set([
  "/favicon.ico",
  "/amtraklogosquare.png", "/njtlogosquare.png", "/lirrlogosquare.png",
  "/amtraklogowide.png", "/njtlogowide.png", "/lirrlogowide.png",
  "/amtrakherotrain.png", "/amtrakherotrain2.png", "/amtrakskyline.jpg", "/amtrakskylinedusk.jpg", "/amtrakskylinenight.jpg",
  "/lirrherotrain.png", "/njtherotrain.png",
  "/lilports-lga.jpg", "/lilports-jfk.jpg", "/lilports-gso.jpg",
  // The settings page polls both of these every few seconds while it's
  // open — real traffic, but not a "module interaction" worth a line in
  // the very log it's there to display.
  "/api/settings", "/api/activity-log",
]);

// Sibling to this file's own bitcoin/ folder, at the repo root — the
// Amtrak detail-sheet header photo pool (IMG_xxxx.jpg, dropped in by hand).
const AMTRAK_PHOTOS_DIR = path.join(__dirname, "..", "Amtrak");
// Same idea, one folder each for NJ Transit and LIRR's own detail-sheet
// header photos (njt1.jpg…njt7.jpg, lirr1.jpg…lirr7.jpg).
const NJT_PHOTOS_DIR = path.join(__dirname, "..", "njt");
const LIRR_PHOTOS_DIR = path.join(__dirname, "..", "lirr");

// Ordered path -> module rules, most specific first (so e.g. a Kalshi
// route is claimed before the generic BTC-ticker catch-all at the
// bottom). A pathname is classified by the first rule it matches.
const ACTIVITY_MODULE_RULES = [
  { module: "Kalshi Trade", test: (p) => p === "/api/buy" || p === "/api/sell" || p === "/api/open-position" || p === "/api/portfolio" || p === "/api/trades" || p.startsWith("/api/kalshi") },
  { module: "Travel", test: (p) => p === "/travel" || p.startsWith("/api/flight") || p.startsWith("/api/hotel") },
  { module: "Train Board — Amtrak", test: (p) => p === "/amtrak-board" || p === "/amtrak-nec-map" || p === "/api/penn-board" || p.startsWith("/api/amtrak") },
  { module: "Train Board — NJT", test: (p) => p === "/njt-board" || p === "/njt-map" || p.startsWith("/api/njt") },
  { module: "Train Board — LIRR", test: (p) => p === "/lirr-board" || p === "/lirr-map" || p.startsWith("/api/lirr") },
  { module: "Train Board — Combined", test: (p) => p === "/trains" },
  { module: "Transcribe / Download", test: (p) => p === "/transcribe" || p.startsWith("/api/transcribe") || p.startsWith("/api/download-audio") || p.startsWith("/api/download-video") },
  { module: "Rundown Builder", test: (p) => p === "/rundown" },
  { module: "Stealth / Decoy", test: (p) => p === "/api/decoy" || /^\/pic[a-z]\.png$/i.test(p) },
  { module: "Settings", test: (p) => p === "/settings" || p.startsWith("/api/settings") || p.startsWith("/api/activity-log") },
  { module: "BTC Ticker", test: (p) => p === "/" || p === "/calibration" || p === "/api/latest" || p === "/api/history" || p === "/api/trend" || p === "/api/calibration" || p === "/api/brti" || p === "/stream" },
];

function classifyActivityModule(pathname) {
  for (const rule of ACTIVITY_MODULE_RULES) {
    if (rule.test(pathname)) return rule.module;
  }
  // The server's own catch-all (no route matched) falls through to the
  // ticker page, so an unrecognized path lands in the same module it'll
  // actually be served from.
  return "BTC Ticker";
}

function activityClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

function logActivity(module, method, pathname, search, status, ip) {
  // The settings page's own "logging enabled" toggle — paused means
  // neither the console nor the file gets a new line at all, not just a
  // filtered view of one that kept growing underneath.
  if (!SETTINGS.activityLoggingEnabled) return;
  const ts = new Date().toLocaleString("en-US", {
    timeZone: NY_TZ, year: "numeric", month: "short", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true,
  });
  const line = `[${ts} ET] ${module.padEnd(24)} ${method} ${pathname}${search || ""} -> ${status}  (${ip})`;
  console.log(line);
  if (activityLogStream) activityLogStream.write(line + "\n");
}

// Tail of the log file for the /settings page's viewer — read fresh off
// disk each call rather than kept in memory, so it's correct even right
// after a restart (when activityLogStream is a brand new, empty-seeming
// append stream but the file itself still has every prior line).
function readActivityLogTail(maxLines) {
  try {
    const text = fs.readFileSync(ACTIVITY_LOG_PATH, "utf8");
    const lines = text.split("\n").filter(Boolean);
    return lines.slice(-maxLines);
  } catch (e) {
    return [];
  }
}
function clearActivityLog() {
  if (activityLogStream) { activityLogStream.end(); }
  fs.writeFileSync(ACTIVITY_LOG_PATH, "");
  activityLogStream = fs.createWriteStream(ACTIVITY_LOG_PATH, { flags: "a" });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!ACTIVITY_LOG_SKIP.has(url.pathname) && !/^\/(amtrak|njt|lirr)-photos\//.test(url.pathname)) {
    const module = classifyActivityModule(url.pathname);
    const ip = activityClientIp(req);
    const origEnd = res.end.bind(res);
    res.end = (...args) => {
      logActivity(module, req.method, url.pathname, url.search, res.statusCode, ip);
      return origEnd(...args);
    };
  }
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (url.pathname === "/favicon.ico") { res.writeHead(204); res.end(); return; }

  // Places a real order against a real account. Requires the server-side
  // PIN on every call; no PIN configured means the route does not exist.
  if ((url.pathname === "/api/sell" || url.pathname === "/api/buy") && req.method === "POST") {
    const action = url.pathname === "/api/buy" ? "buy" : "sell";
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) { req.destroy(); }
    });
    req.on("end", async () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (!portfolioState.sellEnabled) return send(403, { error: "trading is not enabled on this server" });
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad request" }); }

      // constant-time compare so a wrong PIN can't be found by timing
      const given = Buffer.from(String(payload.pin || ""));
      const want = Buffer.from(SELL_PIN);
      const pinOk = given.length === want.length && crypto.timingSafeEqual(given, want);
      if (!pinOk) {
        console.warn(`Rejected /api/${action}: bad PIN`);
        return send(401, { error: "incorrect PIN" });
      }
      if (!payload.ticker) return send(400, { error: "ticker required" });

      try {
        send(200, await tradePosition(String(payload.ticker), action));
      } catch (e) {
        console.error(`${action.toUpperCase()} failed:`, e.message);
        send(502, { error: e.message });
      }
    });
    return;
  }

  // Opens a new position on any strike from the ladder, at a user-chosen
  // size — see openPosition() for why this has a different safety model
  // (a hard MAX_OPEN_COUNT ceiling) than the fixed-lot +10 button above.
  if (url.pathname === "/api/open-position" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) { req.destroy(); }
    });
    req.on("end", async () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (!portfolioState.sellEnabled) return send(403, { error: "trading is not enabled on this server" });
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad request" }); }

      const given = Buffer.from(String(payload.pin || ""));
      const want = Buffer.from(SELL_PIN);
      const pinOk = given.length === want.length && crypto.timingSafeEqual(given, want);
      if (!pinOk) {
        console.warn("Rejected /api/open-position: bad PIN");
        return send(401, { error: "incorrect PIN" });
      }
      if (!payload.ticker) return send(400, { error: "ticker required" });
      if (payload.side !== "yes" && payload.side !== "no") return send(400, { error: "side must be yes or no" });
      const count = Math.trunc(Number(payload.count));
      if (!Number.isFinite(count) || count <= 0) return send(400, { error: "count must be a positive whole number" });

      try {
        send(200, await openPosition(String(payload.ticker), payload.side, count));
      } catch (e) {
        console.error("OPEN failed:", e.message);
        send(502, { error: e.message });
      }
    });
    return;
  }

  // Decoy thumbnails, dropped in beside this file as pica.png … picz.png.
  // Read fresh each time rather than listed at boot, so adding one is a matter
  // of copying the file in — no restart.
  if (url.pathname === "/api/decoy") {
    let pics = [];
    try {
      pics = fs.readdirSync(__dirname).filter((f) => /^pic[a-z]\.png$/i.test(f)).sort();
    } catch (e) { pics = []; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ pics }));
    return;
  }
  // Whitelisted by shape and reduced to a basename, so nothing outside this
  // directory is reachable through it.
  if (/^\/pic[a-z]\.png$/i.test(url.pathname)) {
    fs.readFile(path.join(__dirname, path.basename(url.pathname)), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" });
      res.end(buf);
    });
    return;
  }

  // Amtrak detail-sheet header photos, dropped in as IMG_xxxx.jpg (or .png)
  // in an Amtrak/ folder beside this repo's bitcoin/ folder. Read fresh each
  // time rather than listed at boot, so adding/removing one is just a file
  // copy — no restart.
  if (url.pathname === "/api/amtrak-photos") {
    let photos = [];
    try {
      photos = fs.readdirSync(AMTRAK_PHOTOS_DIR).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
    } catch (e) { photos = []; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ photos }));
    return;
  }
  // Whitelisted by shape and reduced to a basename, so nothing outside
  // AMTRAK_PHOTOS_DIR is reachable through it.
  if (/^\/amtrak-photos\/[^\/]+\.(jpe?g|png)$/i.test(url.pathname)) {
    const base = path.basename(decodeURIComponent(url.pathname));
    fs.readFile(path.join(AMTRAK_PHOTOS_DIR, base), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        "Content-Type": path.extname(base).toLowerCase() === ".png" ? "image/png" : "image/jpeg",
        "Cache-Control": "public, max-age=3600",
      });
      res.end(buf);
    });
    return;
  }

  // NJ Transit and LIRR's own detail-sheet header photos — same pattern as
  // Amtrak's, just a different source folder each.
  if (url.pathname === "/api/njt-photos" || url.pathname === "/api/lirr-photos") {
    const dir = url.pathname === "/api/njt-photos" ? NJT_PHOTOS_DIR : LIRR_PHOTOS_DIR;
    let photos = [];
    try {
      photos = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort();
    } catch (e) { photos = []; }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ photos }));
    return;
  }
  if (/^\/(njt|lirr)-photos\/[^\/]+\.(jpe?g|png)$/i.test(url.pathname)) {
    const dir = url.pathname.startsWith("/njt-photos/") ? NJT_PHOTOS_DIR : LIRR_PHOTOS_DIR;
    const base = path.basename(decodeURIComponent(url.pathname));
    fs.readFile(path.join(dir, base), (err, buf) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        "Content-Type": path.extname(base).toLowerCase() === ".png" ? "image/png" : "image/jpeg",
        "Cache-Control": "public, max-age=3600",
      });
      res.end(buf);
    });
    return;
  }
  if (url.pathname === "/api/latest") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(snapshot()));
    return;
  }
  if (url.pathname === "/api/history") {
    const range = url.searchParams.get("range") || "1h";
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getHistory(range)));
    return;
  }
  if (url.pathname === "/api/trend") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(computeForecast()));
    return;
  }
  if (url.pathname === "/api/calibration") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(computeCalibrationStats()));
    return;
  }
  if (url.pathname === "/calibration") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(calibrationPage);
    return;
  }
  if (url.pathname === "/api/brti") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(brtiState));
    return;
  }
  if (url.pathname === "/api/kalshi") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...kalshiState, quote: quoteSnapshot() }));
    return;
  }
  // The full strike ladder for the live hourly event, for the "buy a new
  // position" strike picker. This rides the slow 20s structure refresh
  // (kalshiLadder), not the 400ms quote loop — fine for browsing, since
  // openPosition() always re-fetches that one market fresh at order time
  // regardless of what price the picker last showed.
  if (url.pathname === "/api/kalshi-ladder") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      eventTicker: kalshiEvent ? kalshiEvent.ticker : null,
      closeTime: kalshiEvent ? kalshiEvent.close : null,
      refPrice: benchmarkPrice(),
      maxOpenCount: MAX_OPEN_COUNT,
      ladder: kalshiLadder,
    }));
    return;
  }
  if (url.pathname === "/api/flights") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const apiKey = serpKeyFrom(req);
    // no key anywhere: tell the page so it can offer to store one per device
    if (!apiKey) return send(200, { enabled: false, needsKey: true });
    // uppercase and de-space so "lga, jfk" and "LGA,JFK" are the same search
    const clean = (v) => String(v || "").toUpperCase().replace(/\s+/g, "").replace(/,+/g, ",").replace(/^,|,$/g, "");
    const from = clean(url.searchParams.get("from"));
    const to = clean(url.searchParams.get("to"));
    const date = String(url.searchParams.get("date") || "");
    if (!from || !to) return send(400, { enabled: true, error: "need both a departure and an arrival" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(400, { enabled: true, error: "need a date as YYYY-MM-DD" });
    // ?debug=1 hands back SerpApi's untouched response alongside the normal
    // result, for tracking down something that looks wrong upstream —
    // never sent otherwise, so a normal search stays a normal-sized payload.
    const debug = url.searchParams.get("debug") === "1";
    searchFlights(from, to, date, apiKey)
      .then((r) => { if (!debug) delete r.raw; send(200, { enabled: true, from, to, date, ...r }); })
      .catch((e) => send(200, { enabled: true, from, to, date, itineraries: [], error: e.message }));
    return;
  }
  if (url.pathname === "/api/flight-price-graph") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const apiKey = serpKeyFrom(req);
    if (!apiKey) return send(200, { enabled: false, points: [] });
    const clean = (v) => String(v || "").toUpperCase().replace(/\s+/g, "").replace(/,+/g, ",").replace(/^,|,$/g, "");
    const from = clean(url.searchParams.get("from"));
    const to = clean(url.searchParams.get("to"));
    const date = String(url.searchParams.get("date") || "");
    const days = url.searchParams.get("days") === "7" ? 7 : 3;
    if (!from || !to) return send(400, { enabled: true, points: [], error: "need both a departure and an arrival" });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(400, { enabled: true, points: [], error: "need a date as YYYY-MM-DD" });
    flightPriceGraph(from, to, date, days, apiKey)
      .then((points) => send(200, { enabled: true, points, days }))
      .catch((e) => send(200, { enabled: true, points: [], days, error: e.message }));
    return;
  }
  if (url.pathname === "/api/hotels") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    // the very same key the flight search uses, from env or from the device
    const apiKey = serpKeyFrom(req);
    if (!apiKey) return send(200, { enabled: false, needsKey: true });
    const q = String(url.searchParams.get("q") || "").trim().replace(/\s+/g, " ");
    const checkIn = String(url.searchParams.get("checkIn") || "");
    const checkOut = String(url.searchParams.get("checkOut") || "");
    const adults = Math.min(Math.max(parseInt(url.searchParams.get("adults"), 10) || 2, 1), 8);
    const brandsOnly = url.searchParams.get("brandsOnly") === "1";
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!q) return send(400, { enabled: true, error: "need somewhere to stay" });
    if (!ymd.test(checkIn) || !ymd.test(checkOut)) {
      return send(400, { enabled: true, error: "need both dates as YYYY-MM-DD" });
    }
    if (nightsBetween(checkIn, checkOut) < 1) {
      return send(400, { enabled: true, error: "check-out must be after check-in" });
    }
    searchHotels(q, checkIn, checkOut, adults, apiKey, brandsOnly)
      .then((r) => send(200, { enabled: true, q, checkIn, checkOut, adults, brandsOnly, ...r }))
      .catch((e) => send(200, { enabled: true, q, checkIn, checkOut, adults, brandsOnly, properties: [], error: e.message }));
    return;
  }
  if (url.pathname === "/api/hotel") {
    const send = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const apiKey = serpKeyFrom(req);
    if (!apiKey) return send(200, { enabled: false, needsKey: true });
    const token = String(url.searchParams.get("token") || "").trim();
    const checkIn = String(url.searchParams.get("checkIn") || "");
    const checkOut = String(url.searchParams.get("checkOut") || "");
    const adults = Math.min(Math.max(parseInt(url.searchParams.get("adults"), 10) || 2, 1), 8);
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!token) return send(400, { enabled: true, error: "need a property token" });
    if (!ymd.test(checkIn) || !ymd.test(checkOut)) {
      return send(400, { enabled: true, error: "need both dates as YYYY-MM-DD" });
    }
    if (nightsBetween(checkIn, checkOut) < 1) {
      return send(400, { enabled: true, error: "check-out must be after check-in" });
    }
    serpHotelDetails(token, checkIn, checkOut, adults, apiKey)
      .then((details) => send(200, { enabled: true, details }))
      .catch((e) => send(200, { enabled: true, details: null, error: e.message }));
    return;
  }
  if (url.pathname === "/api/lirr-board") {
    const stationParam = (url.searchParams.get("station") || "").trim().toLowerCase();

    if (stationParam && lirrModel) {
      const stop = lirrModel.stops.find((s) => s.stop_name.toLowerCase() === stationParam)
        || lirrModel.stops.find((s) => s.stop_name.toLowerCase().includes(stationParam));
      const rows = stop
        ? computeStationDepartures(lirrCandidatesCache, lirrModel, stop.stop_id, Date.now(), lirrRealtimeByTrip, 30)
        : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows, updatedAt: lirrBoardCache.updatedAt }));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(lirrBoardCache));
    }
    return;
  }
  if (url.pathname === "/api/lirr-stations") {
    // Return list of all LIRR stations for autocomplete — Penn included,
    // since it's now a valid departure point on the per-station board.
    // lat/lon included too so the live map can plot every station as a
    // labeled reference point, not just the autocomplete's name list.
    const stations = lirrModel ? lirrModel.stops
      .filter(s => !SPECIAL_EVENTS_ONLY.has(s.stop_name))
      .map(s => ({
        name: s.stop_name, id: s.stop_id,
        lat: Number.isFinite(+s.stop_lat) ? +s.stop_lat : null,
        lon: Number.isFinite(+s.stop_lon) ? +s.stop_lon : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
    : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(stations));
    return;
  }
  if (url.pathname === "/api/penn-board") {
    const requested = (url.searchParams.get("station") || "").toUpperCase();
    const station = AMTRAK_BOARD_STATIONS[requested] ? requested : AMTRAK_DEFAULT_STATION;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(SETTINGS.fakeAmtrakBoard ? fakeAmtrakBoard(station) : amtrakBoard(station)));
    return;
  }
  if (url.pathname === "/api/lirr-penn-board") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(lirrPennBoard()));
    return;
  }
  if (url.pathname === "/api/amtrak-nec-trains") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getActiveNationalTrains()));
    return;
  }
  if (url.pathname === "/api/lirr-active-trains") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(lirrActiveTrains(Date.now())));
    return;
  }
  if (url.pathname === "/api/njt-board") {
    if (!NJT_USERNAME || !NJT_PASSWORD) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ enabled: false }));
      return;
    }
    const requested = url.searchParams.get("station");
    const station = NJT_BOARD_STATIONS[requested] ? requested : NJT_DEFAULT_STATION;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ enabled: true, ...njtBoard(station) }));
    return;
  }
  if (url.pathname === "/api/njt-active-trains") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(njtActiveTrains(Date.now())));
    return;
  }
  if (url.pathname === "/api/njt-stations") {
    const stations = njtModel ? [...njtModel.stopInfoById.entries()].map(([id, info]) => ({
      id, name: info.name, lat: info.lat, lon: info.lon,
    })).sort((a, b) => a.name.localeCompare(b.name)) : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(stations));
    return;
  }
  if (url.pathname === "/njt-map") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(njtMapPage);
    return;
  }
  if (url.pathname === "/lirr-board") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(lirrBoardPage);
    return;
  }
  if (url.pathname === "/lirr-map") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(lirrMapPage);
    return;
  }
  if (url.pathname === "/trains") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(trainsPage);
    return;
  }
  if (url.pathname === "/settings") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(settingsPage);
    return;
  }
  if (url.pathname === "/lilports") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(lilportsPage);
    return;
  }
  if (url.pathname === "/api/settings" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(SETTINGS));
    return;
  }
  if (url.pathname === "/api/settings" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on("end", () => {
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { res.writeHead(400); res.end(); return; }
      // Only ever merge in the known keys above — an unrecognized key in
      // the posted body is silently ignored rather than growing the
      // settings object with something nothing else here will ever read.
      for (const key of Object.keys(SETTINGS)) {
        if (Object.prototype.hasOwnProperty.call(payload, key)) SETTINGS[key] = payload[key];
      }
      saveSettings();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(SETTINGS));
    });
    return;
  }
  if (url.pathname === "/api/activity-log" && req.method === "GET") {
    const requestedLines = parseInt(url.searchParams.get("lines"), 10);
    const maxLines = Number.isFinite(requestedLines) ? Math.min(Math.max(requestedLines, 1), 5000) : 500;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ lines: readActivityLogTail(maxLines) }));
    return;
  }
  if (url.pathname === "/api/activity-log/clear" && req.method === "POST") {
    clearActivityLog();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === "/amtrak-board") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(amtrakBoardPage);
    return;
  }
  // The operator logos shown on the Penn Station page's boards — the wide
  // ones at the top of each board card; the square ones are no longer used
  // on this page (each board now has one big logo instead of one per row)
  // but stay servable since nothing's actually wrong with them. Plain
  // static files living next to server.js, not routed through any CDN/
  // static layer, since this Node process is its own deployment.
  if ([
    "/amtraklogosquare.png", "/njtlogosquare.png", "/lirrlogosquare.png",
    "/amtraklogowide.png", "/njtlogowide.png", "/lirrlogowide.png",
    "/amtrakherotrain.png", "/amtrakherotrain2.png", "/amtrakskyline.jpg", "/amtrakskylinedusk.jpg", "/amtrakskylinenight.jpg",
    "/lirrherotrain.png", "/njtherotrain.png",
    "/lilports-lga.jpg", "/lilports-jfk.jpg", "/lilports-gso.jpg",
  ].includes(url.pathname)) {
    const logoPath = path.join(__dirname, url.pathname.slice(1));
    const logoType = url.pathname.endsWith(".jpg") ? "image/jpeg" : "image/png";
    fs.readFile(logoPath, (err, data) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { "Content-Type": logoType, "Cache-Control": "public, max-age=86400" });
      res.end(data);
    });
    return;
  }
  if (url.pathname === "/njt-board") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(njtBoardPage);
    return;
  }
  if (url.pathname === "/travel") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(travelPage);
    return;
  }
  if (url.pathname === "/rundown") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(rundownPage);
    return;
  }
  if (url.pathname === "/amtrak-nec-map") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(amtrakNECMapPage);
    return;
  }
  if (url.pathname === "/transcribe") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(transcribePage);
    return;
  }
  if (url.pathname === "/api/transcribe" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) { req.destroy(); }
    });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad request" }); }
      const videoUrl = String(payload.url || "").trim();
      if (!videoUrl) return send(400, { error: "url required" });
      let parsed;
      try { parsed = new URL(videoUrl); } catch { return send(400, { error: "not a valid URL" }); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return send(400, { error: "url must be http(s)" });
      send(200, { id: queueTranscription(videoUrl) });
    });
    return;
  }
  if (url.pathname === "/api/transcribe-status") {
    const id = url.searchParams.get("id");
    const job = id && transcribeJobs.get(id);
    res.writeHead(job ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(job
      ? { status: job.status, phase: job.phase, title: job.title, text: job.text, error: job.error }
      : { error: "not found" }));
    return;
  }
  if (url.pathname === "/api/download-audio" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) { req.destroy(); }
    });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad request" }); }
      const videoUrl = String(payload.url || "").trim();
      if (!videoUrl) return send(400, { error: "url required" });
      let parsed;
      try { parsed = new URL(videoUrl); } catch { return send(400, { error: "not a valid URL" }); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return send(400, { error: "url must be http(s)" });
      send(200, { id: queueAudioDownload(videoUrl) });
    });
    return;
  }
  if (url.pathname === "/api/download-audio-status") {
    const id = url.searchParams.get("id");
    const job = id && audioDlJobs.get(id);
    res.writeHead(job ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(job
      ? { status: job.status, phase: job.phase, title: job.title, error: job.error }
      : { error: "not found" }));
    return;
  }
  if (url.pathname === "/api/download-audio-file") {
    const id = url.searchParams.get("id");
    const job = id && audioDlJobs.get(id);
    if (!job || job.status !== "done" || !job.filePath || !fs.existsSync(job.filePath)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const stat = fs.statSync(job.filePath);
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Length": stat.size,
      "Content-Disposition": `attachment; filename="${job.fileName}"; filename*=UTF-8''${encodeURIComponent(job.fileName)}`,
    });
    fs.createReadStream(job.filePath).pipe(res);
    return;
  }
  if (url.pathname === "/api/download-video" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 4096) { req.destroy(); }
    });
    req.on("end", () => {
      const send = (code, obj) => {
        res.writeHead(code, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      let payload;
      try { payload = JSON.parse(body || "{}"); } catch { return send(400, { error: "bad request" }); }
      const videoUrl = String(payload.url || "").trim();
      if (!videoUrl) return send(400, { error: "url required" });
      let parsed;
      try { parsed = new URL(videoUrl); } catch { return send(400, { error: "not a valid URL" }); }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return send(400, { error: "url must be http(s)" });
      send(200, { id: queueVideoDownload(videoUrl) });
    });
    return;
  }
  if (url.pathname === "/api/download-video-status") {
    const id = url.searchParams.get("id");
    const job = id && videoDlJobs.get(id);
    res.writeHead(job ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(job
      ? { status: job.status, phase: job.phase, title: job.title, error: job.error }
      : { error: "not found" }));
    return;
  }
  if (url.pathname === "/api/download-video-file") {
    const id = url.searchParams.get("id");
    const job = id && videoDlJobs.get(id);
    if (!job || job.status !== "done" || !job.filePath || !fs.existsSync(job.filePath)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const stat = fs.statSync(job.filePath);
    res.writeHead(200, {
      "Content-Type": job.contentType || "application/octet-stream",
      "Content-Length": stat.size,
      "Content-Disposition": `attachment; filename="${job.fileName}"; filename*=UTF-8''${encodeURIComponent(job.fileName)}`,
    });
    fs.createReadStream(job.filePath).pipe(res);
    return;
  }
  if (url.pathname === "/api/portfolio") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(portfolioState));
    return;
  }
  if (url.pathname === "/api/trades") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(recentTrades));
    return;
  }

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(htmlPage);
});

const wss = new WebSocket.Server({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  if (pathname !== "/stream") { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => {
    clients.add(ws);
    const ip = activityClientIp(req);
    logActivity("BTC Ticker", "WS", "/stream", "", "connected", ip);
    ws.send(JSON.stringify({ type: "bootstrap", snapshot: snapshot(), trades: recentTrades, trend: computeForecast(), portfolio: portfolioState, brti: brtiPublic() }));
    ws.on("close", () => { clients.delete(ws); logActivity("BTC Ticker", "WS", "/stream", "", "closed", ip); });
    ws.on("error", () => clients.delete(ws));
  });
});

setInterval(saveHistory, SAVE_INTERVAL_MS);
function shutdown() {
  console.log("Saving history before exit…");
  saveHistory();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ---------- frontend ----------

// A small standalone diagnostic page — not part of the mobile ticker's own
// template literal, so no double-escaping is needed here. Read-only, no
// credentials or positions on it, so it doesn't need the passcode gate.
const calibrationPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Forecast Calibration</title>
<style>
  :root { --bg:#0a0a0c; --panel:#141418; --border:#26262c; --text1:#f2f2f4; --text2:#9a9aa2; --text3:#6a6a72;
    --green:#2fe36a; --red:#ef4444; --yellow:#f5c518; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text1); font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:20px; max-width:720px; margin:0 auto; }
  h1 { font-size:20px; margin:6px 0 2px; }
  .sub { color:var(--text3); font-size:12.5px; margin-bottom:20px; }
  .stat-row { display:flex; gap:12px; margin-bottom:22px; flex-wrap:wrap; }
  .stat { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:12px 16px; flex:1; min-width:120px; }
  .stat .k { font-size:10.5px; color:var(--text3); text-transform:uppercase; letter-spacing:0.5px; }
  .stat .v { font-size:22px; font-weight:800; font-variant-numeric:tabular-nums; margin-top:2px; }
  table { width:100%; border-collapse:collapse; background:var(--panel); border:1px solid var(--border); border-radius:12px; overflow:hidden; margin-bottom:20px; }
  th, td { padding:8px 10px; text-align:right; font-variant-numeric:tabular-nums; font-size:13px; border-bottom:1px solid var(--border); }
  th:first-child, td:first-child { text-align:left; }
  th { color:var(--text3); font-weight:700; font-size:11px; text-transform:uppercase; letter-spacing:0.4px; }
  tr:last-child td { border-bottom:none; }
  .good { color:var(--green); } .bad { color:var(--red); } .mid { color:var(--yellow); }
  .empty { color:var(--text3); font-style:italic; padding:20px; text-align:center; }
  .note { color:var(--text3); font-size:12px; margin-top:-10px; margin-bottom:20px; }
</style>
</head>
<body>
  <h1>Forecast Calibration</h1>
  <div class="sub">Does "70% chance" actually resolve above 70% of the time? One prediction logged per hourly close, graded against the real 60-second BRTI settlement average.</div>
  <div id="body">Loading…</div>

<script>
function fmtPct(x) { return x == null ? "—" : x.toFixed(1) + "%"; }
function esc(s) { return String(s).replace(/[&<>]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;"}[c])); }

function render(d) {
  var el = document.getElementById("body");
  if (!d.n) {
    el.innerHTML = '<div class="stat-row"><div class="stat"><div class="k">Resolved</div><div class="v">0</div></div>' +
      '<div class="stat"><div class="k">Pending</div><div class="v">' + d.pending + '</div></div></div>' +
      '<div class="empty">No resolved predictions yet — one gets logged near the :50 mark of each hour and graded about a minute after the close. Check back in a bit.</div>';
    return;
  }
  var brierCls = d.brier < 0.15 ? "good" : d.brier < 0.25 ? "mid" : "bad";
  var html = '<div class="stat-row">' +
    '<div class="stat"><div class="k">Resolved</div><div class="v">' + d.n + '</div></div>' +
    '<div class="stat"><div class="k">Pending</div><div class="v">' + d.pending + '</div></div>' +
    '<div class="stat"><div class="k">Brier score</div><div class="v ' + brierCls + '">' + d.brier.toFixed(3) + '</div></div>' +
    '</div>' +
    '<div class="note">Brier score: mean squared error of the stated probability vs. the actual outcome. 0 is a perfect forecaster, 0.25 is what guessing "50%" every time scores, 1 is perfectly wrong. Lower is better.</div>';

  html += '<table><thead><tr><th>Predicted range</th><th>N</th><th>Avg predicted</th><th>Actual win rate</th><th>Gap</th></tr></thead><tbody>';
  d.buckets.forEach(function (b) {
    var gap = b.actualRate - b.predictedAvg;
    var gapCls = Math.abs(gap) < 8 ? "good" : Math.abs(gap) < 18 ? "mid" : "bad";
    html += '<tr><td>' + b.range + '</td><td>' + b.n + '</td><td>' + fmtPct(b.predictedAvg) + '</td><td>' + fmtPct(b.actualRate) + '</td>' +
      '<td class="' + gapCls + '">' + (gap >= 0 ? "+" : "−") + Math.abs(gap).toFixed(1) + '</td></tr>';
  });
  html += '</tbody></table>';

  html += '<table><thead><tr><th>Confidence tier</th><th>N</th><th>Directional accuracy</th></tr></thead><tbody>';
  var tierLabel = { strong: "Strong (edge > 25pt)", leaning: "Leaning (edge 10-25pt)", tossup: "Toss-up (edge < 10pt)" };
  d.tiers.forEach(function (t) {
    if (!t.n) return;
    var accCls = t.accuracy == null ? "" : t.accuracy >= 60 ? "good" : t.accuracy >= 45 ? "mid" : "bad";
    html += '<tr><td>' + tierLabel[t.tier] + '</td><td>' + t.n + '</td><td class="' + accCls + '">' + fmtPct(t.accuracy) + '</td></tr>';
  });
  html += '</tbody></table>';

  el.innerHTML = html;
}

function load() {
  fetch("/api/calibration").then(function (r) { return r.json(); }).then(render)
    .catch(function (e) { document.getElementById("body").innerHTML = '<div class="empty">' + esc(e.message) + '</div>'; });
}
load();
setInterval(load, 60000);
</script>
</body>
</html>`;

// A standalone page — its own template literal, no PIN gate (train
// schedules aren't the sensitive personal-finance data the main ticker
// hides). Three separate departures/arrivals boards, one each for Amtrak,
// LIRR and NJT, stacked on one screen, all anchored to Penn Station.
// Departures/Arrivals is one switch for all three at once (next to the
// page title), since a per-board tab for each was both wasted space and
// confusing paired with a title that already said which direction you
// were looking at. Tapping any row opens a detail sheet with the train's
// full route and a map; which map-building function runs depends on which
// board the row came from (renderAmtrakDetail/renderNjtDetail/renderLirrDetail).
// These logo files have been swapped out several times in place (same
// filename, new bytes each time) while the look was being worked out — the
// route below sends them with a 24h cache header, so without a cache-
// busting query param a browser that already had an old one cached would
// just keep showing it, long after a new version had actually shipped.
// Keyed off the file's own mtime, so only a logo that actually changed
// gets a new URL.
function logoVersion(filename) {
  try { return Math.round(fs.statSync(path.join(__dirname, filename)).mtimeMs); } catch { return 0; }
}

// One board-card's static shell (link to that railroad's own solo page,
// brand logo overlapping the top of the card, empty body) — called once
// per railroad below rather than hand-duplicating the same markup three
// times with different ids. No column header row anymore — the first
// train row sits right under the logo.
function boardCardHTML(key, logoSrc, alt, href, label) {
  const versionedSrc = logoSrc + "?v=" + logoVersion(logoSrc.slice(1));
  return `
  <div class="board-wrap board-wrap-${key}">
    <div class="board-logo-row">
      <a class="board-link" href="${href}">${label}</a>
      <img class="board-logo" src="${versionedSrc}" alt="${alt}">
    </div>
    <div class="board-card">
      <div class="board-body" id="${key}Body"><div class="board-empty">Loading&hellip;</div></div>
    </div>
  </div>`;
}

const trainsPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>NY Penn Departures</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

:root {
  --bg: #000000;
  --panel: #0b0b0d;
  --panel2: #131317;
  --border: #232329;
  --text1: #ffffff;
  --text2: #9a9aa2;
  --text3: #5c5c66;
  --green: #22c55e;
  --red: #ef4444;
  --yellow: #f5c518;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; overflow-x: hidden; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 32px; }

/* The only thing at the top of the page now: the title (which flips to
   "NY PENN ARRIVALS") and the one button that flips it. */
.tp-head { display: flex; align-items: center; justify-content: space-between; padding: 2px 2px 34px; }
.tp-brand { font-size: 13px; font-weight: 800; letter-spacing: 1.5px; color: var(--text1); text-transform: uppercase; }
.tp-arr-btn {
  background: var(--panel2); color: var(--yellow); border: 1px solid var(--border);
  border-radius: 6px; padding: 5px 10px; font-size: 10.5px; font-weight: 800; letter-spacing: 0.4px;
  font-family: inherit; cursor: pointer;
}
.tp-arr-btn:active { background: var(--panel); }

/* ── three separate departures/arrivals boards, one per railroad —
   styled after the physical Solari board at Penn Station: a wide brand
   logo overlapping the top of the card instead of a boxed-in banner row,
   then solid colored rows, dark gaps, no column header. */
.board-wrap { position: relative; margin-bottom: 38px; }
/* The logo row sits in normal flow, then a negative bottom margin pulls
   the card up underneath it so the logo's own bottom edge overlaps the
   first train row by a few px — "atop" the board, not boxed above it.
   z-index keeps that overlapping sliver painted over the card, not under
   it (the two would otherwise paint in DOM order, card on top). The logo
   itself is right-aligned and oversized enough, with a negative right
   margin, that its edge actually bleeds past the viewport's own right
   edge (hence overflow-x:hidden on body above, so that bleed doesn't turn
   into a horizontal scrollbar). */
/* pointer-events:none on the row itself (re-enabled just on .board-link)
   so the sliver of this row that overlaps the first train row below never
   steals that row's tap — nothing up here but artwork and one real link. */
.board-logo-row { position: relative; z-index: 1; display: flex; align-items: flex-start; justify-content: space-between; margin-bottom: -8px; pointer-events: none; }
.board-link {
  background: linear-gradient(180deg, #2a4a8f, #142a5c 65%, #0d1d42);
  color: #fff; border-radius: 7px; padding: 6px 13px;
  font-size: 12px; font-weight: 800; letter-spacing: 0.4px; text-decoration: none;
  flex-shrink: 0; pointer-events: auto;
  position: relative; top: -5px;
  border: 1px solid #06112b; border-bottom-width: 3px;
  box-shadow: 0 2px 0 #050914, inset 0 1px 0 rgba(255,255,255,0.3);
}
/* NJT's button sits at the right height at the shared -5px above; AMTK and
   LIRR each needed their own small correction on top of that (2pt and 5pt
   respectively) to land at that same height. */
.board-wrap-amtrak .board-link { top: -7px; }
.board-wrap-lirr .board-link { top: -10px; }
.board-link:active {
  background: linear-gradient(180deg, #1e3a7a, #0d1d42);
  border-bottom-width: 1px; box-shadow: inset 0 2px 4px rgba(0,0,0,0.5);
  transform: translateY(2px);
}
@keyframes logoSlideIn {
  from { transform: translateX(160%); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}
.board-logo {
  position: relative; top: -8px; width: 97%; height: auto; flex-shrink: 0;
  margin-left: 8px; margin-right: -32px;
  animation: logoSlideIn 2.2s cubic-bezier(0.16, 1, 0.3, 1) backwards;
}
/* Staggered so the three don't all slide in in lockstep on page load. */
.board-wrap-lirr .board-logo { animation-delay: 0.5s; }
.board-wrap-njt .board-logo { animation-delay: 1s; }
.board-card {
  position: relative; z-index: 0;
  background: #050914; border: 1px solid var(--border); border-radius: 6px;
  overflow: hidden;
}
.board-body { display: flex; flex-direction: column; }
/* Each row is colored full-width by its own real line color (via
   --rowbg/--rowfg, set inline per row) rather than a fixed navy row with a
   small accent bar — matches NJT's own app, where the whole departure row
   is tinted by line. Amtrak rows fall back to the old fixed navy/white
   since Amtrak's own color field isn't a stable route color (see the note
   on AMTRAK_LINE_COLOR further down). Text and padding shrunk from the
   single-board version so each of the three boards still fits several
   rows without the page turning into one long scroll. */
.board-row {
  display: flex; align-items: center; gap: 6px; position: relative;
  background: var(--rowbg, #273670); color: var(--rowfg, #fff); padding: 5px 10px;
  border-bottom: var(--rowborder, none); font-weight: 700; font-size: 11px;
  text-align: left;
}
.board-row:last-child { border-bottom: none; }
.board-row:active { filter: brightness(1.18); }
.c-time { width: 38px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.c-train { flex: 1.3; min-width: 0; display: flex; align-items: center; gap: 3px; }
/* One line, full stop — LIRR's own route names get shortened at the
   source (lirrShortRouteName) so they actually fit instead of needing
   this as a truncation crutch; nowrap+ellipsis is just the safety net
   under that, same as NJT's board already uses for the same reason. */
.c-train .nm, .c-to .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; min-width: 0; flex: 1; }
.c-to { flex: 1; min-width: 0; font-weight: 600; display: flex; align-items: center; gap: 3px; }
/* NJT's own row keeps the train number/route on the left and destination
   on the right (not swapped — the route code is real information there),
   but the destination column itself shifts left by giving it more of the
   shared space and the train column less, so it starts earlier. */
.board-row[data-board="njt"] .c-train { flex: 0.85; }
.board-row[data-board="njt"] .c-to { flex: 1.45; }
/* Centering the badge+track as one group (previous fix) still let the
   badge drift left/right depending on how wide the track number next to
   it was — flush right instead (badge last, so it's always the
   rightmost item), which lands it at the exact same x position as NJT's
   own badges below, since both columns butt up against the same
   fixed-width status column right after them. */
.board-row[data-board="lirr"] .c-to { justify-content: flex-end; gap: 8px; }
/* The badge slot is always rendered now (even with nothing in it), fixed
   at the plane badge's own width — so the track number's position never
   shifts depending on whether this particular train happens to stop at
   Jamaica. */
.board-row[data-board="lirr"] .c-badges { min-width: 13px; }
/* A transfer-point icon (plane for an airport stop, circled S for
   Secaucus) sitting right next to the destination it applies to —
   flex-shrink:0 so it's never the thing that gets squeezed when the
   station name is long. */
.c-badges { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; }
.board-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 13px; height: 13px; border-radius: 50%; flex-shrink: 0;
  background: rgba(0,0,0,0.4); color: #fff; font-size: 8px; font-weight: 800; line-height: 1;
  position: relative; top: 1px;
}
/* Amtrak track now rides here (same fix the dedicated Amtrak/NJT boards
   already needed): a real line color behind the status column means a
   fixed gray wouldn't read well against every line, and status text can't
   share a cell with it without the two crowding each other — so track
   gets its own flex slot, left of the right-aligned status text. */
.c-status { width: 78px; flex-shrink: 0; font-size: 9.5px; display: flex; align-items: center; justify-content: flex-end; gap: 5px; }
.c-status .trk { font-weight: 800; color: #fff; white-space: nowrap; flex-shrink: 0; }
/* A row can now be any line's real color, some of them close to this same
   yellow — a dark pill behind the text keeps a delay legible regardless of
   what color it's sitting on, same fix NJT's own board already needed. */
.c-status .status-text.delayed {
  color: var(--yellow); font-weight: 800; display: inline-block;
  background: rgba(0,0,0,0.5); border-radius: 6px; padding: 2px 5px; line-height: 1.2;
}
.c-status .status-text.gone { opacity: 0.75; font-style: italic; }
.board-empty { background: #0d1226; color: var(--text3); text-align: center; padding: 16px 0; font-size: 11px; font-style: italic; }
/* Departures/Arrivals is now a single switch for all three boards at once
   (the button up top by the page title), not a per-board control — so
   the only thing left in a board's own footer is "More", and only when
   there are more rows than the collapsed view shows. */
.board-foot { display: flex; }
.board-more {
  flex: 1; display: block; text-align: center;
  background: #142a5c; color: #fff; border: none; border-top: 2px solid #050914;
  padding: 5px 14px; font-size: 10px; font-weight: 800; letter-spacing: 0.4px;
  font-family: inherit; cursor: pointer;
}
.board-more:active { background: #1e3a7a; }

/* ── the detail sheet (same slide-up pattern as the hotel/flight sheets
   on the main page — a fresh copy, this is a standalone template) ── */
.tt-sheet { position: fixed; inset: 0; z-index: 60; display: none; }
.tt-sheet.on { display: block; }
.tt-scrim { position: absolute; inset: 0; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
/* position:sticky turned out not to be worth chasing on iOS Safari — a
   transform on this panel's own open animation was one way to break it
   (fixed by animating margin-top instead, below), but sticky positioning
   inside a scrolling container that ALSO does the rounded-corner overflow
   clipping has further long-standing WebKit bugs independent of that, and
   it kept coming back. Laid out as a flex column instead, the same fix
   LIRR's own detail overlay already used successfully: the header is a
   non-scrolling flex item (see .tt-head's flex-shrink below), and only
   .tt-body scrolls — nothing "sticks", so there's nothing for Safari to
   get wrong. */
.tt-panel {
  position: absolute; left: 0; right: 0; bottom: 0; top: 60px;
  background: var(--bg);
  border-radius: 18px 18px 0 0; overflow: hidden;
  display: flex; flex-direction: column;
  animation: ttUp 0.24s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes ttUp { from { margin-top: 26px; opacity: 0; } to { margin-top: 0; opacity: 1; } }
/* A flat wash of the line's own color across the whole bar just reads as
   a colored rectangle — real train livery almost never works that way,
   it's a dark body with an angled accent stripe. Same idea here: a dark
   "coach" base with the line color as a diagonal stripe tucked into one
   corner (a sheen overlay keeps it from looking like a flat cutout), plus
   a small glowing signal-light dot keying the title text to that same
   color — so it's still unmistakably "this line" at a glance, just as an
   accent rather than a backdrop the text has to fight for contrast with. */
/* flex-shrink: 0 — a fixed, non-scrolling flex item in .tt-panel's column
   layout, so the stop list's own auto-scroll-into-view (bringing the next
   stop near the top) only ever scrolls .tt-body next to it. The header
   simply isn't part of the scrolling content, so there's no way for it to
   end up carried off-screen the way a merely-relative (or, it turns out,
   even a sticky) header could. */
.tt-head {
  background: linear-gradient(165deg, #11141f 0%, #1a2033 60%, #11141f 100%);
  border-radius: 18px 18px 0 0;
  padding: 8px 16px 38px;
  flex-shrink: 0;
  position: relative;
  overflow: hidden;
}
.tt-head::before {
  content: ""; position: absolute; inset: 0;
  background: var(--tt-accent, var(--panel2));
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
}
.tt-head::after {
  content: ""; position: absolute; inset: 0;
  background: linear-gradient(115deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 38%);
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
  mix-blend-mode: overlay;
}
/* Amtrak-only: a header photo picked client-side from the Amtrak/
   photo pool sits as the element's own (lowest) background layer, with
   a left-to-right darkening wash baked into the same layer stack so the
   title/subtitle text (both already z-index:1 with their own
   text-shadow) stays legible regardless of the photo's own brightness.
   --tt-photo is only ever set alongside this class, by the same code
   that picks the photo, so the two never disagree. */
.tt-head.has-photo {
  background-image:
    linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
    var(--tt-photo);
  background-size: cover;
  background-position: center;
}
.tt-grip { width: 34px; height: 4px; border-radius: 3px; background: rgba(255,255,255,0.22); margin: 0 auto 10px; position: relative; z-index: 1; }
.tt-close {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  width: 30px; height: 30px; border-radius: 50%;
  border: none; background: rgba(0,0,0,0.35); color: #fff;
  font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.tt-close:active { background: rgba(0,0,0,0.5); }
.tt-body { padding: 14px 16px 28px; flex: 1; min-height: 0; overflow-y: auto; }
.tt-title {
  font-size: 17px; font-weight: 800; padding-right: 30px; color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,0.5); position: relative; z-index: 1;
}
.tt-title::before {
  content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 3px;
  background: var(--tt-accent, var(--yellow)); margin-right: 7px; vertical-align: 1px;
  animation: ttSignalPulse 2.4s ease-in-out infinite;
}
@keyframes ttSignalPulse {
  0%, 100% { box-shadow: 0 0 5px 0px var(--tt-accent, transparent); }
  50% { box-shadow: 0 0 9px 3px var(--tt-accent, transparent); }
}
.tt-sub {
  font-size: 12px; color: rgba(255,255,255,0.8); opacity: 0.85; margin-top: 2px;
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  position: relative; z-index: 1; text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; opacity: 1; }
.train-status-badge.ontime { background: rgba(34,197,94,0.22); color: #d7ffe8; }
.train-status-badge.late { background: rgba(245,197,24,0.25); color: #fff6d6; }
.train-status-badge.verylate { background: #ef4444; color: #fff; }
.train-status-badge.gone { background: rgba(255,255,255,0.12); color: #fff; opacity: 0.75; font-style: italic; text-transform: none; }
.train-detail-position {
  font-size: 12px; color: #fff; font-weight: 600; margin-top: 8px;
  background: rgba(0,0,0,0.3); border-radius: 8px; padding: 6px 10px;
  position: relative; z-index: 1;
}
.train-detail-position:empty { display: none; }
.train-detail-position b { color: #fff; }
/* The Amtrak sheets no longer show a "Between X and Y" position line here
   at all — the upcoming stop and speed move up into the header's own
   color wedge instead (see .tt-wedge-info), so #ttPosition stays empty
   and hidden for them; NJT/LIRR still use this element as before. */
.tt-wedge-info {
  position: absolute; right: 14px; bottom: 12px; z-index: 1;
  max-width: 60%;
  text-align: right; color: var(--tt-head-fg, #fff);
}
.tt-wedge-next-tag {
  font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
  color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-next {
  display: inline-block;
  font-size: 9px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; margin-top: 4px;
  background: rgba(0,0,0,0.3); border-radius: 4px; padding: 2px 8px;
  overflow-wrap: break-word;
  text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-speed {
  font-size: 11px; font-weight: 700; opacity: 0.9; margin-top: 4px;
  text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.tt-position {
  margin-top: 12px; background: var(--panel2); border: 1px solid var(--border);
  border-radius: 10px; padding: 9px 12px; font-size: 12.5px; color: var(--text1);
}
.tt-position b { color: var(--yellow); }
.tt-map-wrap { flex-shrink: 0; padding: 0 16px; }
.tt-map-wrap:empty { padding: 0; }
#ttMap { height: 260px; border-radius: 12px; margin-top: 12px; background: var(--panel2); }
.tt-map-label {
  background: rgba(11,11,13,0.85); color: #fff; border: none; border-radius: 4px;
  padding: 1px 5px; font-size: 9px; font-weight: 700; box-shadow: none;
}
.tt-map-label::before { display: none; }
.tt-stops { padding-top: 4px; }
/* Same stop-list look as the live NEC/LIRR/NJT map pages' own train-detail
   sheet — a flat list (no collapse-behind-a-button), the next stop called
   out in green, everything before it just dimmed rather than hidden. */
.stop-item { padding: 6px 16px; border-bottom: 1px solid var(--border); cursor: pointer; }
.stop-item:last-child { border-bottom: none; }
.stop-item.past { opacity: 0.55; }
.stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
.stop-item.next { background: rgba(34,197,94,0.12); border-left: 3px solid var(--green); padding-left: 13px; }
/* Tapping a stop — in the list or on the map, for the maps that support it
   — always wins visually, same rule as the LIRR per-station board's own
   tap-to-highlight. */
.stop-item.selected { background: rgba(250,204,21,0.16); border-left: 3px solid #facc15; padding-left: 13px; }
.stop-item.selected .stop-name { color: #facc15; font-weight: 700; }
.stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
.stop-status.next { color: var(--green); }
.stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
.stt-label { color: var(--text3); font-weight: 600; }
.stt-time { color: var(--text1); font-weight: 800; }
.stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
.stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
.stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
.stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
.stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
.tt-empty { text-align: center; color: var(--text3); font-size: 12px; font-style: italic; padding: 16px 0; }
</style>
</head>
<body>
<div id="app">

  <div class="tp-head">
    <span class="tp-brand" id="boardTitle">NY Penn Departures</span>
    <div style="display:flex; align-items:center; gap:8px;">
      <a class="tp-arr-btn" id="necMapLink" href="/amtrak-nec-map" style="text-decoration:none;">NEC Map</a>
      <button class="tp-arr-btn" id="globalViewToggle">Arrivals</button>
    </div>
  </div>

  ${boardCardHTML("amtrak", "/amtraklogowide.png", "Amtrak", "/amtrak-board", "AMTK")}
  ${boardCardHTML("lirr", "/lirrlogowide.png", "LIRR", "/lirr-board", "LIRR")}
  ${boardCardHTML("njt", "/njtlogowide.png", "NJ Transit", "/njt-board", "NJT")}

</div>

<div class="tt-sheet" id="ttSheet" role="dialog" aria-modal="true" aria-label="Train details">
  <div class="tt-scrim" id="ttScrim"></div>
  <div class="tt-panel">
    <div class="tt-head" id="ttHead">
      <div class="tt-grip"></div>
      <button class="tt-close" id="ttClose" aria-label="Close">&times;</button>
      <div class="tt-wedge-info" id="ttWedgeInfo"></div>
      <div class="tt-title" id="ttTitle"></div>
      <div class="tt-sub" id="ttSub"></div>
      <div class="train-detail-position" id="ttPosition"></div>
    </div>
    <div class="tt-map-wrap" id="ttMapWrap"></div>
    <div class="tt-body" id="ttBody"></div>
  </div>
</div>

<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
(function () {
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"\\u0027]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\\u0027": "&#39;" }[c];
    });
  }
  function fmtBoardTime(ms) {
    if (ms == null) return "\\u2014";
    var s = new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
    // some environments render midnight as "24:00" under hour12:false
    if (s.slice(0, 3) === "24:") s = "00:" + s.slice(3);
    return s;
  }

  // Catmull-Rom spline through the real station points — a plain polyline
  // snaps straight from stop to stop, which reads as a jointed chain of hard
  // angles at every turn (very visible at, say, Buffalo, where the route
  // bends ~90°); a real rail line eases into a curve instead. This inserts
  // interpolated points between each pair of stops so the drawn line curves
  // smoothly through them — the stations themselves stay exactly where they
  // really are, only the line connecting them is reshaped.
  function smoothRoute(points, segmentsPerLeg) {
    if (points.length < 3) return points;
    var n = points.length, out = [];
    for (var i = 0; i < n - 1; i++) {
      var p0 = points[i > 0 ? i - 1 : i];
      var p1 = points[i];
      var p2 = points[i + 1];
      var p3 = points[i + 2 < n ? i + 2 : n - 1];
      for (var t = 0; t < segmentsPerLeg; t++) {
        var u = t / segmentsPerLeg, u2 = u * u, u3 = u2 * u;
        out.push([
          0.5 * (2 * p1[0] + (p2[0] - p0[0]) * u + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * u2 + (3 * p1[0] - p0[0] - 3 * p2[0] + p3[0]) * u3),
          0.5 * (2 * p1[1] + (p2[1] - p0[1]) * u + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * u2 + (3 * p1[1] - p0[1] - 3 * p2[1] + p3[1]) * u3),
        ]);
      }
    }
    out.push(points[n - 1]);
    return out;
  }

  // ---------- three boards: Amtrak, LIRR, NJT ----------

  var STATION_CODES = ${JSON.stringify(Object.keys(AMTRAK_BOARD_STATIONS))};
  var urlStation = new URL(location.href).searchParams.get("station");
  // Only the Amtrak board's own reference station is switchable (Philly/
  // Washington have no LIRR or NJT service to show); "state" is just that
  // one value now; LIRR and NJT's boards are always anchored to Penn.
  var state = { station: STATION_CODES.indexOf(urlStation) !== -1 ? urlStation : "${AMTRAK_DEFAULT_STATION}" };

  // One entry per board — its own departures/arrivals, which direction is
  // currently showing, and its own "show more" state per direction. Kept
  // separate (rather than one shared list with an operator filter, like an
  // earlier version of this page did) since all three are visible at once
  // now, not alternate views of the same list.
  var BOARDS = {
    amtrak: { departures: [], arrivals: [], view: "dep", warming: false, expanded: { dep: false, arr: false } },
    lirr:   { departures: [], arrivals: [], view: "dep", expanded: { dep: false, arr: false } },
    njt:    { departures: [], arrivals: [], view: "dep", enabled: true, expanded: { dep: false, arr: false } },
  };

  // A few NJT station names don't read as the place a rider expects at a
  // glance — same fix as the NJT board's own shortStopName, including the
  // same lesson: keys are the raw GTFS stop_name exactly as NJT's feed
  // spells it (all-caps), not a guessed display form. Harmless for
  // Amtrak/LIRR names too (none of them hit these exact strings, and none
  // end in " Station" either).
  // Values stay upper case — every other station name on this board is the
  // feed's own raw (already upper case) stop_name shining straight through
  // shortStopName's fallback, so a mixed-case override here was the one
  // name on the board that looked different from the rest.
  var STOP_ABBR = {
    "30TH ST. PHL.": "PHILADELPHIA",
  };
  function shortStopName(name) {
    if (!name) return name;
    if (STOP_ABBR[name]) return STOP_ABBR[name];
    return name.replace(/ Station$/, "");
  }

  // One state vocabulary shared by all three operators now (the server
  // normalizes each into it), so this one function covers every row
  // regardless of which system it came from.
  function rowStatus(row) {
    if (row.state === "departed") return { text: "Departed", cls: "gone" };
    if (row.state === "arrived") return { text: "Arrived", cls: "gone" };
    if (row.state === "delayed") return { text: fmtBoardTime(row.atMs), cls: "delayed" };
    if (row.state === "scheduled") return { text: "On Time", cls: "scheduled" };
    return { text: "On Time", cls: "" };
  }

  // Same palette as the NEC map's legend, keyed by the service type the
  // server already classifies each train into — Amtrak's own color field
  // isn't a stable route color (see the AMTRAK_LINE_COLOR note further
  // down: it's a timeliness indicator, not a brand color), so this small
  // fixed set stands in for "Amtrak's line color" instead. Used as the
  // row's full-width background, same as NJT/LIRR's own real line colors.
  // Pinned to exact standardized hex values directly (see
  // LINE_COLOR_OVERRIDES below for the NJT/LIRR side of the same palette)
  // rather than left as each operator's own native shade.
  var SERVICE_COLORS = {
    acela:    "#7126aa",
    regional: "#303ac2",
    keystone: "#ebb402",
    empire:   "#00985f",
    longdist: "#c60c30",
  };

  // NJT/LIRR's own real per-route colors, collapsed onto that same small
  // standardized palette above — keyed by each operator's actual GTFS
  // route_color (lowercase, no "#"). Routes not listed here — LIRR's
  // Ronkonkoma purple, Far Rockaway brown, NJT's Pascack purple, etc. —
  // are left exactly as that operator's feed has them.
  var LINE_COLOR_OVERRIDES = {
    "00985f": "00985f", // LIRR Babylon (green anchor)
    "08a652": "00985f", // NJT Morris & Essex (Dover)
    "006ec7": "303ac2", // LIRR Port Jefferson
    "00a1de": "00a1de", // LIRR West Hempstead (blue anchor)
    "03a3df": "00a1de", // NJT North Jersey Coast Line
    "c60c30": "c60c30", // LIRR Port Washington (red anchor)
    "dd3439": "c60c30", // NJT Northeast Corridor
    "00af3f": "00af3f", // LIRR Oyster Bay (its own distinct green)
    "ff6319": "ff6319", // LIRR Long Beach (its own distinct orange)
    "ce8e00": "ebb402", // LIRR Hempstead
    "00b2a9": "2fbaba", // LIRR Montauk
    "e66859": "f27a6b", // NJT Montclair-Boonton
  };
  // Text is white on every row color except yellow/gold, which gets black
  // instead — rather than a per-color lookup (which needed updating by
  // hand every time a line's color changed), this reads the hue straight
  // off whatever hex actually ends up as the background, so it stays
  // correct automatically. Narrow hue band + a saturation floor so it
  // only fires for true yellows (ebb402, NJT's Bergen/Main FFD411) and
  // not look-alike-but-duller tones like NJT's tan Meadowlands line.
  // f27a6b (Montclair-Boonton/MOBO) is the one explicit exception — not
  // yellow by hue, but still called out for black text.
  var DARK_TEXT_COLORS = { "f27a6b": true };
  function isYellowish(hex) {
    var r = parseInt(hex.slice(0, 2), 16) / 255;
    var g = parseInt(hex.slice(2, 4), 16) / 255;
    var b = parseInt(hex.slice(4, 6), 16) / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d === 0) return false;
    var h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    var l = (max + min) / 2;
    var s = d / (1 - Math.abs(2 * l - 1));
    return h >= 35 && h <= 65 && s > 0.6;
  }
  // Which contrasting line (light or dark) actually shows up against a
  // given row color — called only once boardRowHTML has already decided
  // a separator is needed at all (see nextRowBg there), so this just
  // picks the side of the color that reads against it, not whether one
  // is needed.
  function rowSeparatorFor(hex) {
    var r = parseInt(hex.slice(0, 2), 16);
    var g = parseInt(hex.slice(2, 4), 16);
    var b = parseInt(hex.slice(4, 6), 16);
    var lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum < 128 ? "1px solid rgba(255,255,255,0.3)" : "1px solid rgba(0,0,0,0.3)";
  }

  function standardizeLineColor(boardKey, hex) {
    hex = (hex || "").toLowerCase();
    return LINE_COLOR_OVERRIDES[hex] || hex;
  }

  // The train detail sheet's header bar is tagged with this same color —
  // same source boardRowHTML uses for --rowbg, before the northbound-
  // Regional display inversion (that inversion is just about that one
  // row's own legibility, not a change to what line/color the train
  // actually is) — plus a matching readable text color for that bar.
  function rowAccentColors(boardKey, row) {
    var raw = boardKey === "amtrak" ? (SERVICE_COLORS[row.serviceType] || SERVICE_COLORS.longdist) : "#" + (row.color || "888888");
    var stdHex = standardizeLineColor(boardKey, raw.replace("#", "").toLowerCase());
    var fg = (isYellowish(stdHex) || DARK_TEXT_COLORS[stdHex]) ? "#121212" : "#ffffff";
    return { bg: "#" + stdHex, fg: fg };
  }

  // NJT's own GTFS short name for the Montclair-Boonton Line ("MNBTN")
  // renamed for display only — the API/detail sheet still key off the
  // real route_short_name, this just swaps the label this board prints.
  var NJT_ROUTE_LABEL_OVERRIDES = {
    "MNBTN": "MOBO",
  };

  // Transfer-point badges: a small icon next to the row's destination (or,
  // for LIRR, next to the destination that now lives in the train column —
  // see trainCol below) flagging that THIS train happens to stop somewhere
  // worth knowing about, same idea as the standalone LIRR/NJT boards' own
  // Jamaica/SEC/EWR notes. Each operator uses its own station-code system
  // (LIRR's stops carry "stopId", NJT and Amtrak carry "code"), so each
  // check reads off whichever field that operator's row.stations actually
  // has.
  var LIRR_JAMAICA_STOP_ID = "102"; // JFK AirTrain transfer
  var NJT_SEC_STOP_CODE = "38187"; // Secaucus Junction (upper level)
  var NJT_EWR_STOP_CODE = "37953"; // Newark Airport
  var AMTRAK_EWR_STOP_CODE = "EWR"; // Newark Airport, Amtrak's own code for it
  var BADGE_PLANE_SVG = '<svg width="9" height="9" viewBox="0 0 24 24" fill="#fff" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2.5 1.5V22l4-1 4 1v-1.5L13 19v-5.5z"/></svg>';
  function stationBadgesHTML(boardKey, row, reserveSlot) {
    if (!row.stations || !row.stations.length) return reserveSlot ? '<span class="c-badges"></span>' : "";
    var html = "";
    if (boardKey === "lirr") {
      var hasJamaica = row.stations.some(function (s) { return s.stopId === LIRR_JAMAICA_STOP_ID; });
      if (hasJamaica) html += '<span class="board-badge" title="Stops at Jamaica (JFK AirTrain)">' + BADGE_PLANE_SVG + '</span>';
    } else if (boardKey === "njt") {
      var hasSec = row.stations.some(function (s) { return s.code === NJT_SEC_STOP_CODE; });
      var hasEwr = row.stations.some(function (s) { return s.code === NJT_EWR_STOP_CODE; });
      if (hasSec) html += '<span class="board-badge" title="Stops at Secaucus Junction">S</span>';
      if (hasEwr) html += '<span class="board-badge" title="Stops at Newark Airport">' + BADGE_PLANE_SVG + '</span>';
    } else if (boardKey === "amtrak") {
      var hasEwrA = row.stations.some(function (s) { return s.code === AMTRAK_EWR_STOP_CODE; });
      if (hasEwrA) html += '<span class="board-badge" title="Stops at Newark Airport">' + BADGE_PLANE_SVG + '</span>';
    }
    if (html) return '<span class="c-badges">' + html + '</span>';
    return reserveSlot ? '<span class="c-badges"></span>' : "";
  }

  // All of a row's color logic, pulled out so the render loop can look
  // one row ahead (see boardRowHTML's nextRowBg) without duplicating
  // these rules — called twice per row (once to precompute the whole
  // visible list's colors, once from inside boardRowHTML itself) rather
  // than threading the whole rule set through as data.
  function rowColorsFor(boardKey, row) {
    var rowbg;
    if (boardKey === "amtrak") {
      rowbg = SERVICE_COLORS[row.serviceType] || SERVICE_COLORS.longdist;
    } else {
      rowbg = "#" + (row.color || "888888");
    }
    var rawHex = rowbg.replace("#", "").toLowerCase();
    var stdHex = standardizeLineColor(boardKey, rawHex);
    rowbg = "#" + stdHex;
    var rowfg = (isYellowish(stdHex) || DARK_TEXT_COLORS[stdHex]) ? "#121212" : "#ffffff";
    // Northeast Regional borrows its two direction colors from other
    // operators' own real line colors, so the two directions read apart
    // from each other at a glance: northbound gets NJT's North Jersey
    // Coast Line blue (the Long Branch line), southbound gets LIRR's Port
    // Jefferson Branch blue (the Huntington line). Acela is its own
    // distinct shade each way instead.
    if (boardKey === "amtrak" && row.direction === "north" && row.serviceType === "regional") {
      rowbg = "#03a3df";
    } else if (boardKey === "amtrak" && row.direction === "south" && row.serviceType === "regional") {
      rowbg = "#006ec7";
    } else if (boardKey === "amtrak" && row.direction === "north" && row.serviceType === "acela") {
      rowbg = "#a626aa";
    }
    return { bg: rowbg, fg: rowfg };
  }

  function boardRowHTML(boardKey, row, idx, kind, nextRowBg) {
    var status = rowStatus(row);
    var colors = rowColorsFor(boardKey, row);
    var rowbg = colors.bg, rowfg = colors.fg;
    // Two differently-colored rows already read apart from each other
    // with no line needed — only when this row and the one right below
    // it would otherwise be the exact same color (two same-line rows
    // back to back, same service/direction pair, etc.) does the boundary
    // between them actually vanish, so a separator only shows up there.
    var rowborder = (nextRowBg && nextRowBg.toLowerCase() === rowbg.toLowerCase())
      ? rowSeparatorFor(rowbg.replace("#", ""))
      : "none";
    var routeName = boardKey === "njt"
      ? (NJT_ROUTE_LABEL_OVERRIDES[row.routeShortName] || row.routeShortName || row.routeName)
      : row.routeName;
    // LIRR's own branch name is almost always the same word as the row's
    // destination (a Babylon-branch train is going to Babylon) — Port
    // Jefferson trains terminating at Huntington are the one common
    // exception, and even those read fine without the branch name right
    // next to it. So for LIRR only: train column becomes the
    // destination/origin itself (no number, no redundant route name), and
    // track — genuinely different information, not shown anywhere else on
    // this row — takes over the column that used to repeat that same
    // station name.
    var trainCol, toCol;
    if (boardKey === "lirr") {
      // Train number is back (dropped earlier since the branch name
      // duplicated the destination — the number itself never did), paired
      // with the destination instead of the route name. The plane badge
      // comes after the track number (not before) and the column is
      // right-aligned, so the badge itself is always the rightmost thing
      // here — a fixed position regardless of whether a track number (or
      // how wide one) precedes it.
      trainCol = '<span class="nm">' + esc(row.trainNum) + " " + esc(shortStopName(row.other)) + '</span>';
      toCol = (row.track ? esc(row.track) : "") + stationBadgesHTML(boardKey, row, true);
    } else {
      trainCol = '<span class="nm">' + esc(row.trainNum) + " " + esc(routeName) + '</span>';
      toCol = '<span class="nm">' + esc(shortStopName(row.other)) + '</span>' + stationBadgesHTML(boardKey, row);
    }
    return '<div class="board-row" data-board="' + boardKey + '" data-event="' + kind + '" data-idx="' + idx + '" style="--rowbg:' + rowbg + '; --rowfg:' + rowfg + '; --rowborder:' + rowborder + ';">' +
      '<span class="c-time">' + fmtBoardTime(row.schedMs) + '</span>' +
      '<span class="c-train">' + trainCol + '</span>' +
      '<span class="c-to">' + toCol + '</span>' +
      '<span class="c-status">' +
        (boardKey === "amtrak" && row.track ? '<span class="trk">Trk ' + esc(row.track) + '</span>' : '') +
        '<span class="status-text ' + status.cls + '">' + status.text + '</span>' +
      '</span>' +
      '</div>';
  }

  var BOARD_COLLAPSED_ROWS = 6;

  // Departures/Arrivals is a single switch for all three boards at once
  // now (see setGlobalView), so a board's own footer is just "More",
  // rendered only when this board actually has rows past the fold.
  function boardFootHTML(key, rows, expanded) {
    var moreHtml = rows.length > BOARD_COLLAPSED_ROWS
      ? '<button class="board-more" data-more-board="' + key + '">' +
        (expanded ? "Show fewer" : "More (" + (rows.length - BOARD_COLLAPSED_ROWS) + ")") + '</button>'
      : "";
    return '<div class="board-foot">' + moreHtml + '</div>';
  }

  function renderBoard(key) {
    var b = BOARDS[key];
    var kind = b.view;
    var rows = kind === "dep" ? b.departures : b.arrivals;
    var el = document.getElementById(key + "Body");
    if (!rows.length) {
      // Right after a (re)start the server hasn't finished its own first
      // live fetch yet — that's not the same fact as "nothing is running
      // right now" and saying so as if it were reads as broken rather than
      // just not caught up yet. The toggle still needs to render even with
      // zero rows, so the rider can switch to whichever direction does
      // have something, rather than this being a dead end.
      var emptyHtml = (key === "amtrak" && b.warming)
        ? '<div class="board-empty">Loading schedule&hellip;</div>'
        : (key === "njt" && !b.enabled)
        ? '<div class="board-empty">NJ Transit board not configured.</div>'
        : '<div class="board-empty">No ' + (kind === "dep" ? "departures" : "arrivals") + ' in this window.</div>';
      el.innerHTML = emptyHtml + boardFootHTML(key, rows, false);
      return;
    }
    var expanded = b.expanded[kind];
    var visible = expanded ? rows : rows.slice(0, BOARD_COLLAPSED_ROWS);
    var bgs = visible.map(function (r) { return rowColorsFor(key, r).bg; });
    var html = visible.map(function (r, i) { return boardRowHTML(key, r, i, kind, bgs[i + 1]); }).join("");
    el.innerHTML = html + boardFootHTML(key, rows, expanded);
  }

  function loadAmtrakBoard() {
    fetch("/api/penn-board?station=" + state.station).then(function (r) { return r.json(); }).then(function (d) {
      // the dropdown may have changed again while this request was in
      // flight — a late response for the station we've since navigated
      // away from would otherwise flash back over the one the user picked
      if (d.station !== state.station) return;
      BOARDS.amtrak.departures = d.departures || [];
      BOARDS.amtrak.arrivals = d.arrivals || [];
      BOARDS.amtrak.warming = !!d.warming;
      renderBoard("amtrak");
      if (openTrain && openTrain.board === "amtrak") reopenIfStillOpen();
    }).catch(function (e) {
      document.getElementById("amtrakBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
    });
  }

  function loadLirrBoard() {
    fetch("/api/lirr-penn-board").then(function (r) { return r.json(); }).then(function (d) {
      BOARDS.lirr.departures = d.departures || [];
      BOARDS.lirr.arrivals = d.arrivals || [];
      renderBoard("lirr");
      if (openTrain && openTrain.board === "lirr") reopenIfStillOpen();
    }).catch(function (e) {
      document.getElementById("lirrBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
    });
  }

  function loadNjtBoard() {
    fetch("/api/njt-board?station=${NJT_DEFAULT_STATION}").then(function (r) { return r.json(); }).then(function (d) {
      BOARDS.njt.enabled = !!d.enabled;
      if (!d.enabled) { renderBoard("njt"); return; }
      BOARDS.njt.departures = d.departures || [];
      BOARDS.njt.arrivals = d.arrivals || [];
      renderBoard("njt");
      if (openTrain && openTrain.board === "njt") reopenIfStillOpen();
    }).catch(function (e) {
      document.getElementById("njtBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
    });
  }

  // Departures/Arrivals is one switch for the whole page now, next to the
  // title — not a per-board control — so it flips all three boards' view
  // (and the title text) together in one tap.
  var boardTitleEl = document.getElementById("boardTitle");
  var globalViewToggleEl = document.getElementById("globalViewToggle");
  function setGlobalView(view) {
    BOARDS.amtrak.view = view;
    BOARDS.lirr.view = view;
    BOARDS.njt.view = view;
    boardTitleEl.textContent = "NY Penn " + (view === "dep" ? "Departures" : "Arrivals");
    globalViewToggleEl.textContent = view === "dep" ? "Arrivals" : "Departures";
    if (openTrain) closeTrain(); // the view switch can shift/remove the open row's index
    renderBoard("amtrak");
    renderBoard("lirr");
    renderBoard("njt");
  }
  globalViewToggleEl.addEventListener("click", function () {
    setGlobalView(BOARDS.amtrak.view === "dep" ? "arr" : "dep");
  });

  loadAmtrakBoard();
  loadLirrBoard();
  loadNjtBoard();
  setInterval(loadAmtrakBoard, 30000);
  setInterval(loadLirrBoard, 30000);
  setInterval(loadNjtBoard, 30000);

  // ---------- the detail sheet ----------

  var elSheet = document.getElementById("ttSheet");
  var elBody = document.getElementById("ttBody");
  var elTitle = document.getElementById("ttTitle");
  var elSub = document.getElementById("ttSub");
  var elPosition = document.getElementById("ttPosition");
  function setTtHead(titleHTML, subHTML, positionHTML) {
    elTitle.innerHTML = titleHTML;
    elSub.innerHTML = subHTML;
    elPosition.innerHTML = positionHTML || "";
  }
  // Detail-sheet header photo pools, one per operator — fetched once per
  // page load from Amtrak/njt/lirr folders beside this repo's bitcoin/
  // folder (see /api/<op>-photos); a file dropped in or removed there
  // takes effect on the next page load, no deploy needed. Empty until the
  // fetch resolves, which is fine — a sheet opened in that brief window
  // just shows no photo rather than waiting on it.
  var ttPhotoPools = { amtrak: [], njt: [], lirr: [] };
  Object.keys(ttPhotoPools).forEach(function (op) {
    fetch("/api/" + op + "-photos").then(function (r) { return r.json(); }).then(function (d) {
      ttPhotoPools[op] = (d && d.photos) || [];
    }).catch(function () {});
  });
  // The last few photos shown per operator, oldest first — excluded from
  // the next pick so reopening sheets back-to-back doesn't keep putting
  // the same one or two back up.
  var ttPhotoHistories = { amtrak: [], njt: [], lirr: [] };
  function pickTtPhoto(op) {
    var pool = ttPhotoPools[op];
    if (!pool.length) return null;
    var history = ttPhotoHistories[op];
    var avoid = history.slice(-Math.min(3, pool.length - 1));
    var candidates = pool.filter(function (p) { return avoid.indexOf(p) === -1; });
    if (!candidates.length) candidates = pool;
    var pick = candidates[Math.floor(Math.random() * candidates.length)];
    history.push(pick);
    if (history.length > 6) history.shift();
    return pick;
  }
  function applyTtHeaderPhoto(elHead, op) {
    var photo = pickTtPhoto(op);
    if (photo) {
      elHead.classList.add("has-photo");
      elHead.style.setProperty("--tt-photo", 'url("/' + op + '-photos/' + encodeURIComponent(photo) + '")');
    } else {
      elHead.classList.remove("has-photo");
      elHead.style.removeProperty("--tt-photo");
    }
  }
  var openTrain = null; // { event, idx } — kept so a live poll can re-render it
  var ttMap = null, ttMarker = null;
  // NJT/LIRR's own detail maps (below) share this same ttMap instance
  // rather than keeping a separate one each — only one detail sheet is
  // ever open at a time, so there's nothing to collide with. Keyed by
  // station index into whichever row's stations/stops array is currently
  // rendered; ttRouteColor is that row's own line color, used both to draw
  // and to restore a marker's un-selected look.
  var ttStopMarkers = {};
  var ttRouteColor = "#0039a6";
  // true only for the render that follows a fresh tap — reopenIfStillOpen()
  // re-renders the same sheet every board refresh, and re-animating the
  // zoom on each of those would yank the map out from under someone still
  // looking at it.
  var ttMapJustOpened = false;
  // The tight bounds (train + nearest few stations) the 3-second zoom-in
  // last settled on. A board refresh rebuilds #ttMap's whole DOM
  // (elBody.innerHTML), so the Leaflet instance can't just be left alone —
  // but the resulting view still starts wide again unless something puts
  // it back where the rider left it, which read as the map snapping back
  // out to the full route every refresh. Reset to null on a fresh open so
  // each newly-opened train still gets the full wide-then-tight sequence.
  var ttTightBounds = null;
  // Whether the rider has actually touched this map (pinch/scroll/drag/
  // double-tap) since it was opened. ttTightBounds alone isn't enough once
  // that's happened: it's still just the last AUTO-computed target, so
  // re-applying it on every board refresh was overriding whatever the rider
  // had deliberately zoomed or panned to moments earlier — the map would
  // sit still for a couple of seconds and then snap back under them. Once
  // this is true, a refresh restores the rider's own last view instead of
  // recomputing anything. Reset to false on a fresh open, same as the two
  // above.
  var ttUserAdjustedView = false;
  // Snapshots the view right before a refresh tears down and rebuilds
  // #ttMap's Leaflet instance — only once the rider has taken control of it
  // (see ttUserAdjustedView) — so it can be restored exactly afterward
  // instead of recomputed.
  function ttCaptureView() {
    if (!ttMap || !ttUserAdjustedView) return null;
    return { center: ttMap.getCenter(), zoom: ttMap.getZoom() };
  }
  // A genuine wheel/touch/mouse/double-click gesture on the map container is
  // unambiguous — unlike Leaflet's zoom/move events, which also fire for
  // this code's own programmatic fitBounds/setView calls — so this is what
  // actually flips ttUserAdjustedView, attached fresh to each new map
  // instance since the refresh cycle replaces the container element too.
  function ttWatchUserInteraction() {
    var el = ttMap.getContainer();
    var mark = function () { ttUserAdjustedView = true; };
    ["wheel", "touchstart", "mousedown", "dblclick"].forEach(function (evt) {
      el.addEventListener(evt, mark, { passive: true });
    });
  }
  // Full route in, then the train's own neighborhood — same few-stations
  // window every operator's map now zooms into 3 seconds after opening.
  // centerIdx is the index (within stops, not the raw station list some
  // callers filter it down from) of the stop nearest the train right now;
  // null/-1 falls back to the last stop (trip essentially finished).
  function tightBoundsAround(stops, centerIdx, livePt) {
    if (!stops.length) return null;
    var idx = centerIdx == null || centerIdx < 0 ? stops.length - 1 : Math.min(centerIdx, stops.length - 1);
    var lo = Math.max(0, idx - 2), hi = Math.min(stops.length - 1, idx + 2);
    var pts = [];
    for (var i = lo; i <= hi; i++) pts.push([stops[i].lat, stops[i].lon]);
    if (livePt) pts.push(livePt);
    return L.latLngBounds(pts);
  }
  // The midpoint of two bounds' corners — used for the "medium" zoom stage
  // that sits between a freshly-opened sheet's full-route view and the
  // train's own tight neighborhood, so the eye isn't asked to jump straight
  // from one extreme to the other in a single cut.
  function interpolateBounds(a, b, t) {
    var aSW = a.getSouthWest(), aNE = a.getNorthEast();
    var bSW = b.getSouthWest(), bNE = b.getNorthEast();
    return L.latLngBounds(
      [aSW.lat + (bSW.lat - aSW.lat) * t, aSW.lng + (bSW.lng - aSW.lng) * t],
      [aNE.lat + (bNE.lat - aNE.lat) * t, aNE.lng + (bNE.lng - aNE.lng) * t]
    );
  }
  function closeTrain() {
    elSheet.classList.remove("on");
    document.body.style.overflow = "";
    openTrain = null;
  }
  document.getElementById("ttClose").addEventListener("click", closeTrain);
  document.getElementById("ttScrim").addEventListener("click", closeTrain);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && elSheet.classList.contains("on")) closeTrain(); });

  function stopDelayMin(schedMs, actualMs) {
    if (schedMs == null || actualMs == null) return null;
    return Math.round((actualMs - schedMs) / 60000);
  }
  function deltaBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
    if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
    return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
  }
  // One stop's arrival/departure line: the actual (delay-adjusted) time wins
  // over scheduled whenever both exist, tagged with how late it ran; a stop
  // with only a schedule shows "est" instead of a delay badge.
  function stopTimeHTML(label, schedMs, actualMs) {
    var ms = actualMs != null ? actualMs : schedMs;
    if (ms == null) return "";
    return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + fmtBoardTime(ms) + '</span>' +
      (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(stopDelayMin(schedMs, actualMs)));
  }
  function statusBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
    if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
    return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
  }
  // "Departed"/"arrived" is a real state the plain on-time/late/very-late
  // tiers above have no room for — shown as its own plain badge instead of
  // forcing a delay figure that would otherwise look like still-in-progress.
  function rowStatusBadgeHTML(row, delayMin) {
    if (row.state === "departed" || row.state === "arrived") {
      return '<span class="train-status-badge gone">' + (row.state === "departed" ? "Departed" : "Arrived") + '</span>';
    }
    return statusBadgeHTML(delayMin);
  }
  // Same flat stop list (and the next-stop-in-green call-out) the live map
  // pages' own train-detail sheet already uses — no "show earlier stops"
  // toggle; timesHTMLFor(stop, i) supplies just the time portion, since
  // that's the one part that differs per operator (Amtrak/NJT have a
  // separate scheduled-vs-actual figure per stop; LIRR's real times
  // already have delay baked in, no schedule to compare against).
  function renderStopsList(stations, nextIdx, timesHTMLFor) {
    var stopsEl = document.getElementById("ttStops");
    if (!stopsEl) return;
    if (!stations || !stations.length) {
      stopsEl.innerHTML = '<div class="tt-empty">No station list available.</div>';
      return;
    }
    stopsEl.innerHTML = stations.map(function (s, i) {
      var isPast = nextIdx === -1 ? true : i < nextIdx;
      var isNext = i === nextIdx;
      var cls = (isPast ? " past" : "") + (isNext ? " next" : "");
      var timesHTML = timesHTMLFor(s, i);
      return '<div class="stop-item' + cls + '" data-stop-idx="' + i + '">' +
        '<div class="stop-row-top">' +
          '<span class="stop-name">' + esc(s.name) + '</span>' +
          (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
        '</div>' +
        '<div class="stop-times">' + (timesHTML || "&mdash;") + '</div>' +
      '</div>';
    }).join("");
  }

  // Auto-positions the sheet (map + stops share one scroll container) so
  // the next stop lands near the top of the visible area with its previous
  // couple of stops still showing above it, instead of opening scrolled to
  // the very top of the whole route.
  function scrollStopsIntoView(nextIdx) {
    var idx = nextIdx <= 0 ? 0 : Math.max(0, nextIdx - 2);
    var el = document.querySelector('#ttStops .stop-item[data-stop-idx="' + idx + '"]');
    if (el) setTimeout(function () { el.scrollIntoView({ block: "start" }); }, 0);
  }

  // Shared across all three operators' detail renderers — every station
  // shape (Amtrak, NJT, LIRR) carries arrMs/depMs, falling back to a
  // schedXxxMs when the live value isn't there yet (LIRR's never is, since
  // its rideStops already bake delay straight into arrMs/depMs and don't
  // keep a separate scheduled figure, so the fallback is simply unused).
  function stopBest(s) {
    var arr = s.arrMs != null ? s.arrMs : s.schedArrMs;
    var dep = s.depMs != null ? s.depMs : s.schedDepMs;
    return { arr: arr, dep: dep };
  }

  // Amtrak's own per-stop status ("Departed"/"Station"/"Enroute") is
  // authoritative when present — a train can keep sitting at a platform
  // well past its own estimated departure time (a growing real-world delay
  // that hasn't been folded into a new depMs estimate yet shows as "Station"
  // the whole time it's happening), which comparing timestamps to now alone
  // can't tell apart from having actually left. Falls back to the old
  // timestamp comparison only when a stop carries no status at all.
  function amtrakNextIdx(stations, now) {
    if (!stations || !stations.length) return -1;
    for (var ni = 0; ni < stations.length; ni++) {
      var s = stations[ni];
      var isLast = ni === stations.length - 1;
      if (isLast) {
        var arrived = s.status != null ? s.status !== "Enroute" : (function () {
          var b = stopBest(s);
          var ref = b.arr != null ? b.arr : b.dep;
          return ref != null && now >= ref;
        })();
        return arrived ? -1 : ni;
      }
      var stillHere = s.status != null ? s.status !== "Departed" : (function () {
        var b = stopBest(s);
        var ref = b.dep != null ? b.dep : b.arr;
        return ref == null || now < ref;
      })();
      if (stillHere) return ni;
    }
    return -1;
  }

  // The header's own color wedge carries the upcoming stop (same
  // "Next"/"Arrived" wording and meaning as the stop list just below it)
  // and current speed, replacing the old "Between X and Y" line — which
  // read as "Between NY Penn and NY Penn" for a train still at its
  // origin, since there's no real "between" until it's actually moving.
  // Shared by all three operators: only Amtrak's feed carries an actual
  // mph figure, so velocity/heading simply come in null for NJT/LIRR and
  // the speed line never appears for them.
  function wedgeInfoHTML(stations, nextIdx, velocity, heading) {
    if (!stations || !stations.length) return "";
    var atIdx = nextIdx === -1 ? stations.length - 1 : nextIdx;
    var tag = nextIdx === -1 ? "Arrived" : "Next";
    var html = '<div class="tt-wedge-next-tag">' + tag + '</div>' +
      '<div class="tt-wedge-next">' + esc(stations[atIdx].name) + '</div>';
    if (velocity != null) {
      html += '<div class="tt-wedge-speed">' + Math.round(velocity) + ' mph' + (heading ? ' ' + esc(heading) : '') + '</div>';
    }
    return html;
  }

  // Amtrak's own iconColor field turns out to be a timeliness indicator
  // (green-ish on time, orange/red the more delayed, dark otherwise) rather
  // than a stable route/brand color — using it for the map meant the
  // line's color reflected how late the train happened to be, not "this is
  // an Amtrak train", and was almost never actually red. The map uses
  // Amtrak's own brand red instead, always; the live position is picked out
  // in the app's existing yellow accent so it doesn't blend into the dots.
  var AMTRAK_LINE_COLOR = "#c60c30";
  var AMTRAK_LIVE_COLOR = "#f5c518";

  function renderAmtrakDetail(row) {
    var routeStops = (row.stations || []).filter(function (s) { return s.lat != null && s.lon != null; });
    var showMap = routeStops.length >= 2 || (row.lat != null && row.lon != null);

    // The first stop not yet actually departed is "next" — everything
    // before it is done, everything after is still ahead.
    var now = Date.now();
    var nextIdx = amtrakNextIdx(row.stations, now);
    var delayMin = stopDelayMin(row.schedMs, row.atMs);
    setTtHead(
      esc(row.trainNum) + " " + esc(row.routeName),
      rowStatusBadgeHTML(row, delayMin),
      ""
    );
    document.getElementById("ttWedgeInfo").innerHTML = wedgeInfoHTML(row.stations, nextIdx, row.velocity, row.heading);
    document.getElementById("ttMapWrap").innerHTML = showMap ? '<div id="ttMap"></div>' : "";
    elBody.innerHTML =
      (showMap ? "" : '<div class="tt-position">Route map not available for this train right now.</div>') +
      '<div class="tt-stops" id="ttStops"></div>';

    renderStopsList(row.stations, nextIdx, function (s) {
      return [stopTimeHTML("Arr", s.schedArrMs, s.arrMs), stopTimeHTML("Dep", s.schedDepMs, s.depMs)].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
    });

    if (showMap && window.L) {
      setTimeout(function () {
       try {
        var ttSavedView = ttCaptureView();
        if (ttMap) { ttMap.remove(); ttMap = null; }
        ttMap = L.map("ttMap", { zoomControl: false, attributionControl: false });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(ttMap);
        var livePt = (row.lat != null && row.lon != null) ? [row.lat, row.lon] : null;
        // nextIdx (set above) indexes row.stations; the map draws routeStops,
        // a lat/lon-having subset of the same list in the same order —
        // matched back up by station code rather than assumed to line up
        // position-for-position.
        var routeNextIdx = (nextIdx !== -1 && row.stations[nextIdx])
          ? routeStops.findIndex(function (s) { return s.code === row.stations[nextIdx].code; })
          : -1;
        var tightBounds = routeStops.length ? tightBoundsAround(routeStops, routeNextIdx, livePt) : null;

        if (routeStops.length >= 2) {
          var latlngs = routeStops.map(function (s) { return [s.lat, s.lon]; });
          // row.shape is Amtrak's own real rail alignment for this trip, when
          // we have it — the interpolated spline through just the stops
          // otherwise used cuts corners a real train never does, visibly off
          // to one side of the actual track on a curvy stretch, with the
          // live GPS dot sitting off the line instead of on it.
          var curvedLatlngs = (row.shape && row.shape.length >= 2) ? row.shape : smoothRoute(latlngs, 12);
          // A plain colored line/dot can vanish into OSM's pale basemap
          // depending on the route's own color, so everything gets a solid
          // white halo underneath — a wider white line, and a white disc
          // behind each dot — before the actual colored shape goes on top.
          // That keeps it visible regardless of what's under it on the map.
          L.polyline(curvedLatlngs, { color: "#ffffff", weight: 7, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
          L.polyline(curvedLatlngs, { color: AMTRAK_LINE_COLOR, weight: 4, opacity: 1, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
          var routeMarkers = routeStops.map(function (s, i) {
            L.circleMarker([s.lat, s.lon], { radius: 6, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
            var marker = L.circleMarker([s.lat, s.lon], { radius: 4.5, color: "#000", weight: 1.5, fillColor: AMTRAK_LINE_COLOR, fillOpacity: 1 }).addTo(ttMap);
            return { marker: marker, name: s.name, forceLabel: i === 0 || i === routeStops.length - 1 || s.code === state.station };
          });
          // Every stop labeled at once is unreadable the moment the route is
          // longer than a handful of stops and the map is zoomed out to fit
          // it — endpoints and Penn Station always keep their label,
          // everything else only keeps one once it's far enough away (in
          // screen pixels, not miles, so this redoes itself on every
          // zoom/pan) from the nearest label that's already showing.
          var MIN_LABEL_PX = 46;
          function declutterLabels() {
            var shown = [];
            // A station label sitting on top of the live train marker hides
            // the one thing on this map that actually moves — checked even
            // for endpoints/here-station labels that would otherwise always
            // force-show, since covering the train is never the right call.
            var livePt = (row.lat != null && row.lon != null) ? ttMap.latLngToContainerPoint([row.lat, row.lon]) : null;
            routeMarkers.forEach(function (rm) {
              rm.marker.unbindTooltip();
              var pt = ttMap.latLngToContainerPoint(rm.marker.getLatLng());
              var tooCloseToTrain = livePt && Math.hypot(pt.x - livePt.x, pt.y - livePt.y) < MIN_LABEL_PX;
              var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
              if (!tooCloseToTrain && (rm.forceLabel || !tooClose)) {
                shown.push(pt);
                rm.marker.bindTooltip(rm.name, { permanent: true, direction: "top", className: "tt-map-label", offset: [0, -4] });
              }
            });
          }
          ttMap.on("zoomend moveend", declutterLabels);
          ttWatchUserInteraction();
          // Recreated on every refresh, so without this it would land back on
          // the wide fit above every time — jump straight to whichever zoom
          // stage the reveal sequence last reached instead. Once the rider
          // has actually touched the map themselves, their own last view
          // wins over that recomputed target instead.
          var wideBounds = L.latLngBounds(latlngs);
          if (ttSavedView) {
            ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
          } else if (ttTightBounds) {
            ttMap.fitBounds(ttTightBounds, { padding: [32, 32] });
          } else {
            ttMap.fitBounds(wideBounds, { padding: [24, 24] });
          }
          declutterLabels();
        } else if (ttSavedView) {
          ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
        } else if (livePt) {
          ttMap.setView(livePt, 8);
        }

        // the train's own live GPS — bigger and higher-contrast than the
        // fixed route dots, so it reads as "the one that moves" at a glance.
        // When amtraker.com's own fix looked stale (way off the train's
        // schedule-timed position), the server substitutes an interpolated
        // estimate instead — labeled "Estimated" rather than "Live" so it's
        // never mistaken for a real fix, same convention NJT uses.
        if (livePt) {
          L.circleMarker(livePt, { radius: 13, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
          ttMarker = L.circleMarker(livePt, { radius: 9, color: "#000", weight: 2.5, fillColor: AMTRAK_LIVE_COLOR, fillOpacity: 1 })
            .bindTooltip(row.estimated ? "Estimated position" : "Live position", { direction: "top" })
            .addTo(ttMap);
        }

        // Whole route first, so it reads as a map before it reads as a
        // train — then a medium pull-in at 1s, then a tight one at 2s onto
        // the train's own neighborhood (its current position plus the
        // nearest few stations), where it then stays put: ttTightBounds
        // keeps every later refresh right there instead of recomputing the
        // wide fit, so the view never snaps back out on its own — only a
        // fresh close/reopen (or the rider's own touch) changes it from
        // here. Only on the tap that opened the sheet: a periodic
        // re-render of an already-open sheet must never yank the view out
        // from under someone still looking at it.
        if (ttMapJustOpened) {
          ttMapJustOpened = false;
          scrollStopsIntoView(nextIdx);
          if (tightBounds && routeStops.length >= 2) {
            var mapAtOpen = ttMap;
            var mediumBounds = interpolateBounds(wideBounds, tightBounds, 0.5);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(mediumBounds, { padding: [32, 32], duration: 1 });
            }, 1000);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(tightBounds, { padding: [32, 32], duration: 1 });
              ttTightBounds = tightBounds;
            }, 2000);
          }
        }
       } catch (e) {
        // Anything thrown anywhere above (bad shape data, a stale map
        // instance, whatever) used to abort this whole callback silently —
        // the sheet and stop list still looked fine, but the map (and with
        // it the wide->medium->tight zoom-in) just never appeared, with
        // nothing in the console to explain why. Logging it at least turns
        // "the auto-zoom randomly stopped working" into a diagnosable error.
        console.error("Train detail map failed to build:", e);
       }
      }, 0);
    } else if (ttMapJustOpened) {
      // No map to show first here, so nothing to wait on — but still only
      // on a fresh open, same rule as everywhere else: a periodic refresh
      // must never re-scroll out from under someone still reading.
      ttMapJustOpened = false;
      scrollStopsIntoView(nextIdx);
    }
  }

  // ---------- NJT / LIRR detail maps (simpler than Amtrak's: no live-GPS
  // wide->medium->tight zoom animation, no real rail-alignment shape — just
  // fit the route and let the rider tap a stop to zoom in on it) ----------

  var PENN_LIRR_STOP_ID = ${JSON.stringify(PENN_STOP_ID)};

  // Normal (unselected) dot style for a stop's map marker — pulled out so
  // both the initial render and focusStop()'s "reset everything else" pass
  // use the exact same rule for what "not selected" looks like.
  function ttMarkerDotStyle() {
    return { radius: 4.5, color: "#000", weight: 1.5, fillColor: ttRouteColor, fillOpacity: 1 };
  }

  // Tapping a stop — in the list or on the map — highlights it in both
  // places and zooms the map in on it, instead of leaving the two views
  // disconnected from each other. Shared by the NJT and LIRR detail maps
  // (Amtrak's own map, above, has its own live-GPS zoom choreography and
  // doesn't use this).
  function focusStop(i) {
    var rm = ttStopMarkers[i];
    if (!rm) return;
    Object.keys(ttStopMarkers).forEach(function (k) { ttStopMarkers[k].marker.setStyle(ttMarkerDotStyle()); });
    rm.marker.setStyle({ radius: 8, color: "#000", weight: 2.5, fillColor: "#facc15", fillOpacity: 1 });
    rm.marker.bringToFront();
    if (ttMap) ttMap.flyTo(rm.marker.getLatLng(), Math.max(ttMap.getZoom(), 14), { duration: 0.5 });
    document.querySelectorAll(".stop-item.selected").forEach(function (el) { el.classList.remove("selected"); });
    var rowEl = document.querySelector('.stop-item[data-stop-idx="' + i + '"]');
    if (rowEl) {
      rowEl.classList.add("selected");
      rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }

  // Builds the route map + stop markers shared by renderNjtDetail and
  // renderLirrDetail — "here" tags the row whose index should always keep
  // its label (the board's own reference station for NJT, or the Penn stop
  // for LIRR), "vehicle" is the train's live GPS when there is one, and
  // "centerIdx" (index into stations, same as nextIdx in the callers'
  // own stop lists) is the stop nearest the train right now — used for the
  // same full-route -> (3s) -> train's-neighborhood zoom Amtrak's map does.
  function renderOperatorRouteMap(stations, routeColor, hereCode, vehicle, centerIdx) {
    ttRouteColor = routeColor;
    var ttSavedView = ttCaptureView();
    if (ttMap) { ttMap.remove(); ttMap = null; }
    ttStopMarkers = {};
    ttMap = L.map("ttMap", { zoomControl: false, attributionControl: false });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(ttMap);
    var routeStops = stations.filter(function (s) { return s.lat != null && s.lon != null; });
    var latlngs = routeStops.map(function (s) { return [s.lat, s.lon]; });
    if (latlngs.length >= 2) {
      L.polyline(latlngs, { color: "#ffffff", weight: 7, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
      L.polyline(latlngs, { color: routeColor, weight: 4, opacity: 1, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
    }
    var routeMarkers = [];
    stations.forEach(function (s, i) {
      if (s.lat == null || s.lon == null) return;
      L.circleMarker([s.lat, s.lon], { radius: 6, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
      var marker = L.circleMarker([s.lat, s.lon], ttMarkerDotStyle()).bindPopup(esc(s.name)).addTo(ttMap);
      marker.on("click", function () { focusStop(i); });
      var rm = { marker: marker, name: s.name, forceLabel: i === 0 || i === stations.length - 1 || (hereCode != null && (s.code === hereCode || s.stopId === hereCode)) };
      routeMarkers.push(rm);
      ttStopMarkers[i] = rm;
    });
    var MIN_LABEL_PX = 46;
    function declutterLabels() {
      var shown = [];
      routeMarkers.forEach(function (rm) {
        rm.marker.unbindTooltip();
        var pt = ttMap.latLngToContainerPoint(rm.marker.getLatLng());
        var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
        if (rm.forceLabel || !tooClose) {
          shown.push(pt);
          rm.marker.bindTooltip(rm.name, { permanent: true, direction: "top", className: "tt-map-label", offset: [0, -4] });
        }
      });
    }
    var livePt = vehicle ? [vehicle.lat, vehicle.lon] : null;
    // centerIdx indexes the unfiltered stations array — matched back up
    // to its position in routeStops (the lat/lon-having subset actually
    // drawn) by station identity rather than assumed position-for-position.
    var centerStation = (centerIdx != null && centerIdx >= 0) ? stations[centerIdx] : null;
    var routeCenterIdx = centerStation
      ? routeStops.findIndex(function (s) { return (s.code != null && s.code === centerStation.code) || (s.stopId != null && s.stopId === centerStation.stopId); })
      : -1;
    var tightBounds = routeStops.length ? tightBoundsAround(routeStops, routeCenterIdx, livePt) : null;
    var wideBounds = latlngs.length >= 2 ? L.latLngBounds(latlngs) : null;
    if (latlngs.length >= 2) {
      ttMap.on("zoomend moveend", declutterLabels);
      ttWatchUserInteraction();
      if (ttSavedView) {
        ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
      } else if (ttTightBounds) {
        ttMap.fitBounds(ttTightBounds, { padding: [32, 32] });
      } else {
        ttMap.fitBounds(wideBounds, { padding: [24, 24] });
      }
      declutterLabels();
    } else if (ttSavedView) {
      ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
    } else if (livePt) {
      ttMap.setView(livePt, 11);
    }
    if (vehicle) {
      L.circleMarker(livePt, { radius: 13, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
      L.circleMarker(livePt, { radius: 9, color: "#000", weight: 2.5, fillColor: "#f5c518", fillOpacity: 1 })
        .bindTooltip(vehicle.estimated ? "Estimated position" : "Live position", { direction: "top" }).addTo(ttMap);
    }
    setTimeout(function () { if (ttMap) ttMap.invalidateSize(); }, 60);

    // Same choreography as Amtrak's own map: whole route first, then a
    // medium pull-in at 1s, then a tight one at 2s onto the train's own
    // neighborhood — where it then stays put, since ttTightBounds keeps
    // every later refresh right there instead of recomputing the wide fit.
    // Only on the tap that opened the sheet — a periodic board refresh
    // re-rendering an already-open sheet must never yank the view.
    if (ttMapJustOpened) {
      ttMapJustOpened = false;
      scrollStopsIntoView(centerIdx);
      if (tightBounds && wideBounds) {
        var mapAtOpen = ttMap;
        var mediumBounds = interpolateBounds(wideBounds, tightBounds, 0.5);
        setTimeout(function () {
          if (ttMap !== mapAtOpen) return;
          ttMap.flyToBounds(mediumBounds, { padding: [32, 32], duration: 1 });
        }, 1000);
        setTimeout(function () {
          if (ttMap !== mapAtOpen) return;
          ttMap.flyToBounds(tightBounds, { padding: [32, 32], duration: 1 });
          ttTightBounds = tightBounds;
        }, 2000);
      }
    }
  }

  function renderNjtDetail(row) {
    var routeStops = (row.stations || []).filter(function (s) { return s.lat != null && s.lon != null; });
    var hasVehicle = row.vehicle && row.vehicle.lat != null && row.vehicle.lon != null;
    var showMap = routeStops.length >= 2 || hasVehicle;

    var now = Date.now();
    var nextIdx = -1;
    if (row.stations && row.stations.length) {
      for (var ni = 0; ni < row.stations.length; ni++) {
        var best = stopBest(row.stations[ni]);
        var ref = best.arr != null ? best.arr : best.dep;
        if (ref == null || now < ref) { nextIdx = ni; break; }
      }
    }
    var delayMin = stopDelayMin(row.schedMs, row.atMs);
    setTtHead(
      esc(row.trainNum) + " " + esc(row.routeName),
      "NJ Transit " + rowStatusBadgeHTML(row, delayMin),
      ""
    );
    document.getElementById("ttWedgeInfo").innerHTML = wedgeInfoHTML(row.stations, nextIdx, null, null);
    document.getElementById("ttMapWrap").innerHTML = showMap ? '<div id="ttMap"></div>' : "";
    elBody.innerHTML = '<div class="tt-stops" id="ttStops"></div>';

    renderStopsList(row.stations, nextIdx, function (s) {
      return [stopTimeHTML("Arr", s.schedArrMs, s.arrMs), stopTimeHTML("Dep", s.schedDepMs, s.depMs)].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
    });

    if (!showMap || !window.L) {
      if (ttMapJustOpened) { ttMapJustOpened = false; scrollStopsIntoView(nextIdx); }
      return;
    }
    setTimeout(function () {
      try {
        renderOperatorRouteMap(row.stations, "#" + standardizeLineColor("njt", row.color || "0039a6"), "${NJT_DEFAULT_STATION}", hasVehicle ? row.vehicle : null, nextIdx);
      } catch (e) {
        console.error("NJT train detail map failed to build:", e);
      }
    }, 0);
  }

  function renderLirrDetail(row) {
    var routeStops = (row.stations || []).filter(function (s) { return s.lat != null && s.lon != null; });
    var hasVehicle = row.vehicle && row.vehicle.lat != null && row.vehicle.lon != null;
    var showMap = routeStops.length >= 2 || hasVehicle;

    // LIRR's own stop list has no separate scheduled-vs-actual figure (its
    // arrMs/depMs already have delay baked in) — stopTimeHTML already
    // degrades gracefully to a plain time with no delay badge when the
    // scheduled figure it's compared against isn't there.
    var now = Date.now();
    var nextIdx = -1;
    if (row.stations && row.stations.length) {
      for (var ni = 0; ni < row.stations.length; ni++) {
        var s0 = row.stations[ni];
        var ref = s0.arrMs != null ? s0.arrMs : s0.depMs;
        if (ref == null || now < ref) { nextIdx = ni; break; }
      }
    }
    var delayMin = stopDelayMin(row.schedMs, row.atMs);
    setTtHead(
      esc(row.trainNum) + " " + esc(row.routeName),
      "LIRR " + rowStatusBadgeHTML(row, delayMin),
      ""
    );
    document.getElementById("ttWedgeInfo").innerHTML = wedgeInfoHTML(row.stations, nextIdx, null, null);
    document.getElementById("ttMapWrap").innerHTML = showMap ? '<div id="ttMap"></div>' : "";
    elBody.innerHTML = '<div class="tt-stops" id="ttStops"></div>';

    renderStopsList(row.stations, nextIdx, function (s) {
      return [stopTimeHTML("Arr", s.schedArrMs, s.arrMs), stopTimeHTML("Dep", s.schedDepMs, s.depMs)].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
    });

    if (!showMap || !window.L) {
      if (ttMapJustOpened) { ttMapJustOpened = false; scrollStopsIntoView(nextIdx); }
      return;
    }
    setTimeout(function () {
      try {
        renderOperatorRouteMap(row.stations, "#" + standardizeLineColor("lirr", row.color || "6a6a6a"), PENN_LIRR_STOP_ID, hasVehicle ? row.vehicle : null, nextIdx);
      } catch (e) {
        console.error("LIRR train detail map failed to build:", e);
      }
    }, 0);
  }

  // Which detail renderer a row needs — all three now get the same full
  // route -> (3s) -> train's neighborhood zoom choreography
  // (ttMapJustOpened/ttTightBounds). Dispatched by which board the row
  // came from, not a per-row operator field — each board only ever holds
  // rows from its own one system.
  function renderDetailForBoard(board, row) {
    var accent = rowAccentColors(board, row);
    var elHead = document.getElementById("ttHead");
    elHead.style.setProperty("--tt-accent", accent.bg);
    elHead.style.setProperty("--tt-head-fg", accent.fg);
    // A live board refresh re-renders whichever sheet is already open
    // through this same path, so the photo is only (re)picked on a
    // genuinely fresh tap — ttMapJustOpened is already exactly that
    // signal, set in openDetail and still true the first time this runs.
    // Picking again on every refresh would reshuffle the photo out from
    // under someone mid-read.
    if (board === "njt") {
      if (ttMapJustOpened) applyTtHeaderPhoto(elHead, "njt");
      renderNjtDetail(row);
    } else if (board === "lirr") {
      if (ttMapJustOpened) applyTtHeaderPhoto(elHead, "lirr");
      renderLirrDetail(row);
    } else {
      if (ttMapJustOpened) applyTtHeaderPhoto(elHead, "amtrak");
      renderAmtrakDetail(row);
    }
  }

  function openDetail(board, event, idx) {
    openTrain = { board: board, event: event, idx: idx };
    elSheet.classList.add("on");
    document.body.style.overflow = "hidden";
    ttMapJustOpened = true;
    ttTightBounds = null;
    ttUserAdjustedView = false;
    var list = event === "dep" ? BOARDS[board].departures : BOARDS[board].arrivals;
    var row = list[idx];
    if (row) renderDetailForBoard(board, row);
  }

  function reopenIfStillOpen() {
    if (!openTrain) return;
    var list = openTrain.event === "dep" ? BOARDS[openTrain.board].departures : BOARDS[openTrain.board].arrivals;
    if (openTrain.idx < list.length) renderDetailForBoard(openTrain.board, list[openTrain.idx]);
    else closeTrain(); // the train aged off the board while the sheet was open
  }

  document.addEventListener("click", function (e) {
    var more = e.target.closest("[data-more-board]");
    if (more) {
      var mkey = more.getAttribute("data-more-board");
      var mkind = BOARDS[mkey].view;
      BOARDS[mkey].expanded[mkind] = !BOARDS[mkey].expanded[mkind];
      renderBoard(mkey);
      return;
    }
    // #ttStops gets replaced wholesale (elBody.innerHTML) every time a train
    // is opened or re-rendered, so a listener attached directly to it would
    // die the moment that happens — delegating from document instead, same
    // fix as every other "list gets rebuilt under you" spot in this app.
    // Amtrak's own stop rows don't carry a ttStopMarkers entry (no tap-to-
    // zoom there, see renderAmtrakDetail), so this is a no-op for them.
    var stopRow = e.target.closest(".stop-item");
    if (stopRow) {
      var stopIdx = stopRow.getAttribute("data-stop-idx");
      if (stopIdx != null) focusStop(+stopIdx);
      return;
    }
    // .board-body's innerHTML gets replaced wholesale on every refresh, so
    // this has to be delegated too — same reasoning as every other row
    // list in this app.
    var row = e.target.closest(".board-row");
    if (!row) return;
    openDetail(row.getAttribute("data-board"), row.getAttribute("data-event"), +row.getAttribute("data-idx"));
  });
})();
</script>
</body>
</html>`;

// Standalone Amtrak-only departures/arrivals board — same two-stacked-
// cards shell as njtBoardPage below, but wired to /api/penn-board and
// carrying over the combined /trains page's Amtrak-specific rendering
// (SERVICE_COLORS row tinting, circular transfer badges, and the full
// live-GPS wide->medium->tight detail-sheet map). The station dropdown
// is real here (Philadelphia/Washington/NY Penn) — on the combined page
// it's day-to-day always Penn, so that page never grew a UI control for it.
const amtrakBoardPage = `<!DOCTYPE html>
<html lang="en">
<head>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>Amtrak Departures</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
  --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66; --green: #22c55e; --yellow: #f5c518; --red: #ef4444;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; overflow-x: hidden; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 32px; }

.tp-topbar { display: flex; align-items: center; gap: 10px; padding: 4px 2px 6px; }
.tp-back {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; align-items: center; justify-content: center; font-size: 16px; text-decoration: none;
}
.tp-back:active { background: var(--panel); }
/* The hero train slides in from off the right edge at its full size —
   backwards fill-mode so it sits at its 0% frame (off right) for the
   instant before paint instead of flashing into place at x=0 first. */
@keyframes heroSlideIn {
  from { transform: translateX(120%); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}
/* The skyline is a full-bleed layer behind the train — breaks out of
   #app's own max-width to span the whole viewport (left:50% + 100vw +
   translateX(-50%) is the usual trick for that), tiled sideways so it
   keeps going past both edges of the screen rather than stretching one
   copy of the art. html/body's own overflow-x:hidden (added above) is
   what keeps that 100vw layer, and the train's slide-in overshoot, from
   opening a horizontal scrollbar. Which of the three skylines (day/
   golden-hour/night) is showing is swapped in by the script further
   down, based on NYC's real sunrise/sunset for today; the url() here is
   just the pre-JS fallback. */
.tp-hero { padding: 6px 2px 14px; }
/* A dedicated frame, sized to the train art's own aspect ratio, so the
   skyline (which fills it exactly) and the train (bottom-anchored inside
   it, see below) have a shared height to measure "bottom" against. */
.tp-hero-frame { position: relative; aspect-ratio: 2172 / 724; }
.tp-hero-skyline {
  position: absolute; top: 0; bottom: 0; left: 50%; width: 100vw; transform: translateX(-50%);
  background-image: url("/amtrakskyline.jpg?v=${logoVersion("amtrakskyline.jpg")}");
  background-repeat: repeat-x; background-position: center; background-size: auto 100%;
  z-index: 0;
}
.tp-hero-img {
  position: absolute; z-index: 1; left: 0; right: 0; bottom: -8px;
  display: block; width: 100%; height: auto;
  animation: heroSlideIn 1.3s cubic-bezier(0.16, 1, 0.3, 1) backwards;
}
.tp-navrow { display: flex; gap: 8px; padding: 0 2px 14px; }
.tp-nav-link {
  background: var(--panel2); color: var(--yellow); border: 1px solid var(--border);
  border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 800; text-decoration: none;
}
.tp-nav-link:active { background: var(--panel); }

/* No overflow:hidden here (unlike the other board pages) — the station
   dropdown hanging off the Departures title needs to paint past this
   card's own edge. The rounding it would otherwise have clipped in is
   applied directly to the header/footer strips instead. */
.board-card {
  background: #050914; border: 1px solid var(--border); border-radius: 14px;
  margin-bottom: 14px;
}
.board-hdr {
  background: linear-gradient(180deg, #d4d5d7 0%, #b0b3b8 55%, #989ba1 100%);
  display: flex; align-items: baseline; justify-content: space-between;
  padding: 10px 14px 6px; border-radius: 14px 14px 0 0; position: relative;
}
.board-title { font-size: 19px; font-weight: 900; color: #14265c; letter-spacing: -0.3px; }
/* The Departures title doubles as the station picker now — reset to look
   like the plain title above, plus a caret, rather than a native control. */
.board-title-select {
  background: none; border: none; padding: 0; font-family: inherit; cursor: pointer;
  display: inline-flex; align-items: center; gap: 5px;
}
.board-title-select .caret {
  width: 10px; height: 10px; flex-shrink: 0; transition: transform 0.15s;
  fill: #14265c;
}
.board-title-select[aria-expanded="true"] .caret { transform: rotate(180deg); }
.station-menu {
  position: absolute; top: 100%; left: 14px; margin-top: 4px;
  background: var(--panel2); border: 1px solid var(--border); border-radius: 10px;
  min-width: 170px; overflow: hidden; z-index: 5;
  box-shadow: 0 10px 28px rgba(0,0,0,0.55);
  display: none;
}
.station-menu.open { display: block; }
.station-menu-item {
  display: block; width: 100%; text-align: left; background: none; border: none;
  border-bottom: 1px solid var(--border); color: var(--text1);
  font-family: inherit; font-size: 13px; font-weight: 700; padding: 10px 14px; cursor: pointer;
}
.station-menu-item:last-child { border-bottom: none; }
.station-menu-item:active { background: var(--panel); }
.station-menu-item.active { color: var(--yellow); }
.board-clock { font-size: 13px; font-weight: 700; color: #14265c; font-variant-numeric: tabular-nums; }
.board-cols {
  background: linear-gradient(180deg, #989ba1, #868991);
  display: flex; align-items: center; gap: 8px;
  padding: 3px 14px 3px 20px; font-size: 8px; font-weight: 800; letter-spacing: 0.6px;
  text-transform: uppercase; color: #394257;
}
.board-body { display: flex; flex-direction: column; }
/* Amtrak's own color field is a timeliness indicator, not a brand color
   (see the AMTRAK_LINE_COLOR note further down) — rows are tinted by the
   small fixed SERVICE_COLORS palette (service type) instead of a per-route
   GTFS color, same approach the combined /trains page already uses. */
.board-row {
  display: flex; align-items: center; gap: 6px; position: relative;
  background: var(--rowbg, #273670); color: var(--rowfg, #fff); padding: 5px 14px;
  border-bottom: var(--rowborder, none); font-weight: 700; font-size: 11px;
  text-align: left;
}
.board-row:last-child { border-bottom: none; }
.board-row:active { filter: brightness(1.18); }
.c-time { width: 44px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.c-train { flex: 1.2; min-width: 0; }
.c-train .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
/* Its own fixed-width slot between train and destination, always present
   (empty when a row has no badge) — living inline inside .c-to used to
   force a second line under the destination any time a badge showed up,
   making that one row taller than every other row around it. */
.c-badge-col { width: 16px; flex-shrink: 0; display: flex; align-items: center; justify-content: center; }
.c-to { flex: 1; min-width: 0; font-weight: 600; }
.c-to-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
/* Circular badge, matching the combined /trains page's own style (not
   NJT's square pill) — this page shares its CSS/JS lineage with that one. */
.board-badge {
  display: inline-flex; align-items: center; justify-content: center;
  width: 12px; height: 12px; border-radius: 50%;
  background: rgba(0,0,0,0.4); color: #fff; font-size: 7.5px; font-weight: 800; line-height: 1;
  position: relative; top: 2px;
}
/* Track used to ride along under the time (like NJT's board still does),
   but a real line color behind it meant the muted gray only ever read
   well against navy — never against Keystone's yellow or a delayed row's
   dark pill. The status column has the room to spare and stays legible
   regardless of row color, so track moved there instead, left of the
   right-aligned status text rather than competing with it. */
.c-status { width: 88px; flex-shrink: 0; font-size: 9.5px; display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
.c-status .trk { font-weight: 800; color: #fff; white-space: nowrap; flex-shrink: 0; }
.c-status .status-text.delayed {
  color: var(--yellow); font-weight: 800; display: inline-block;
  background: rgba(0,0,0,0.5); border-radius: 6px; padding: 2px 5px; line-height: 1.2;
}
.c-status .status-text.gone { opacity: 0.75; font-style: italic; }
.board-empty { background: #0d1226; color: var(--text3); text-align: center; padding: 22px 0; font-size: 12px; font-style: italic; }
.board-ftr {
  background: linear-gradient(180deg, #868991, #767a7f);
  color: #e4e5e7; display: flex; align-items: center; justify-content: space-between;
  padding: 5px 14px; font-size: 10px; letter-spacing: 0.4px;
  border-radius: 0 0 14px 14px;
}
/* Lives in the footer now, bottom-left, rather than as its own full-width
   navy bar under the rows. */
.board-more {
  background: rgba(0,0,0,0.3); color: #fff; border: none; border-radius: 6px;
  padding: 4px 10px; font-size: 9.5px; font-weight: 800; letter-spacing: 0.4px;
  display: none;
}
.board-more:active { background: rgba(0,0,0,0.45); }

.tt-sheet { position: fixed; inset: 0; z-index: 60; display: none; }
.tt-sheet.on { display: block; }
.tt-scrim { position: absolute; inset: 0; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
/* position:sticky turned out not to be worth chasing on iOS Safari — a
   transform on this panel's own open animation was one way to break it
   (fixed by animating margin-top instead, below), but sticky positioning
   inside a scrolling container that ALSO does the rounded-corner overflow
   clipping has further long-standing WebKit bugs independent of that, and
   it kept coming back. Laid out as a flex column instead, the same fix
   LIRR's own detail overlay already used successfully: the header is a
   non-scrolling flex item (see .tt-head's flex-shrink below), and only
   .tt-body scrolls — nothing "sticks", so there's nothing for Safari to
   get wrong. */
.tt-panel {
  position: absolute; left: 0; right: 0; bottom: 0; top: 60px;
  background: var(--bg);
  border-radius: 18px 18px 0 0; overflow: hidden;
  display: flex; flex-direction: column;
  animation: ttUp 0.24s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes ttUp { from { margin-top: 26px; opacity: 0; } to { margin-top: 0; opacity: 1; } }
/* A flat wash of the line's own color across the whole bar just reads as
   a colored rectangle — real train livery almost never works that way,
   it's a dark body with an angled accent stripe. Same idea here: a dark
   "coach" base with the line color as a diagonal stripe tucked into one
   corner (a sheen overlay keeps it from looking like a flat cutout), plus
   a small glowing signal-light dot keying the title text to that same
   color — so it's still unmistakably "this line" at a glance, just as an
   accent rather than a backdrop the text has to fight for contrast with. */
/* flex-shrink: 0 — a fixed, non-scrolling flex item in .tt-panel's column
   layout, so the stop list's own auto-scroll-into-view (bringing the next
   stop near the top) only ever scrolls .tt-body next to it. The header
   simply isn't part of the scrolling content, so there's no way for it to
   end up carried off-screen the way a merely-relative (or, it turns out,
   even a sticky) header could. */
.tt-head {
  background: linear-gradient(165deg, #11141f 0%, #1a2033 60%, #11141f 100%);
  border-radius: 18px 18px 0 0;
  padding: 8px 16px 38px;
  flex-shrink: 0;
  position: relative;
  overflow: hidden;
}
.tt-head::before {
  content: ""; position: absolute; inset: 0;
  background: var(--tt-accent, var(--panel2));
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
}
.tt-head::after {
  content: ""; position: absolute; inset: 0;
  background: linear-gradient(115deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 38%);
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
  mix-blend-mode: overlay;
}
/* Amtrak-only: a header photo picked client-side from the Amtrak/
   photo pool sits as the element's own (lowest) background layer, with
   a left-to-right darkening wash baked into the same layer stack so the
   title/subtitle text (both already z-index:1 with their own
   text-shadow) stays legible regardless of the photo's own brightness.
   --tt-photo is only ever set alongside this class, by the same code
   that picks the photo, so the two never disagree. */
.tt-head.has-photo {
  background-image:
    linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
    var(--tt-photo);
  background-size: cover;
  background-position: center;
}
.tt-grip { width: 34px; height: 4px; border-radius: 3px; background: rgba(255,255,255,0.22); margin: 0 auto 10px; position: relative; z-index: 1; }
.tt-close {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  width: 30px; height: 30px; border-radius: 50%;
  border: none; background: rgba(0,0,0,0.35); color: #fff;
  font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.tt-close:active { background: rgba(0,0,0,0.5); }
.tt-body { padding: 14px 16px 28px; flex: 1; min-height: 0; overflow-y: auto; }
.tt-title {
  font-size: 17px; font-weight: 800; padding-right: 30px; color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,0.5); position: relative; z-index: 1;
}
.tt-title::before {
  content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 3px;
  background: var(--tt-accent, var(--yellow)); margin-right: 7px; vertical-align: 1px;
  animation: ttSignalPulse 2.4s ease-in-out infinite;
}
@keyframes ttSignalPulse {
  0%, 100% { box-shadow: 0 0 5px 0px var(--tt-accent, transparent); }
  50% { box-shadow: 0 0 9px 3px var(--tt-accent, transparent); }
}
.tt-sub {
  font-size: 12px; color: rgba(255,255,255,0.8); opacity: 0.85; margin-top: 2px;
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  position: relative; z-index: 1; text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; opacity: 1; }
.train-status-badge.ontime { background: rgba(34,197,94,0.22); color: #d7ffe8; }
.train-status-badge.late { background: rgba(245,197,24,0.25); color: #fff6d6; }
.train-status-badge.verylate { background: #ef4444; color: #fff; }
.train-status-badge.gone { background: rgba(255,255,255,0.12); color: #fff; opacity: 0.75; font-style: italic; text-transform: none; }
.train-detail-position {
  font-size: 12px; color: #fff; font-weight: 600; margin-top: 8px;
  background: rgba(0,0,0,0.3); border-radius: 8px; padding: 6px 10px;
  position: relative; z-index: 1;
}
.train-detail-position:empty { display: none; }
.train-detail-position b { color: #fff; }
/* The Amtrak sheets no longer show a "Between X and Y" position line here
   at all — the upcoming stop and speed move up into the header's own
   color wedge instead (see .tt-wedge-info), so #ttPosition stays empty
   and hidden for them; NJT/LIRR still use this element as before. */
.tt-wedge-info {
  position: absolute; right: 14px; bottom: 12px; z-index: 1;
  max-width: 60%;
  text-align: right; color: var(--tt-head-fg, #fff);
}
.tt-wedge-next-tag {
  font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
  color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-next {
  display: inline-block;
  font-size: 9px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; margin-top: 4px;
  background: rgba(0,0,0,0.3); border-radius: 4px; padding: 2px 8px;
  overflow-wrap: break-word;
  text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-speed {
  font-size: 11px; font-weight: 700; opacity: 0.9; margin-top: 4px;
  text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.tt-position {
  margin-top: 12px; background: var(--panel2); border: 1px solid var(--border);
  border-radius: 10px; padding: 9px 12px; font-size: 12.5px; color: var(--text1);
}
.tt-map-wrap { flex-shrink: 0; padding: 0 16px; }
.tt-map-wrap:empty { padding: 0; }
#ttMap { height: 260px; border-radius: 12px; margin-top: 12px; background: var(--panel2); }
.tt-map-label {
  background: rgba(11,11,13,0.85); color: #fff; border: none; border-radius: 4px;
  padding: 1px 5px; font-size: 9px; font-weight: 700; box-shadow: none;
}
.tt-map-label::before { display: none; }
.tt-stops { padding-top: 4px; }
.stop-item { padding: 6px 16px; border-bottom: 1px solid var(--border); cursor: pointer; }
.stop-item:last-child { border-bottom: none; }
.stop-item.past { opacity: 0.55; }
.stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
.stop-item.next { background: rgba(34,197,94,0.12); border-left: 3px solid var(--green); padding-left: 13px; }
.stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
.stop-status.next { color: var(--green); }
.stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
.stt-label { color: var(--text3); font-weight: 600; }
.stt-time { color: var(--text1); font-weight: 800; }
.stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
.stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
.stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
.stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
.stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
.tt-empty { text-align: center; color: var(--text3); font-size: 12px; font-style: italic; padding: 16px 0; }
</style>
</head>
<body>
<div id="app">

  <div class="tp-topbar">
    <a class="tp-back" href="/trains" aria-label="Back to the train board">&larr;</a>
  </div>
  <div class="tp-hero">
    <div class="tp-hero-frame">
      <div class="tp-hero-skyline" id="heroSkyline" aria-hidden="true"></div>
      <img class="tp-hero-img" id="heroTrainImg" alt="Amtrak">
    </div>
  </div>
  <div class="tp-navrow">
    <a class="tp-nav-link" href="/amtrak-nec-map">NEC Map</a>
  </div>

  <div class="board-card">
    <div class="board-hdr">
      <button class="board-title board-title-select" id="depTitleBtn" aria-haspopup="listbox" aria-expanded="false">
        <span id="depTitleText">Departures</span>
        <svg class="caret" viewBox="0 0 16 16"><path d="M3 5l5 6 5-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
      <span class="board-clock" id="depClock">&mdash;</span>
      <div class="station-menu" id="stationMenu" role="listbox" aria-label="Reference station">
        ${Object.keys(AMTRAK_BOARD_STATIONS).map((code) =>
          `<button type="button" class="station-menu-item" role="option" data-station="${code}">${AMTRAK_BOARD_STATIONS[code]}</button>`
        ).join("")}
      </div>
    </div>
    <div class="board-cols"><span class="c-time">Time</span><span class="c-train">No. Train</span><span class="c-badge-col"></span><span class="c-to">To</span><span class="c-status">Status</span></div>
    <div class="board-body" id="depBody"><div class="board-empty">Loading&hellip;</div></div>
    <div class="board-ftr">
      <button class="board-more" data-more="dep">More</button>
      <span id="depDate">&mdash;</span>
    </div>
  </div>

  <div class="board-card">
    <div class="board-hdr"><span class="board-title">Arrivals</span><span class="board-clock" id="arrClock">&mdash;</span></div>
    <div class="board-cols"><span class="c-time">Time</span><span class="c-train">No. Train</span><span class="c-badge-col"></span><span class="c-to">From</span><span class="c-status">Status</span></div>
    <div class="board-body" id="arrBody"><div class="board-empty">Loading&hellip;</div></div>
    <div class="board-ftr">
      <button class="board-more" data-more="arr">More</button>
      <span id="arrDate">&mdash;</span>
    </div>
  </div>

</div>

<div class="tt-sheet" id="ttSheet" role="dialog" aria-modal="true" aria-label="Train details">
  <div class="tt-scrim" id="ttScrim"></div>
  <div class="tt-panel">
    <div class="tt-head" id="ttHead">
      <div class="tt-grip"></div>
      <button class="tt-close" id="ttClose" aria-label="Close">&times;</button>
      <div class="tt-wedge-info" id="ttWedgeInfo"></div>
      <div class="tt-title" id="ttTitle"></div>
      <div class="tt-sub" id="ttSub"></div>
      <div class="train-detail-position" id="ttPosition"></div>
    </div>
    <div class="tt-map-wrap" id="ttMapWrap"></div>
    <div class="tt-body" id="ttBody"></div>
  </div>
</div>

<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
(function () {
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"\\u0027]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\\u0027": "&#39;" }[c];
    });
  }
  function fmtBoardTime(ms) {
    if (ms == null) return "\\u2014";
    var s = new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
    if (s.slice(0, 3) === "24:") s = "00:" + s.slice(3);
    return s;
  }

  // Back to just the original hero sprite, always — the alternate didn't
  // stick.
  document.getElementById("heroTrainImg").src = "/amtrakherotrain.png?v=${logoVersion("amtrakherotrain.png")}";

  // Catmull-Rom spline through the real station points, same as the
  // combined /trains page's own smoothRoute — a real rail line eases into
  // a curve instead of a jointed chain of straight-line segments.
  function smoothRoute(points, segmentsPerLeg) {
    if (points.length < 3) return points;
    var n = points.length, out = [];
    for (var i = 0; i < n - 1; i++) {
      var p0 = points[i > 0 ? i - 1 : i];
      var p1 = points[i];
      var p2 = points[i + 1];
      var p3 = points[i + 2 < n ? i + 2 : n - 1];
      for (var t = 0; t < segmentsPerLeg; t++) {
        var u = t / segmentsPerLeg, u2 = u * u, u3 = u2 * u;
        out.push([
          0.5 * (2 * p1[0] + (p2[0] - p0[0]) * u + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * u2 + (3 * p1[0] - p0[0] - 3 * p2[0] + p3[0]) * u3),
          0.5 * (2 * p1[1] + (p2[1] - p0[1]) * u + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * u2 + (3 * p1[1] - p0[1] - 3 * p2[1] + p3[1]) * u3),
        ]);
      }
    }
    out.push(points[n - 1]);
    return out;
  }

  var STATION_NAMES = ${JSON.stringify(AMTRAK_BOARD_STATIONS)};
  var STATION_CODES = ${JSON.stringify(Object.keys(AMTRAK_BOARD_STATIONS))};
  var urlStation = new URL(location.href).searchParams.get("station");
  var state = {
    departures: [], arrivals: [], warming: false,
    station: STATION_CODES.indexOf(urlStation) !== -1 ? urlStation : "${AMTRAK_DEFAULT_STATION}",
  };

  function rowStatus(row) {
    if (row.state === "departed") return { text: "Departed", cls: "gone" };
    if (row.state === "arrived") return { text: "Arrived", cls: "gone" };
    if (row.state === "delayed") return { text: fmtBoardTime(row.atMs), cls: "delayed" };
    if (row.state === "scheduled") return { text: "On Time", cls: "scheduled" };
    return { text: "On Time", cls: "" };
  }

  // Same palette as the NEC map's legend and the combined /trains page —
  // Amtrak's own color field isn't a stable route color (see the
  // AMTRAK_LINE_COLOR note further down: it's a timeliness indicator, not
  // a brand color), so this small fixed set stands in for it instead.
  var SERVICE_COLORS = {
    acela:    "#7126aa",
    regional: "#303ac2",
    keystone: "#ebb402",
    empire:   "#00985f",
    longdist: "#c60c30",
  };
  // Text is white on every row color except yellow/gold, which gets black
  // instead — read straight off whatever hex ends up as the background
  // rather than a fixed per-color lookup, so it stays correct automatically.
  function isYellowish(hex) {
    var r = parseInt(hex.slice(0, 2), 16) / 255;
    var g = parseInt(hex.slice(2, 4), 16) / 255;
    var b = parseInt(hex.slice(4, 6), 16) / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (d === 0) return false;
    var h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    var l = (max + min) / 2;
    var s = d / (1 - Math.abs(2 * l - 1));
    return h >= 35 && h <= 65 && s > 0.6;
  }
  // Which contrasting line (light or dark) actually shows up against a
  // given row color — called only once boardRowHTML has already decided
  // a separator is needed at all (see nextRowBg there), so this just
  // picks the side of the color that reads against it, not whether one
  // is needed.
  function rowSeparatorFor(hex) {
    var r = parseInt(hex.slice(0, 2), 16);
    var g = parseInt(hex.slice(2, 4), 16);
    var b = parseInt(hex.slice(4, 6), 16);
    var lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum < 128 ? "1px solid rgba(255,255,255,0.3)" : "1px solid rgba(0,0,0,0.3)";
  }

  var AMTRAK_EWR_STOP_CODE = "EWR"; // Newark Airport, Amtrak's own code for it
  var BADGE_PLANE_SVG = '<svg width="9" height="9" viewBox="0 0 24 24" fill="#fff" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2.5 1.5V22l4-1 4 1v-1.5L13 19v-5.5z"/></svg>';
  function stationBadgesHTML(row) {
    if (!row.stations || !row.stations.length) return "";
    var hasEwr = row.stations.some(function (s) { return s.code === AMTRAK_EWR_STOP_CODE; });
    if (!hasEwr) return "";
    return '<span class="board-badge" title="Stops at Newark Airport">' + BADGE_PLANE_SVG + '</span>';
  }

  // All of a row's color logic, pulled out so the render loop can look
  // one row ahead (see boardRowHTML's nextRowBg) without duplicating
  // these rules.
  function rowColorsFor(row) {
    var rowbg = SERVICE_COLORS[row.serviceType] || SERVICE_COLORS.longdist;
    var stdHex = rowbg.replace("#", "").toLowerCase();
    var rowfg = isYellowish(stdHex) ? "#121212" : "#ffffff";
    // Northeast Regional borrows its two direction colors from other
    // operators' own real line colors, so the two directions read apart
    // from each other at a glance: northbound gets NJT's North Jersey
    // Coast Line blue (the Long Branch line), southbound gets LIRR's Port
    // Jefferson Branch blue (the Huntington line). Acela is its own
    // distinct shade each way instead.
    if (row.direction === "north" && row.serviceType === "regional") {
      rowbg = "#03a3df";
    } else if (row.direction === "south" && row.serviceType === "regional") {
      rowbg = "#006ec7";
    } else if (row.direction === "north" && row.serviceType === "acela") {
      rowbg = "#a626aa";
    }
    return { bg: rowbg, fg: rowfg };
  }

  function boardRowHTML(row, idx, kind, nextRowBg) {
    var status = rowStatus(row);
    var colors = rowColorsFor(row);
    var rowbg = colors.bg, rowfg = colors.fg;
    // Two differently-colored rows already read apart from each other
    // with no line needed — only when this row and the one right below
    // it would otherwise be the exact same color does the boundary
    // between them actually vanish, so a separator only shows up there.
    var rowborder = (nextRowBg && nextRowBg.toLowerCase() === rowbg.toLowerCase())
      ? rowSeparatorFor(rowbg.replace("#", ""))
      : "none";
    return '<div class="board-row" data-event="' + kind + '" data-idx="' + idx + '" style="--rowbg:' + rowbg + '; --rowfg:' + rowfg + '; --rowborder:' + rowborder + ';">' +
      '<span class="c-time">' + fmtBoardTime(row.schedMs) + '</span>' +
      '<span class="c-train"><span class="nm">' + esc(row.trainNum) + " " + esc(row.routeName) + '</span></span>' +
      '<span class="c-badge-col">' + stationBadgesHTML(row) + '</span>' +
      '<span class="c-to"><span class="c-to-name">' + esc(row.other) + '</span></span>' +
      '<span class="c-status">' +
        (row.track ? '<span class="trk">Trk ' + esc(row.track) + '</span>' : '') +
        '<span class="status-text ' + status.cls + '">' + status.text + '</span>' +
      '</span>' +
      '</div>';
  }

  var BOARD_COLLAPSED_ROWS = 8;
  var boardExpanded = { dep: false, arr: false };

  function renderBoard(bodyId, rows, kind) {
    var el = document.getElementById(bodyId);
    var moreBtn = document.querySelector('.board-more[data-more="' + kind + '"]');
    if (!rows.length) {
      el.innerHTML = state.warming
        ? '<div class="board-empty">Loading Amtrak schedule&hellip;</div>'
        : '<div class="board-empty">No ' + (kind === "dep" ? "departures" : "arrivals") + ' in this window.</div>';
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }
    var expanded = boardExpanded[kind];
    var visible = expanded ? rows : rows.slice(0, BOARD_COLLAPSED_ROWS);
    var bgs = visible.map(function (r) { return rowColorsFor(r).bg; });
    el.innerHTML = visible.map(function (r, i) { return boardRowHTML(r, i, kind, bgs[i + 1]); }).join("");
    if (moreBtn) {
      if (rows.length > BOARD_COLLAPSED_ROWS) {
        moreBtn.style.display = "inline-block";
        moreBtn.textContent = expanded ? "Show fewer" : "More";
      } else {
        moreBtn.style.display = "none";
      }
    }
  }

  function loadAmtrakBoard() {
    fetch("/api/penn-board?station=" + state.station).then(function (r) { return r.json(); }).then(function (d) {
      // the dropdown may have changed again while this request was in
      // flight — a late response for a station we've since navigated away
      // from would otherwise flash back over the one the user picked.
      if (d.station !== state.station) return;
      state.departures = d.departures || [];
      state.arrivals = d.arrivals || [];
      state.warming = !!d.warming;
      renderBoard("depBody", state.departures, "dep");
      renderBoard("arrBody", state.arrivals, "arr");
      if (openTrain) reopenIfStillOpen();
    }).catch(function (e) {
      document.getElementById("depBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
      document.getElementById("arrBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
    });
  }

  function updateDepTitle() {
    document.getElementById("depTitleText").textContent = (STATION_NAMES[state.station] || "") + " Departures";
  }

  // The station picker is the Departures title itself now (a button) with
  // a dropdown of the other reference stations, rather than a native
  // <select> in the topbar — see the station-menu CSS note on why
  // .board-card lost its overflow:hidden to let this hang below the card.
  var depTitleBtn = document.getElementById("depTitleBtn");
  var stationMenuEl = document.getElementById("stationMenu");
  function closeStationMenu() {
    stationMenuEl.classList.remove("open");
    depTitleBtn.setAttribute("aria-expanded", "false");
  }
  function openStationMenu() {
    stationMenuEl.classList.add("open");
    depTitleBtn.setAttribute("aria-expanded", "true");
  }
  function markActiveStation() {
    stationMenuEl.querySelectorAll(".station-menu-item").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-station") === state.station);
    });
  }
  function selectStation(code) {
    if (code === state.station) { closeStationMenu(); return; }
    state.station = code;
    boardExpanded.dep = false;
    boardExpanded.arr = false;
    if (openTrain) closeTrain();
    var url = new URL(location.href);
    url.searchParams.set("station", state.station);
    history.replaceState(null, "", url);
    document.getElementById("depBody").innerHTML = '<div class="board-empty">Loading&hellip;</div>';
    document.getElementById("arrBody").innerHTML = '<div class="board-empty">Loading&hellip;</div>';
    updateDepTitle();
    markActiveStation();
    closeStationMenu();
    loadAmtrakBoard();
  }
  depTitleBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    if (stationMenuEl.classList.contains("open")) closeStationMenu(); else openStationMenu();
  });
  stationMenuEl.addEventListener("click", function (e) {
    var item = e.target.closest(".station-menu-item");
    if (item) selectStation(item.getAttribute("data-station"));
  });
  document.addEventListener("click", function (e) {
    if (!e.target.closest(".board-title-select") && !e.target.closest(".station-menu")) closeStationMenu();
  });
  markActiveStation();
  updateDepTitle();

  function tickClocks() {
    var now = new Date();
    var t = now.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
    if (t.slice(0, 3) === "24:") t = "00:" + t.slice(3);
    var d = now.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
    document.getElementById("depClock").textContent = t;
    document.getElementById("arrClock").textContent = t;
    document.getElementById("depDate").textContent = d;
    document.getElementById("arrDate").textContent = d;
  }
  tickClocks();
  setInterval(tickClocks, 1000);
  loadAmtrakBoard();
  setInterval(loadAmtrakBoard, 30000);

  // ---------- hero skyline: day / golden-hour / night, by NYC's real
  // sunrise & sunset ----------
  //
  // Solar position math (getSunTimes below) is the public-domain formula
  // behind the well-known SunCalc.js library — Julian-day based, so it
  // doesn't carry the "which calendar day does this UTC time belong to"
  // off-by-one that a naive longitude/timezone version of this is prone
  // to around evening events at western longitudes.
  (function () {
    var NYC_LAT = 40.7128, NYC_LON = -74.0060;
    var rad = Math.PI / 180;
    var dayMs = 1000 * 60 * 60 * 24;
    var J1970 = 2440588, J2000 = 2451545;
    var e = rad * 23.4397;
    function toDays(date) { return date.valueOf() / dayMs - 0.5 + J1970 - J2000; }
    function solarMeanAnomaly(d) { return rad * (357.5291 + 0.98560028 * d); }
    function eclipticLongitude(M) {
      var C = rad * (1.9148 * Math.sin(M) + 0.0200 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
      var P = rad * 102.9372;
      return M + C + P + Math.PI;
    }
    function declination(l) { return Math.asin(Math.sin(l) * Math.sin(e)); }
    function julianCycle(d, lw) { return Math.round(d - 0.0009 - lw / (2 * Math.PI)); }
    function approxTransit(Ht, lw, n) { return 0.0009 + (Ht + lw) / (2 * Math.PI) + n; }
    function solarTransitJ(ds, M, L) { return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L); }
    function hourAngle(h, phi, d) { return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(d)) / (Math.cos(phi) * Math.cos(d))); }
    function getSunTimes(date, lat, lng) {
      var lw = rad * -lng, phi = rad * lat, d = toDays(date);
      var n = julianCycle(d, lw), ds = approxTransit(0, lw, n);
      var M = solarMeanAnomaly(ds), L = eclipticLongitude(M), dec = declination(L);
      var Jnoon = solarTransitJ(ds, M, L);
      var h0 = -0.833 * rad;
      var w = hourAngle(h0, phi, dec);
      var Jset = solarTransitJ(approxTransit(w, lw, n), M, L);
      var Jrise = Jnoon - (Jset - Jnoon);
      var toMs = function (j) { return (j + 0.5 - J1970) * dayMs; };
      return { sunrise: toMs(Jrise), sunset: toMs(Jset) };
    }

    var SKYLINE_DAY = "/amtrakskyline.jpg?v=${logoVersion("amtrakskyline.jpg")}";
    var SKYLINE_DUSK = "/amtrakskylinedusk.jpg?v=${logoVersion("amtrakskylinedusk.jpg")}";
    var SKYLINE_NIGHT = "/amtrakskylinenight.jpg?v=${logoVersion("amtrakskylinenight.jpg")}";
    var heroSkylineEl = document.getElementById("heroSkyline");
    function updateHeroSkyline() {
      var now = Date.now();
      var events = [];
      [-1, 0, 1].forEach(function (dayOffset) {
        var t = getSunTimes(new Date(now + dayOffset * dayMs), NYC_LAT, NYC_LON);
        events.push({ t: t.sunrise, type: "sunrise" });
        events.push({ t: t.sunset, type: "sunset" });
      });
      events.sort(function (a, b) { return a.t - b.t; });
      var prev = null, next = null;
      events.forEach(function (ev) {
        if (ev.t <= now) prev = ev;
        if (ev.t > now && !next) next = ev;
      });
      // Golden-hour window: an hour either side of sunrise, 90 min before
      // sunset through 10 min after — checked against both the most
      // recent sun event and the next one, so the window is caught
      // whichever side of it "now" falls on.
      var afterPrevGolden = prev && (now - prev.t) <= (prev.type === "sunrise" ? 60 : 10) * 60000;
      var beforeNextGolden = next && (next.t - now) <= (next.type === "sunrise" ? 60 : 90) * 60000;
      var src = (afterPrevGolden || beforeNextGolden) ? SKYLINE_DUSK
        : (prev && prev.type === "sunrise") ? SKYLINE_DAY
        : SKYLINE_NIGHT;
      heroSkylineEl.style.backgroundImage = "url('" + src + "')";
    }
    updateHeroSkyline();
    setInterval(updateHeroSkyline, 60000);
  })();

  // ---------- the detail sheet (Amtrak's live-GPS wide->medium->tight
  // zoom choreography, ported as-is from the combined /trains page) ----------

  var elSheet = document.getElementById("ttSheet");
  var elBody = document.getElementById("ttBody");
  var elTitle = document.getElementById("ttTitle");
  var elSub = document.getElementById("ttSub");
  var elPosition = document.getElementById("ttPosition");
  function setTtHead(titleHTML, subHTML, positionHTML) {
    elTitle.innerHTML = titleHTML;
    elSub.innerHTML = subHTML;
    elPosition.innerHTML = positionHTML || "";
  }
  // Amtrak detail-sheet header photo pool — fetched once per page load
  // from the Amtrak/ folder beside this repo's bitcoin/ folder (see
  // /api/amtrak-photos); a file dropped in or removed there takes effect
  // on the next page load, no deploy needed. Empty until the fetch
  // resolves, which is fine — a sheet opened in that brief window just
  // shows no photo rather than waiting on it.
  var ttAmtrakPhotos = [];
  fetch("/api/amtrak-photos").then(function (r) { return r.json(); }).then(function (d) {
    ttAmtrakPhotos = (d && d.photos) || [];
  }).catch(function () {});
  // The last few photos shown, oldest first — excluded from the next
  // pick so reopening sheets back-to-back doesn't keep putting the same
  // one or two back up.
  var ttPhotoHistory = [];
  function pickAmtrakPhoto() {
    if (!ttAmtrakPhotos.length) return null;
    var avoid = ttPhotoHistory.slice(-Math.min(3, ttAmtrakPhotos.length - 1));
    var candidates = ttAmtrakPhotos.filter(function (p) { return avoid.indexOf(p) === -1; });
    if (!candidates.length) candidates = ttAmtrakPhotos;
    var pick = candidates[Math.floor(Math.random() * candidates.length)];
    ttPhotoHistory.push(pick);
    if (ttPhotoHistory.length > 6) ttPhotoHistory.shift();
    return pick;
  }
  function applyAmtrakHeaderPhoto(elHead) {
    var photo = pickAmtrakPhoto();
    if (photo) {
      elHead.classList.add("has-photo");
      elHead.style.setProperty("--tt-photo", 'url("/amtrak-photos/' + encodeURIComponent(photo) + '")');
    } else {
      elHead.classList.remove("has-photo");
      elHead.style.removeProperty("--tt-photo");
    }
  }
  var openTrain = null; // { event, idx } — kept so a live poll can re-render it
  var ttMap = null, ttMarker = null;
  var ttMapJustOpened = false;
  var ttTightBounds = null;
  // Whether the rider has actually touched this map (pinch/scroll/drag/
  // double-tap) since it was opened — once true, a board-refresh re-render
  // restores the rider's own last view instead of re-applying ttTightBounds,
  // which was otherwise overriding whatever they'd deliberately zoomed or
  // panned to moments earlier.
  var ttUserAdjustedView = false;
  function ttCaptureView() {
    if (!ttMap || !ttUserAdjustedView) return null;
    return { center: ttMap.getCenter(), zoom: ttMap.getZoom() };
  }
  function ttWatchUserInteraction() {
    var el = ttMap.getContainer();
    var mark = function () { ttUserAdjustedView = true; };
    ["wheel", "touchstart", "mousedown", "dblclick"].forEach(function (evt) {
      el.addEventListener(evt, mark, { passive: true });
    });
  }
  // Full route in, then the train's own neighborhood — same window every
  // operator's map zooms into 3 seconds after opening. centerIdx is the
  // index (within stops) of the stop nearest the train right now;
  // null/-1 falls back to the last stop (trip essentially finished).
  function tightBoundsAround(stops, centerIdx, livePt) {
    if (!stops.length) return null;
    var idx = centerIdx == null || centerIdx < 0 ? stops.length - 1 : Math.min(centerIdx, stops.length - 1);
    var lo = Math.max(0, idx - 2), hi = Math.min(stops.length - 1, idx + 2);
    var pts = [];
    for (var i = lo; i <= hi; i++) pts.push([stops[i].lat, stops[i].lon]);
    if (livePt) pts.push(livePt);
    return L.latLngBounds(pts);
  }
  // The midpoint of two bounds' corners — used for the "medium" zoom stage
  // that sits between a freshly-opened sheet's full-route view and the
  // train's own tight neighborhood, so the eye isn't asked to jump straight
  // from one extreme to the other in a single cut.
  function interpolateBounds(a, b, t) {
    var aSW = a.getSouthWest(), aNE = a.getNorthEast();
    var bSW = b.getSouthWest(), bNE = b.getNorthEast();
    return L.latLngBounds(
      [aSW.lat + (bSW.lat - aSW.lat) * t, aSW.lng + (bSW.lng - aSW.lng) * t],
      [aNE.lat + (bNE.lat - aNE.lat) * t, aNE.lng + (bNE.lng - aNE.lng) * t]
    );
  }
  function closeTrain() {
    elSheet.classList.remove("on");
    document.body.style.overflow = "";
    openTrain = null;
  }
  document.getElementById("ttClose").addEventListener("click", closeTrain);
  document.getElementById("ttScrim").addEventListener("click", closeTrain);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && elSheet.classList.contains("on")) closeTrain(); });

  function stopDelayMin(schedMs, actualMs) {
    if (schedMs == null || actualMs == null) return null;
    return Math.round((actualMs - schedMs) / 60000);
  }
  function deltaBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
    if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
    return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
  }
  function stopTimeHTML(label, schedMs, actualMs) {
    var ms = actualMs != null ? actualMs : schedMs;
    if (ms == null) return "";
    return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + fmtBoardTime(ms) + '</span>' +
      (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(stopDelayMin(schedMs, actualMs)));
  }
  function statusBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
    if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
    return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
  }
  // "Departed"/"arrived" is a real state the plain on-time/late/very-late
  // tiers above have no room for — shown as its own plain badge instead of
  // forcing a delay figure that would otherwise look like still-in-progress.
  function rowStatusBadgeHTML(row, delayMin) {
    if (row.state === "departed" || row.state === "arrived") {
      return '<span class="train-status-badge gone">' + (row.state === "departed" ? "Departed" : "Arrived") + '</span>';
    }
    return statusBadgeHTML(delayMin);
  }
  // Same flat stop list (and the next-stop-in-green call-out) the live map
  // pages' own train-detail sheet already uses — no "show earlier stops"
  // toggle; timesHTMLFor(stop, i) supplies just the time portion.
  function renderStopsList(stations, nextIdx, timesHTMLFor) {
    var stopsEl = document.getElementById("ttStops");
    if (!stopsEl) return;
    if (!stations || !stations.length) {
      stopsEl.innerHTML = '<div class="tt-empty">No station list available.</div>';
      return;
    }
    stopsEl.innerHTML = stations.map(function (s, i) {
      var isPast = nextIdx === -1 ? true : i < nextIdx;
      var isNext = i === nextIdx;
      var cls = (isPast ? " past" : "") + (isNext ? " next" : "");
      var timesHTML = timesHTMLFor(s, i);
      return '<div class="stop-item' + cls + '" data-stop-idx="' + i + '">' +
        '<div class="stop-row-top">' +
          '<span class="stop-name">' + esc(s.name) + '</span>' +
          (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
        '</div>' +
        '<div class="stop-times">' + (timesHTML || "&mdash;") + '</div>' +
      '</div>';
    }).join("");
  }

  // Auto-positions the sheet (map + stops share one scroll container) so
  // the next stop lands near the top of the visible area with its previous
  // couple of stops still showing above it.
  function scrollStopsIntoView(nextIdx) {
    var idx = nextIdx <= 0 ? 0 : Math.max(0, nextIdx - 2);
    var el = document.querySelector('#ttStops .stop-item[data-stop-idx="' + idx + '"]');
    if (el) setTimeout(function () { el.scrollIntoView({ block: "start" }); }, 0);
  }

  function stopBest(s) {
    var arr = s.arrMs != null ? s.arrMs : s.schedArrMs;
    var dep = s.depMs != null ? s.depMs : s.schedDepMs;
    return { arr: arr, dep: dep };
  }

  // Amtrak's own per-stop status ("Departed"/"Station"/"Enroute") is
  // authoritative when present — a train can keep sitting at a platform
  // well past its own estimated departure time (a growing real-world delay
  // that hasn't been folded into a new depMs estimate yet shows as "Station"
  // the whole time it's happening), which comparing timestamps to now alone
  // can't tell apart from having actually left. Falls back to the old
  // timestamp comparison only when a stop carries no status at all.
  function amtrakNextIdx(stations, now) {
    if (!stations || !stations.length) return -1;
    for (var ni = 0; ni < stations.length; ni++) {
      var s = stations[ni];
      var isLast = ni === stations.length - 1;
      if (isLast) {
        var arrived = s.status != null ? s.status !== "Enroute" : (function () {
          var b = stopBest(s);
          var ref = b.arr != null ? b.arr : b.dep;
          return ref != null && now >= ref;
        })();
        return arrived ? -1 : ni;
      }
      var stillHere = s.status != null ? s.status !== "Departed" : (function () {
        var b = stopBest(s);
        var ref = b.dep != null ? b.dep : b.arr;
        return ref == null || now < ref;
      })();
      if (stillHere) return ni;
    }
    return -1;
  }

  // The header's own color wedge now carries the upcoming stop (same
  // "Next"/"Arrived" wording and meaning as the stop list just below it)
  // and current speed, replacing the old "Between X and Y" line — which
  // read as "Between NY Penn and NY Penn" for a train still at its
  // origin, since there's no real "between" until it's actually moving.
  function amtrakWedgeInfoHTML(stations, nextIdx, velocity, heading) {
    if (!stations || !stations.length) return "";
    var atIdx = nextIdx === -1 ? stations.length - 1 : nextIdx;
    var tag = nextIdx === -1 ? "Arrived" : "Next";
    var html = '<div class="tt-wedge-next-tag">' + tag + '</div>' +
      '<div class="tt-wedge-next">' + esc(stations[atIdx].name) + '</div>';
    if (velocity != null) {
      html += '<div class="tt-wedge-speed">' + Math.round(velocity) + ' mph' + (heading ? ' ' + esc(heading) : '') + '</div>';
    }
    return html;
  }

  // Amtrak's own iconColor field is a timeliness indicator (green-ish on
  // time, orange/red the more delayed) rather than a stable route/brand
  // color — the map uses Amtrak's own brand red instead, always; the live
  // position is picked out in the app's existing yellow accent.
  var AMTRAK_LINE_COLOR = "#c60c30";
  var AMTRAK_LIVE_COLOR = "#f5c518";

  function renderAmtrakDetail(row) {
    // The sheet's header bar is tagged with the same color as the row
    // itself (before the northbound-Regional display inversion, which is
    // only about that row's own legibility, not a change to what line the
    // train actually is).
    var accentBg = SERVICE_COLORS[row.serviceType] || SERVICE_COLORS.longdist;
    var accentFg = isYellowish(accentBg.replace("#", "").toLowerCase()) ? "#121212" : "#ffffff";
    var elHead = document.getElementById("ttHead");
    elHead.style.setProperty("--tt-accent", accentBg);
    elHead.style.setProperty("--tt-head-fg", accentFg);
    // A live board refresh re-renders whichever sheet is already open
    // through this same function, so the photo is only (re)picked on a
    // genuinely fresh tap — ttMapJustOpened is already exactly that
    // signal, set in openDetail and still true the first time this runs.
    if (ttMapJustOpened) applyAmtrakHeaderPhoto(elHead);
    var routeStops = (row.stations || []).filter(function (s) { return s.lat != null && s.lon != null; });
    var showMap = routeStops.length >= 2 || (row.lat != null && row.lon != null);

    var now = Date.now();
    var nextIdx = amtrakNextIdx(row.stations, now);
    var delayMin = stopDelayMin(row.schedMs, row.atMs);
    setTtHead(
      esc(row.trainNum) + " " + esc(row.routeName),
      rowStatusBadgeHTML(row, delayMin),
      ""
    );
    document.getElementById("ttWedgeInfo").innerHTML = amtrakWedgeInfoHTML(row.stations, nextIdx, row.velocity, row.heading);
    document.getElementById("ttMapWrap").innerHTML = showMap ? '<div id="ttMap"></div>' : "";
    elBody.innerHTML =
      (showMap ? "" : '<div class="tt-position">Route map not available for this train right now.</div>') +
      '<div class="tt-stops" id="ttStops"></div>';

    renderStopsList(row.stations, nextIdx, function (s) {
      return [stopTimeHTML("Arr", s.schedArrMs, s.arrMs), stopTimeHTML("Dep", s.schedDepMs, s.depMs)].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
    });

    if (showMap && window.L) {
      setTimeout(function () {
       try {
        var ttSavedView = ttCaptureView();
        if (ttMap) { ttMap.remove(); ttMap = null; }
        ttMap = L.map("ttMap", { zoomControl: false, attributionControl: false });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(ttMap);
        var livePt = (row.lat != null && row.lon != null) ? [row.lat, row.lon] : null;
        // nextIdx (set above) indexes row.stations; the map draws routeStops,
        // a lat/lon-having subset of the same list in the same order —
        // matched back up by station code rather than assumed to line up
        // position-for-position.
        var routeNextIdx = (nextIdx !== -1 && row.stations[nextIdx])
          ? routeStops.findIndex(function (s) { return s.code === row.stations[nextIdx].code; })
          : -1;
        var tightBounds = routeStops.length ? tightBoundsAround(routeStops, routeNextIdx, livePt) : null;

        if (routeStops.length >= 2) {
          var latlngs = routeStops.map(function (s) { return [s.lat, s.lon]; });
          var curvedLatlngs = (row.shape && row.shape.length >= 2) ? row.shape : smoothRoute(latlngs, 12);
          L.polyline(curvedLatlngs, { color: "#ffffff", weight: 7, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
          L.polyline(curvedLatlngs, { color: AMTRAK_LINE_COLOR, weight: 4, opacity: 1, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
          var routeMarkers = routeStops.map(function (s, i) {
            L.circleMarker([s.lat, s.lon], { radius: 6, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
            var marker = L.circleMarker([s.lat, s.lon], { radius: 4.5, color: "#000", weight: 1.5, fillColor: AMTRAK_LINE_COLOR, fillOpacity: 1 }).addTo(ttMap);
            return { marker: marker, name: s.name, forceLabel: i === 0 || i === routeStops.length - 1 || s.code === state.station };
          });
          var MIN_LABEL_PX = 46;
          function declutterLabels() {
            var shown = [];
            var livePt = (row.lat != null && row.lon != null) ? ttMap.latLngToContainerPoint([row.lat, row.lon]) : null;
            routeMarkers.forEach(function (rm) {
              rm.marker.unbindTooltip();
              var pt = ttMap.latLngToContainerPoint(rm.marker.getLatLng());
              var tooCloseToTrain = livePt && Math.hypot(pt.x - livePt.x, pt.y - livePt.y) < MIN_LABEL_PX;
              var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
              if (!tooCloseToTrain && (rm.forceLabel || !tooClose)) {
                shown.push(pt);
                rm.marker.bindTooltip(rm.name, { permanent: true, direction: "top", className: "tt-map-label", offset: [0, -4] });
              }
            });
          }
          ttMap.on("zoomend moveend", declutterLabels);
          ttWatchUserInteraction();
          var wideBounds = L.latLngBounds(latlngs);
          if (ttSavedView) {
            ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
          } else if (ttTightBounds) {
            ttMap.fitBounds(ttTightBounds, { padding: [32, 32] });
          } else {
            ttMap.fitBounds(wideBounds, { padding: [24, 24] });
          }
          declutterLabels();
        } else if (ttSavedView) {
          ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
        } else if (livePt) {
          ttMap.setView(livePt, 8);
        }

        if (livePt) {
          L.circleMarker(livePt, { radius: 13, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
          ttMarker = L.circleMarker(livePt, { radius: 9, color: "#000", weight: 2.5, fillColor: AMTRAK_LIVE_COLOR, fillOpacity: 1 })
            .bindTooltip(row.estimated ? "Estimated position" : "Live position", { direction: "top" })
            .addTo(ttMap);
        }

        // Whole route first, then a medium pull-in at 1s, then a tight one
        // at 2s onto the train's own neighborhood — where it then stays
        // put: ttTightBounds keeps every later refresh right there instead
        // of recomputing the wide fit, so the view never snaps back out on
        // its own. Only on the tap that opened the sheet.
        if (ttMapJustOpened) {
          ttMapJustOpened = false;
          scrollStopsIntoView(nextIdx);
          if (tightBounds && routeStops.length >= 2) {
            var mapAtOpen = ttMap;
            var mediumBounds = interpolateBounds(wideBounds, tightBounds, 0.5);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(mediumBounds, { padding: [32, 32], duration: 1 });
            }, 1000);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(tightBounds, { padding: [32, 32], duration: 1 });
              ttTightBounds = tightBounds;
            }, 2000);
          }
        }
       } catch (e) {
        console.error("Train detail map failed to build:", e);
       }
      }, 0);
    } else if (ttMapJustOpened) {
      ttMapJustOpened = false;
      scrollStopsIntoView(nextIdx);
    }
  }

  function openDetail(event, idx) {
    openTrain = { event: event, idx: idx };
    elSheet.classList.add("on");
    document.body.style.overflow = "hidden";
    ttMapJustOpened = true;
    ttTightBounds = null;
    ttUserAdjustedView = false;
    var list = event === "dep" ? state.departures : state.arrivals;
    var row = list[idx];
    if (row) renderAmtrakDetail(row);
  }

  function reopenIfStillOpen() {
    if (!openTrain) return;
    var list = openTrain.event === "dep" ? state.departures : state.arrivals;
    if (openTrain.idx < list.length) renderAmtrakDetail(list[openTrain.idx]);
    else closeTrain(); // the train aged off the board while the sheet was open
  }

  document.addEventListener("click", function (e) {
    var more = e.target.closest("[data-more]");
    if (more) {
      var mkind = more.getAttribute("data-more");
      boardExpanded[mkind] = !boardExpanded[mkind];
      renderBoard(mkind === "dep" ? "depBody" : "arrBody", mkind === "dep" ? state.departures : state.arrivals, mkind);
      return;
    }
    var row = e.target.closest(".board-row");
    if (!row) return;
    openDetail(row.getAttribute("data-event"), +row.getAttribute("data-idx"));
  });
})();
</script>
</body>
</html>`;

// Same board/detail-sheet shell as the Amtrak page above, wired to
// /api/njt-board instead. The detail sheet's route map reuses the same
// stop-dot-plus-declutter-labels approach as the Amtrak board's #ttMap —
// just without the live-GPS marker/zoom animation, since NJT's realtime
// feed only carries per-stop delays, no vehicle position.
const njtBoardPage = `<!DOCTYPE html>
<html lang="en">
<head>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>NJ Transit Departures</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
  --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66; --green: #22c55e; --yellow: #f5c518; --red: #ef4444;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; overflow-x: hidden; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 32px; }

.tp-topbar { display: flex; align-items: center; gap: 10px; padding: 4px 2px 16px; }
.tp-back {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; align-items: center; justify-content: center; font-size: 16px; text-decoration: none;
}
.tp-back:active { background: var(--panel); }
.tp-brand { font-size: 12px; font-weight: 800; letter-spacing: 2px; color: var(--text2); text-transform: uppercase; }
.tp-station-select {
  margin-left: auto; background: var(--panel2); color: var(--text1); border: 1px solid var(--border);
  border-radius: 8px; padding: 5px 8px; font-size: 12px; font-weight: 700;
}
/* Hero train + full-bleed skyline, same pattern as the Amtrak/LIRR board
   pages: a dedicated frame sized to the train art's own aspect ratio, the
   skyline breaking out past #app's own max-width to the real viewport
   edges (left:50% + 100vw + translateX(-50%)), and the train sliding in
   from off the right edge — only once it's actually finished loading
   (see the script further down), not on a fixed clock from page parse,
   so a slow connection never shows it jumping into view partway through.
   Same three skyline images (day/golden-hour/night) as those other two
   pages, picked by the same NYC sunrise/sunset calculation. */
@keyframes heroSlideIn {
  from { transform: translateX(120%); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}
.tp-hero { padding: 6px 2px 14px; }
.tp-hero-frame { position: relative; aspect-ratio: 2172 / 724; }
.tp-hero-skyline {
  position: absolute; top: 0; bottom: 0; left: 50%; width: 100vw; transform: translateX(-50%);
  background-image: url("/amtrakskyline.jpg");
  background-repeat: repeat-x; background-position: center; background-size: auto 100%;
  z-index: 0;
}
.tp-hero-img {
  position: absolute; z-index: 1; left: 0; right: 0; bottom: -8px;
  display: block; width: 100%; height: auto;
  opacity: 0; transform: translateX(120%);
}
.tp-hero-img.hero-ready {
  animation: heroSlideIn 1.3s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}
.tp-navrow { display: flex; gap: 8px; padding: 0 2px 14px; }
.tp-nav-link {
  background: var(--panel2); color: var(--yellow); border: 1px solid var(--border);
  border-radius: 8px; padding: 6px 12px; font-size: 12px; font-weight: 800; text-decoration: none;
}
.tp-nav-link:active { background: var(--panel); }

.board-card {
  background: #050914; border: 1px solid var(--border); border-radius: 14px;
  overflow: hidden; margin-bottom: 14px;
}
.board-hdr {
  background: linear-gradient(180deg, #d4d5d7 0%, #b0b3b8 55%, #989ba1 100%);
  display: flex; align-items: baseline; justify-content: space-between; padding: 10px 14px 6px;
}
.board-title { font-size: 19px; font-weight: 900; color: #14265c; letter-spacing: -0.3px; }
.board-clock { font-size: 13px; font-weight: 700; color: #14265c; font-variant-numeric: tabular-nums; }
.board-cols {
  background: linear-gradient(180deg, #989ba1, #868991);
  display: flex; align-items: center; gap: 8px;
  padding: 3px 14px 3px 20px; font-size: 8px; font-weight: 800; letter-spacing: 0.6px;
  text-transform: uppercase; color: #394257;
}
.board-body { display: flex; flex-direction: column; }
/* Unlike the Amtrak board's fixed navy rows with a small left accent bar,
   each row here is colored full-width by its own real GTFS route color —
   matching NJ Transit's own app, where the whole departure row is tinted
   by line (Montclair-Boonton red, Morris & Essex green, etc). */
.board-row {
  display: flex; align-items: center; gap: 6px; position: relative;
  background: var(--rowbg, #273670); color: var(--rowfg, #fff); padding: 5px 14px;
  border-bottom: var(--rowborder, none); font-weight: 700; font-size: 11px;
  text-align: left;
}
.board-row:last-child { border-bottom: none; }
.board-row:active { filter: brightness(1.18); }
.c-time { width: 44px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
/* There isn't enough combined width for "6925 Morris & Essex" and "Long
   Branch" to both fit on one line at any flex split between these two
   columns — shifting the ratio back and forth just moves the truncation
   from one column to the other. Fixed at the source instead: the route
   name now falls back to NJT's own short code (see shortRouteName) for
   anything not already spelled out, so this column's real content is
   always a few characters. */
.c-train { flex: 1.5; min-width: 0; display: flex; align-items: center; gap: 4px; }
.c-train .nm { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; min-width: 0; flex: 1; }
/* SEC/plane badges sit right after the train number+route now, in their
   own gap-separated slot, rather than tacked onto the destination — living
   under the destination used to force that one row onto a second line any
   time a badge showed up, since the station name already fills that
   column on its own. */
.c-badges { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; }
.c-to { flex: 1; min-width: 0; font-weight: 600; }
/* The station name itself must never wrap, even at a word boundary — it's
   hard-truncated with an ellipsis as a last resort rather than breaking
   onto a second line. */
.c-to-name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
.board-badge {
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  width: 13px; height: 13px; border-radius: 50%;
  background: rgba(0,0,0,0.4); color: #fff; font-size: 8px; font-weight: 800; line-height: 1;
}
/* Track used to ride along under the time, but a real line color behind
   it meant the muted gray only ever read well against navy — never
   against a bright line color or a delayed row's dark pill. The status
   column has the room to spare and stays legible regardless of row color,
   same fix the Amtrak board already needed, left of the right-aligned
   status text rather than competing with it. */
.c-status { width: 100px; flex-shrink: 0; font-size: 9.5px; display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
.c-status .trk { font-weight: 800; color: #fff; white-space: nowrap; flex-shrink: 0; }
.c-status .status-text.delayed {
  color: var(--yellow); font-weight: 800; display: inline-block;
  background: rgba(0,0,0,0.5); border-radius: 6px; padding: 2px 5px; line-height: 1.2;
}
.c-status .status-text.gone { opacity: 0.75; font-style: italic; }
.board-empty { background: #0d1226; color: var(--text3); text-align: center; padding: 22px 0; font-size: 12px; font-style: italic; }
.board-ftr {
  background: linear-gradient(180deg, #868991, #767a7f);
  color: #e4e5e7; display: flex; align-items: center; justify-content: space-between;
  padding: 5px 14px; font-size: 10px; letter-spacing: 0.4px;
}
/* Lives in the footer now, bottom-left, rather than as its own full-width
   navy bar under the rows. */
.board-more {
  background: rgba(0,0,0,0.3); color: #fff; border: none; border-radius: 6px;
  padding: 4px 10px; font-size: 9.5px; font-weight: 800; letter-spacing: 0.4px;
  display: none;
}
.board-more:active { background: rgba(0,0,0,0.45); }

.tt-sheet { position: fixed; inset: 0; z-index: 60; display: none; }
.tt-sheet.on { display: block; }
.tt-scrim { position: absolute; inset: 0; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
/* position:sticky turned out not to be worth chasing on iOS Safari — a
   transform on this panel's own open animation was one way to break it
   (fixed by animating margin-top instead, below), but sticky positioning
   inside a scrolling container that ALSO does the rounded-corner overflow
   clipping has further long-standing WebKit bugs independent of that, and
   it kept coming back. Laid out as a flex column instead, the same fix
   LIRR's own detail overlay already used successfully: the header is a
   non-scrolling flex item (see .tt-head's flex-shrink below), and only
   .tt-body scrolls — nothing "sticks", so there's nothing for Safari to
   get wrong. */
.tt-panel {
  position: absolute; left: 0; right: 0; bottom: 0; top: 60px;
  background: var(--bg);
  border-radius: 18px 18px 0 0; overflow: hidden;
  display: flex; flex-direction: column;
  animation: ttUp 0.24s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes ttUp { from { margin-top: 26px; opacity: 0; } to { margin-top: 0; opacity: 1; } }
/* A flat wash of the line's own color across the whole bar just reads as
   a colored rectangle — real train livery almost never works that way,
   it's a dark body with an angled accent stripe. Same idea here: a dark
   "coach" base with the line color as a diagonal stripe tucked into one
   corner (a sheen overlay keeps it from looking like a flat cutout), plus
   a small glowing signal-light dot keying the title text to that same
   color — so it's still unmistakably "this line" at a glance, just as an
   accent rather than a backdrop the text has to fight for contrast with. */
/* flex-shrink: 0 — a fixed, non-scrolling flex item in .tt-panel's column
   layout, so the stop list's own auto-scroll-into-view (bringing the next
   stop near the top) only ever scrolls .tt-body next to it. The header
   simply isn't part of the scrolling content, so there's no way for it to
   end up carried off-screen the way a merely-relative (or, it turns out,
   even a sticky) header could. */
.tt-head {
  background: linear-gradient(165deg, #11141f 0%, #1a2033 60%, #11141f 100%);
  border-radius: 18px 18px 0 0;
  padding: 8px 16px 38px;
  flex-shrink: 0;
  position: relative;
  overflow: hidden;
}
.tt-head::before {
  content: ""; position: absolute; inset: 0;
  background: var(--tt-accent, var(--panel2));
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
}
.tt-head::after {
  content: ""; position: absolute; inset: 0;
  background: linear-gradient(115deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 38%);
  clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
  mix-blend-mode: overlay;
}
/* NJT-only: a header photo picked client-side from the njt/ photo pool
   sits as the element's own (lowest) background layer, same treatment
   the Amtrak board already uses. */
.tt-head.has-photo {
  background-image:
    linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
    var(--tt-photo);
  background-size: cover;
  background-position: center;
}
.tt-grip { width: 34px; height: 4px; border-radius: 3px; background: rgba(255,255,255,0.22); margin: 0 auto 10px; position: relative; z-index: 1; }
.tt-close {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  width: 30px; height: 30px; border-radius: 50%;
  border: none; background: rgba(0,0,0,0.35); color: #fff;
  font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.tt-close:active { background: rgba(0,0,0,0.5); }
.tt-body { padding: 14px 16px 28px; flex: 1; min-height: 0; overflow-y: auto; }
.tt-title {
  font-size: 17px; font-weight: 800; padding-right: 30px; color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,0.5); position: relative; z-index: 1;
}
.tt-title::before {
  content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 3px;
  background: var(--tt-accent, var(--yellow)); margin-right: 7px; vertical-align: 1px;
  animation: ttSignalPulse 2.4s ease-in-out infinite;
}
@keyframes ttSignalPulse {
  0%, 100% { box-shadow: 0 0 5px 0px var(--tt-accent, transparent); }
  50% { box-shadow: 0 0 9px 3px var(--tt-accent, transparent); }
}
.tt-sub {
  font-size: 12px; color: rgba(255,255,255,0.8); opacity: 0.85; margin-top: 2px;
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
  position: relative; z-index: 1; text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; opacity: 1; }
.train-status-badge.ontime { background: rgba(34,197,94,0.22); color: #d7ffe8; }
.train-status-badge.late { background: rgba(245,197,24,0.25); color: #fff6d6; }
.train-status-badge.verylate { background: #ef4444; color: #fff; }
.train-status-badge.gone { background: rgba(255,255,255,0.12); color: #fff; opacity: 0.75; font-style: italic; text-transform: none; }
.train-detail-position {
  font-size: 12px; color: #fff; font-weight: 600; margin-top: 8px;
  background: rgba(0,0,0,0.3); border-radius: 8px; padding: 6px 10px;
  position: relative; z-index: 1;
}
.train-detail-position:empty { display: none; }
.train-detail-position b { color: #fff; }
/* The Amtrak sheets no longer show a "Between X and Y" position line here
   at all — the upcoming stop and speed move up into the header's own
   color wedge instead (see .tt-wedge-info), so #ttPosition stays empty
   and hidden for them; NJT/LIRR still use this element as before. */
.tt-wedge-info {
  position: absolute; right: 14px; bottom: 12px; z-index: 1;
  max-width: 60%;
  text-align: right; color: var(--tt-head-fg, #fff);
}
.tt-wedge-next-tag {
  font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
  color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-next {
  display: inline-block;
  font-size: 9px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; margin-top: 4px;
  background: rgba(0,0,0,0.3); border-radius: 4px; padding: 2px 8px;
  overflow-wrap: break-word;
  text-shadow: 0 1px 2px rgba(0,0,0,0.5);
}
.tt-wedge-speed {
  font-size: 11px; font-weight: 700; opacity: 0.9; margin-top: 4px;
  text-shadow: 0 1px 2px rgba(0,0,0,0.4);
}
.tt-map-wrap { flex-shrink: 0; padding: 0 16px; }
.tt-map-wrap:empty { padding: 0; }
#ttMap { height: 260px; border-radius: 12px; margin-top: 12px; background: var(--panel2); }
.tt-map-label {
  background: rgba(11,11,13,0.85); color: #fff; border: none; border-radius: 4px;
  padding: 1px 5px; font-size: 9px; font-weight: 700; box-shadow: none;
}
.tt-map-label::before { display: none; }
.tt-stops { padding-top: 4px; }
.stop-item { padding: 6px 16px; border-bottom: 1px solid var(--border); cursor: pointer; }
.stop-item:last-child { border-bottom: none; }
.stop-item.past { opacity: 0.55; }
.stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
.stop-item.next { background: rgba(34,197,94,0.12); border-left: 3px solid var(--green); padding-left: 13px; }
/* Tapping a stop — in the list or on the map — always wins visually, same
   rule the LIRR board uses for its own tap-to-highlight. */
.stop-item.selected { background: rgba(250,204,21,0.16); border-left: 3px solid #facc15; padding-left: 13px; }
.stop-item.selected .stop-name { color: #facc15; font-weight: 700; }
.stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
.stop-status.next { color: var(--green); }
.stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
.stt-label { color: var(--text3); font-weight: 600; }
.stt-time { color: var(--text1); font-weight: 800; }
.stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
.stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
.stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
.stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
.stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
.tt-empty { text-align: center; color: var(--text3); font-size: 12px; font-style: italic; padding: 16px 0; }
</style>
</head>
<body>
<div id="app">

  <div class="tp-topbar">
    <a class="tp-back" href="/trains" aria-label="Back to the train board">&larr;</a>
    <select class="tp-station-select" id="stationSelect" aria-label="Reference station">
      ${NJT_BOARD_STATION_ORDER.map((code) =>
        `<option value="${code}"${code === NJT_DEFAULT_STATION ? " selected" : ""}>${NJT_BOARD_STATIONS[code]}</option>`
      ).join("")}
    </select>
  </div>

  <div class="tp-hero">
    <div class="tp-hero-frame">
      <div class="tp-hero-skyline" id="heroSkyline" aria-hidden="true"></div>
      <img class="tp-hero-img" id="heroTrainImg" src="/njtherotrain.png?v=${logoVersion("njtherotrain.png")}" alt="NJ Transit">
    </div>
  </div>

  <div class="tp-navrow">
    <a class="tp-nav-link" href="/trains">Amtrak</a>
    <a class="tp-nav-link" href="/lirr-board">LIRR</a>
    <a class="tp-nav-link" href="/njt-map">NJT Map</a>
  </div>

  <div class="board-card">
    <div class="board-hdr"><span class="board-title" id="depTitle">Departures</span><span class="board-clock" id="depClock">&mdash;</span></div>
    <div class="board-cols"><span class="c-time">Time</span><span class="c-train">No. Train</span><span class="c-to">To</span><span class="c-status">Status</span></div>
    <div class="board-body" id="depBody"><div class="board-empty">Loading&hellip;</div></div>
    <div class="board-ftr">
      <button class="board-more" data-more="dep">More</button>
      <span id="depDate">&mdash;</span>
    </div>
  </div>

  <div class="board-card">
    <div class="board-hdr"><span class="board-title">Arrivals</span><span class="board-clock" id="arrClock">&mdash;</span></div>
    <div class="board-cols"><span class="c-time">Time</span><span class="c-train">No. Train</span><span class="c-to">From</span><span class="c-status">Status</span></div>
    <div class="board-body" id="arrBody"><div class="board-empty">Loading&hellip;</div></div>
    <div class="board-ftr">
      <button class="board-more" data-more="arr">More</button>
      <span id="arrDate">&mdash;</span>
    </div>
  </div>

</div>

<div class="tt-sheet" id="ttSheet" role="dialog" aria-modal="true" aria-label="Train details">
  <div class="tt-scrim" id="ttScrim"></div>
  <div class="tt-panel">
    <div class="tt-head" id="ttHead">
      <div class="tt-grip"></div>
      <button class="tt-close" id="ttClose" aria-label="Close">&times;</button>
      <div class="tt-wedge-info" id="ttWedgeInfo"></div>
      <div class="tt-title" id="ttTitle"></div>
      <div class="tt-sub" id="ttSub"></div>
      <div class="train-detail-position" id="ttPosition"></div>
    </div>
    <div class="tt-map-wrap" id="ttMapWrap"></div>
    <div class="tt-body" id="ttBody"></div>
  </div>
</div>

<script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
<script>
(function () {
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"\\u0027]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\\u0027": "&#39;" }[c];
    });
  }
  function fmtBoardTime(ms) {
    if (ms == null) return "\\u2014";
    var s = new Date(ms).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
    if (s.slice(0, 3) === "24:") s = "00:" + s.slice(3);
    return s;
  }

  // ---------- hero skyline: day / golden-hour / night, by NYC's real
  // sunrise & sunset — same solar math and the same three skyline images
  // as the Amtrak/LIRR board pages, just the train sprite differs. ----------
  (function () {
    var NYC_LAT = 40.7128, NYC_LON = -74.0060;
    var rad = Math.PI / 180;
    var dayMs = 1000 * 60 * 60 * 24;
    var J1970 = 2440588, J2000 = 2451545;
    var e = rad * 23.4397;
    function toDays(date) { return date.valueOf() / dayMs - 0.5 + J1970 - J2000; }
    function solarMeanAnomaly(d) { return rad * (357.5291 + 0.98560028 * d); }
    function eclipticLongitude(M) {
      var C = rad * (1.9148 * Math.sin(M) + 0.0200 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
      var P = rad * 102.9372;
      return M + C + P + Math.PI;
    }
    function declination(l) { return Math.asin(Math.sin(l) * Math.sin(e)); }
    function julianCycle(d, lw) { return Math.round(d - 0.0009 - lw / (2 * Math.PI)); }
    function approxTransit(Ht, lw, n) { return 0.0009 + (Ht + lw) / (2 * Math.PI) + n; }
    function solarTransitJ(ds, M, L) { return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L); }
    function hourAngle(h, phi, d) { return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(d)) / (Math.cos(phi) * Math.cos(d))); }
    function getSunTimes(date, lat, lng) {
      var lw = rad * -lng, phi = rad * lat, d = toDays(date);
      var n = julianCycle(d, lw), ds = approxTransit(0, lw, n);
      var M = solarMeanAnomaly(ds), L = eclipticLongitude(M), dec = declination(L);
      var Jnoon = solarTransitJ(ds, M, L);
      var h0 = -0.833 * rad;
      var w = hourAngle(h0, phi, dec);
      var Jset = solarTransitJ(approxTransit(w, lw, n), M, L);
      var Jrise = Jnoon - (Jset - Jnoon);
      var toMs = function (j) { return (j + 0.5 - J1970) * dayMs; };
      return { sunrise: toMs(Jrise), sunset: toMs(Jset) };
    }

    var SKYLINE_DAY = "/amtrakskyline.jpg?v=${logoVersion("amtrakskyline.jpg")}";
    var SKYLINE_DUSK = "/amtrakskylinedusk.jpg?v=${logoVersion("amtrakskylinedusk.jpg")}";
    var SKYLINE_NIGHT = "/amtrakskylinenight.jpg?v=${logoVersion("amtrakskylinenight.jpg")}";
    var heroSkylineEl = document.getElementById("heroSkyline");
    function updateHeroSkyline() {
      var now = Date.now();
      var events = [];
      [-1, 0, 1].forEach(function (dayOffset) {
        var t = getSunTimes(new Date(now + dayOffset * dayMs), NYC_LAT, NYC_LON);
        events.push({ t: t.sunrise, type: "sunrise" });
        events.push({ t: t.sunset, type: "sunset" });
      });
      events.sort(function (a, b) { return a.t - b.t; });
      var prev = null, next = null;
      events.forEach(function (ev) {
        if (ev.t <= now) prev = ev;
        if (ev.t > now && !next) next = ev;
      });
      var afterPrevGolden = prev && (now - prev.t) <= (prev.type === "sunrise" ? 60 : 10) * 60000;
      var beforeNextGolden = next && (next.t - now) <= (next.type === "sunrise" ? 60 : 90) * 60000;
      var src = (afterPrevGolden || beforeNextGolden) ? SKYLINE_DUSK
        : (prev && prev.type === "sunrise") ? SKYLINE_DAY
        : SKYLINE_NIGHT;
      heroSkylineEl.style.backgroundImage = "url('" + src + "')";
    }
    updateHeroSkyline();
    setInterval(updateHeroSkyline, 60000);
  })();

  (function () {
    var heroTrainEl = document.getElementById("heroTrainImg");
    function playHeroAnim() { heroTrainEl.classList.add("hero-ready"); }
    if (heroTrainEl.complete && heroTrainEl.naturalWidth > 0) playHeroAnim();
    else heroTrainEl.addEventListener("load", playHeroAnim);
  })();

  // ---------- NJ Transit Departures / Arrivals ----------

  var STATION_NAMES = ${JSON.stringify(NJT_BOARD_STATIONS)};
  var STATION_CODES = ${JSON.stringify(Object.keys(NJT_BOARD_STATIONS))};
  var urlStation = new URL(location.href).searchParams.get("station");
  var state = {
    departures: [], arrivals: [], enabled: true,
    station: STATION_CODES.indexOf(urlStation) !== -1 ? urlStation : "${NJT_DEFAULT_STATION}",
  };

  // Real NJT route names run long enough that even after stripping a
  // trailing " Line" ("Morris & Essex", "Montclair-Boonton", "Atlantic City
  // Rail") the train/line column and the To column can't both fit on one
  // line without truncating one of them — there just isn't enough combined
  // width for "6925 Morris & Essex" and "Long Branch" side by side. NJT's
  // own GTFS already ships a short code per route (route_short_name) built
  // for exactly this; used directly for anything beyond the two names the
  // user specifically asked to see spelled out (NEC, NJ Coast).
  var NJT_ROUTE_ABBR = {
    "Northeast Corridor": "NEC",
    "North Jersey Coast Line": "NJ Coast",
  };
  function shortRouteName(name, shortName) {
    if (!name) return name;
    if (NJT_ROUTE_ABBR[name]) return NJT_ROUTE_ABBR[name];
    return shortName || name.replace(/ Line$/, "");
  }
  // Same idea for the destination/origin column. A plain " Station" suffix
  // strip isn't enough on its own — a few real termini among the lines this
  // board covers don't read as the place a rider expects at all, so those
  // get an explicit short form first; anything else just loses its
  // redundant trailing " Station". Keys are the raw GTFS stop_name exactly
  // as NJT's feed spells it (all-caps, no transform applied before this) —
  // these previously used guessed names that never matched anything real
  // and silently never fired.
  // Values stay upper case — every other station name on this board is the
  // feed's own raw (already upper case) stop_name shining straight through
  // shortStopName's fallback, so a mixed-case override here was the one
  // name on the board that looked different from the rest.
  var NJT_STOP_ABBR = {
    "30TH ST. PHL.": "PHILADELPHIA",
    "NEW YORK PENN STATION": "NY PENN",
  };
  function shortStopName(name) {
    if (!name) return name;
    if (NJT_STOP_ABBR[name]) return NJT_STOP_ABBR[name];
    return name.replace(/ Station$/, "");
  }

  // NJT's own "X · in Nm" delay format ran noticeably wider than the time
  // Amtrak's equivalent board shows, which was the real reason the status
  // column needed a second line — same fix as the Amtrak board: just the
  // adjusted time, no separate countdown.
  function njtStatus(row) {
    if (row.state === "departed") return { text: "Departed", cls: "gone" };
    if (row.state === "arrived") return { text: "Arrived", cls: "gone" };
    if (row.state === "delayed") return { text: fmtBoardTime(row.atMs), cls: "delayed" };
    if (row.state === "scheduled") return { text: "On Time", cls: "scheduled" };
    return { text: "On Time", cls: "" };
  }

  // Real NJT station codes (from stops.txt, same ones NJT_BOARD_STATIONS
  // uses) — not every train that leaves a given station touches these, so a
  // small badge next to the destination flags "this one does" the same way
  // the LIRR board flags a train that runs via Jamaica for JFK. Small
  // circular icons (a plane, a circled "S") rather than text pills — both
  // narrower (so they fit beside the train number without crowding out the
  // route name) and what was actually asked for.
  var SEC_STOP_CODE = "38187";
  var EWR_STOP_CODE = "37953";
  var EWR_PLANE_SVG = '<svg width="8" height="8" viewBox="0 0 24 24" fill="#fff" xmlns="http://www.w3.org/2000/svg">' +
    '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2.5 1.5V22l4-1 4 1v-1.5L13 19v-5.5z"/></svg>';

  function stationBadgesHTML(row) {
    if (!row.stations || !row.stations.length) return "";
    var html = "";
    // row.stations is the whole trip in stop order, so a transfer point
    // earlier in that list than the board's own reference station is one
    // this train has already passed by the time it's here — flagging it
    // would be telling a rider at Secaucus they can still catch a train
    // the train left behind several stops ago. Only a transfer point still
    // later in the list (still ahead of where this row is right now) earns
    // the badge.
    var curIdx = row.stations.findIndex(function (s) { return s.code === state.station; });
    var secIdx = row.stations.findIndex(function (s) { return s.code === SEC_STOP_CODE; });
    var ewrIdx = row.stations.findIndex(function (s) { return s.code === EWR_STOP_CODE; });
    var hasSec = secIdx !== -1 && (curIdx === -1 || secIdx > curIdx);
    var hasEwr = ewrIdx !== -1 && (curIdx === -1 || ewrIdx > curIdx);
    if (hasSec) html += '<span class="board-badge sec" title="Stops at Secaucus">S</span>';
    if (hasEwr) html += '<span class="board-badge ewr" title="Stops at Newark Airport">' + EWR_PLANE_SVG + '</span>';
    // Grouped in one nowrap wrapper so the two icons can never land on
    // different lines from each other — the pair moves as a unit.
    return html ? '<span class="c-badges">' + html + '</span>' : '';
  }

  // Which contrasting line (light or dark) actually shows up against a
  // given row color — called only once boardRowHTML has already decided
  // a separator is needed at all (see nextRowBg there), so this just
  // picks the side of the color that reads against it, not whether one
  // is needed.
  function rowSeparatorFor(hex) {
    var r = parseInt(hex.slice(0, 2), 16);
    var g = parseInt(hex.slice(2, 4), 16);
    var b = parseInt(hex.slice(4, 6), 16);
    var lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum < 128 ? "1px solid rgba(255,255,255,0.3)" : "1px solid rgba(0,0,0,0.3)";
  }

  function boardRowHTML(row, idx, kind, nextRowBg) {
    var status = njtStatus(row);
    // Unlike the Amtrak board's small fixed service-type palette, NJT's own
    // GTFS already supplies a distinct official color per rail line
    // (route_color/route_text_color) — used directly, full-width per row,
    // rather than bucketed into a small palette or reduced to an accent bar.
    var rowbg = "#" + (row.color || "0039a6");
    var rowfg = "#" + (row.textColor || "ffffff");
    // Two differently-colored rows already read apart from each other
    // with no line needed — only when this row and the one right below
    // it would otherwise be the exact same color (the same line running
    // twice in a row) does the boundary between them actually vanish.
    var rowborder = (nextRowBg && nextRowBg.toLowerCase() === rowbg.toLowerCase())
      ? rowSeparatorFor(rowbg.replace("#", ""))
      : "none";
    return '<div class="board-row" data-kind="njt" data-event="' + kind + '" data-idx="' + idx + '" style="--rowbg:' + rowbg + '; --rowfg:' + rowfg + '; --rowborder:' + rowborder + ';">' +
      '<span class="c-time">' + fmtBoardTime(row.schedMs) + '</span>' +
      '<span class="c-train"><span class="nm">' + esc(row.trainNum) + " " + esc(shortRouteName(row.routeName, row.routeShortName)) + '</span>' + stationBadgesHTML(row) + '</span>' +
      '<span class="c-to"><span class="c-to-name">' + esc(shortStopName(row.other)) + '</span></span>' +
      '<span class="c-status">' +
        (row.track ? '<span class="trk">Trk ' + esc(row.track) + '</span>' : '') +
        '<span class="status-text ' + status.cls + '">' + status.text + '</span>' +
      '</span>' +
      '</div>';
  }

  var BOARD_COLLAPSED_ROWS = 5;
  var boardExpanded = { dep: false, arr: false };

  function renderBoard(bodyId, rows, kind) {
    var el = document.getElementById(bodyId);
    var moreBtn = document.querySelector('.board-more[data-more="' + kind + '"]');
    if (!state.enabled) {
      el.innerHTML = '<div class="board-empty">NJ Transit API not configured yet.</div>';
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }
    if (!rows.length) {
      el.innerHTML = state.warming
        ? '<div class="board-empty">Loading NJ Transit schedule&hellip;</div>'
        : '<div class="board-empty">No ' + (kind === "dep" ? "departures" : "arrivals") + ' from NJ Transit in this window.</div>';
      if (moreBtn) moreBtn.style.display = "none";
      return;
    }
    var expanded = boardExpanded[kind];
    var visible = expanded ? rows : rows.slice(0, BOARD_COLLAPSED_ROWS);
    var bgs = visible.map(function (r) { return "#" + (r.color || "0039a6"); });
    el.innerHTML = visible.map(function (r, i) { return boardRowHTML(r, i, kind, bgs[i + 1]); }).join("");
    if (moreBtn) {
      if (rows.length > BOARD_COLLAPSED_ROWS) {
        moreBtn.style.display = "inline-block";
        moreBtn.textContent = expanded ? "Show fewer" : "More";
      } else {
        moreBtn.style.display = "none";
      }
    }
  }

  function loadNjtBoard() {
    var forStation = state.station;
    fetch("/api/njt-board?station=" + forStation).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.enabled) {
        state.enabled = false;
        renderBoard("depBody", [], "dep");
        renderBoard("arrBody", [], "arr");
        return;
      }
      if (d.station !== state.station) return;
      state.enabled = true;
      state.departures = d.departures || [];
      state.arrivals = d.arrivals || [];
      state.warming = !!d.warming;
      renderBoard("depBody", state.departures, "dep");
      renderBoard("arrBody", state.arrivals, "arr");
      if (openTrain) reopenIfStillOpen();
    }).catch(function (e) {
      document.getElementById("depBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
      document.getElementById("arrBody").innerHTML = '<div class="board-empty">' + esc(e.message) + '</div>';
    });
  }

  function updateDepTitle() {
    document.getElementById("depTitle").textContent = (STATION_NAMES[state.station] || "") + " Departures";
  }

  var stationSelectEl = document.getElementById("stationSelect");
  stationSelectEl.value = state.station;
  stationSelectEl.addEventListener("change", function () {
    state.station = stationSelectEl.value;
    boardExpanded.dep = false;
    boardExpanded.arr = false;
    if (openTrain) closeTrain();
    var url = new URL(location.href);
    url.searchParams.set("station", state.station);
    history.replaceState(null, "", url);
    document.getElementById("depBody").innerHTML = '<div class="board-empty">Loading&hellip;</div>';
    document.getElementById("arrBody").innerHTML = '<div class="board-empty">Loading&hellip;</div>';
    updateDepTitle();
    loadNjtBoard();
  });
  updateDepTitle();

  function tickClocks() {
    var now = new Date();
    var t = now.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
    if (t.slice(0, 3) === "24:") t = "00:" + t.slice(3);
    var d = now.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "long", month: "long", day: "numeric", year: "numeric" });
    document.getElementById("depClock").textContent = t;
    document.getElementById("arrClock").textContent = t;
    document.getElementById("depDate").textContent = d;
    document.getElementById("arrDate").textContent = d;
  }
  tickClocks();
  setInterval(tickClocks, 1000);
  loadNjtBoard();
  setInterval(loadNjtBoard, 30000);

  // ---------- the detail sheet ----------

  var elSheet = document.getElementById("ttSheet");
  var elBody = document.getElementById("ttBody");
  var elTitle = document.getElementById("ttTitle");
  var elSub = document.getElementById("ttSub");
  var elPosition = document.getElementById("ttPosition");
  function setTtHead(titleHTML, subHTML, positionHTML) {
    elTitle.innerHTML = titleHTML;
    elSub.innerHTML = subHTML;
    elPosition.innerHTML = positionHTML || "";
  }
  // Detail-sheet header photo pool — fetched once per page load from an
  // njt/ folder beside this repo's bitcoin/ folder (see /api/njt-photos);
  // a file dropped in or removed there takes effect on the next page
  // load, no deploy needed. Empty until the fetch resolves, which is
  // fine — a sheet opened in that brief window just shows no photo
  // rather than waiting on it.
  var ttNjtPhotos = [];
  fetch("/api/njt-photos").then(function (r) { return r.json(); }).then(function (d) {
    ttNjtPhotos = (d && d.photos) || [];
  }).catch(function () {});
  // The last few photos shown, oldest first — excluded from the next
  // pick so reopening sheets back-to-back doesn't keep putting the same
  // one or two back up.
  var ttPhotoHistory = [];
  function pickNjtPhoto() {
    if (!ttNjtPhotos.length) return null;
    var avoid = ttPhotoHistory.slice(-Math.min(3, ttNjtPhotos.length - 1));
    var candidates = ttNjtPhotos.filter(function (p) { return avoid.indexOf(p) === -1; });
    if (!candidates.length) candidates = ttNjtPhotos;
    var pick = candidates[Math.floor(Math.random() * candidates.length)];
    ttPhotoHistory.push(pick);
    if (ttPhotoHistory.length > 6) ttPhotoHistory.shift();
    return pick;
  }
  function applyNjtHeaderPhoto(elHead) {
    var photo = pickNjtPhoto();
    if (photo) {
      elHead.classList.add("has-photo");
      elHead.style.setProperty("--tt-photo", 'url("/njt-photos/' + encodeURIComponent(photo) + '")');
    } else {
      elHead.classList.remove("has-photo");
      elHead.style.removeProperty("--tt-photo");
    }
  }
  var openTrain = null; // { event, idx } — kept so a live poll can re-render it
  var ttMap = null;
  var ttStopMarkers = {}; // station index (into row.stations) -> { marker, name }
  var ttRouteColor = "#0039a6";
  // true only for the render that follows a fresh tap — see openDetail.
  var ttMapJustOpened = false;
  // The tight bounds (train + nearest few stations) the 3-second zoom-in
  // last settled on; re-applied on a board-refresh re-render instead of
  // resetting back out to the wide route view. Reset to null on a fresh
  // open so each newly-opened train gets the full wide-then-tight sequence.
  var ttTightBounds = null;
  // Whether the rider has actually touched this map (pinch/scroll/drag/
  // double-tap) since it was opened — once true, a board-refresh re-render
  // restores the rider's own last view instead of re-applying ttTightBounds,
  // which was otherwise overriding whatever they'd deliberately zoomed or
  // panned to moments earlier.
  var ttUserAdjustedView = false;
  function ttCaptureView() {
    if (!ttMap || !ttUserAdjustedView) return null;
    return { center: ttMap.getCenter(), zoom: ttMap.getZoom() };
  }
  function ttWatchUserInteraction() {
    var el = ttMap.getContainer();
    var mark = function () { ttUserAdjustedView = true; };
    ["wheel", "touchstart", "mousedown", "dblclick"].forEach(function (evt) {
      el.addEventListener(evt, mark, { passive: true });
    });
  }
  function tightBoundsAround(stops, centerIdx, livePt) {
    if (!stops.length) return null;
    var idx = centerIdx == null || centerIdx < 0 ? stops.length - 1 : Math.min(centerIdx, stops.length - 1);
    var lo = Math.max(0, idx - 2), hi = Math.min(stops.length - 1, idx + 2);
    var pts = [];
    for (var i = lo; i <= hi; i++) pts.push([stops[i].lat, stops[i].lon]);
    if (livePt) pts.push(livePt);
    return L.latLngBounds(pts);
  }
  // The midpoint of two bounds' corners — used for the "medium" zoom stage
  // that sits between a freshly-opened sheet's full-route view and the
  // train's own tight neighborhood, so the eye isn't asked to jump straight
  // from one extreme to the other in a single cut.
  function interpolateBounds(a, b, t) {
    var aSW = a.getSouthWest(), aNE = a.getNorthEast();
    var bSW = b.getSouthWest(), bNE = b.getNorthEast();
    return L.latLngBounds(
      [aSW.lat + (bSW.lat - aSW.lat) * t, aSW.lng + (bSW.lng - aSW.lng) * t],
      [aNE.lat + (bNE.lat - aNE.lat) * t, aNE.lng + (bNE.lng - aNE.lng) * t]
    );
  }
  function closeTrain() {
    elSheet.classList.remove("on");
    document.body.style.overflow = "";
    openTrain = null;
  }
  document.getElementById("ttClose").addEventListener("click", closeTrain);
  document.getElementById("ttScrim").addEventListener("click", closeTrain);
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && elSheet.classList.contains("on")) closeTrain(); });

  function stopDelayMin(schedMs, actualMs) {
    if (schedMs == null || actualMs == null) return null;
    return Math.round((actualMs - schedMs) / 60000);
  }
  function deltaBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
    if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
    return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
  }
  function stopTimeHTML(label, schedMs, actualMs) {
    var ms = actualMs != null ? actualMs : schedMs;
    if (ms == null) return "";
    return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + fmtBoardTime(ms) + '</span>' +
      (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(stopDelayMin(schedMs, actualMs)));
  }
  function statusBadgeHTML(delayMin) {
    if (delayMin == null) return "";
    if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
    if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
    return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
  }
  // "Departed"/"arrived" is a real state the plain on-time/late/very-late
  // tiers above have no room for — shown as its own plain badge instead of
  // forcing a delay figure that would otherwise look like still-in-progress.
  function rowStatusBadgeHTML(row, delayMin) {
    if (row.state === "departed" || row.state === "arrived") {
      return '<span class="train-status-badge gone">' + (row.state === "departed" ? "Departed" : "Arrived") + '</span>';
    }
    return statusBadgeHTML(delayMin);
  }
  // The header's own color wedge carries the upcoming stop (same
  // "Next"/"Arrived" wording and meaning as the stop list just below it) —
  // same treatment Amtrak's own detail sheet uses, replacing the old
  // "Between X and Y" line, which read as "Between X and X" for a train
  // still at its origin. NJT carries no mph telemetry, so velocity/heading
  // always come in null here and the speed line never appears.
  function wedgeInfoHTML(stations, nextIdx, velocity, heading) {
    if (!stations || !stations.length) return "";
    var atIdx = nextIdx === -1 ? stations.length - 1 : nextIdx;
    var tag = nextIdx === -1 ? "Arrived" : "Next";
    var html = '<div class="tt-wedge-next-tag">' + tag + '</div>' +
      '<div class="tt-wedge-next">' + esc(stations[atIdx].name) + '</div>';
    if (velocity != null) {
      html += '<div class="tt-wedge-speed">' + Math.round(velocity) + ' mph' + (heading ? ' ' + esc(heading) : '') + '</div>';
    }
    return html;
  }
  // Same flat stop list (and the next-stop-in-green call-out) the live map
  // pages' own train-detail sheet already uses — no "show earlier stops"
  // toggle; timesHTMLFor(stop, i) supplies just the time portion.
  function renderStopsList(stations, nextIdx, timesHTMLFor) {
    var stopsEl = document.getElementById("ttStops");
    if (!stopsEl) return;
    if (!stations || !stations.length) {
      stopsEl.innerHTML = '<div class="tt-empty">No station list available.</div>';
      return;
    }
    stopsEl.innerHTML = stations.map(function (s, i) {
      var isPast = nextIdx === -1 ? true : i < nextIdx;
      var isNext = i === nextIdx;
      var cls = (isPast ? " past" : "") + (isNext ? " next" : "");
      var timesHTML = timesHTMLFor(s, i);
      return '<div class="stop-item' + cls + '" data-stop-idx="' + i + '">' +
        '<div class="stop-row-top">' +
          '<span class="stop-name">' + esc(s.name) + '</span>' +
          (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
        '</div>' +
        '<div class="stop-times">' + (timesHTML || "&mdash;") + '</div>' +
      '</div>';
    }).join("");
  }

  // Auto-positions the sheet (map + stops share one scroll container) so
  // the next stop lands near the top of the visible area with its previous
  // couple of stops still showing above it.
  function scrollStopsIntoView(nextIdx) {
    var idx = nextIdx <= 0 ? 0 : Math.max(0, nextIdx - 2);
    var el = document.querySelector('#ttStops .stop-item[data-stop-idx="' + idx + '"]');
    if (el) setTimeout(function () { el.scrollIntoView({ block: "start" }); }, 0);
  }

  function njtStopBest(s) {
    var arr = s.arrMs != null ? s.arrMs : s.schedArrMs;
    var dep = s.depMs != null ? s.depMs : s.schedDepMs;
    return { arr: arr, dep: dep };
  }

  // Normal (unselected) dot style for a stop's map marker — pulled out so
  // both the initial render and focusStop()'s "reset everything else" pass
  // use the exact same rule for what "not selected" looks like.
  function njtMarkerDotStyle() {
    return { radius: 4.5, color: "#000", weight: 1.5, fillColor: ttRouteColor, fillOpacity: 1 };
  }

  // Tapping a stop — in the list or on the map — highlights it in both
  // places and zooms the map in on it, instead of leaving the two views
  // disconnected from each other. Mirrors the LIRR board's focusStop().
  function focusStop(i) {
    var rm = ttStopMarkers[i];
    if (!rm) return;
    Object.keys(ttStopMarkers).forEach(function (k) { ttStopMarkers[k].marker.setStyle(njtMarkerDotStyle()); });
    rm.marker.setStyle({ radius: 8, color: "#000", weight: 2.5, fillColor: "#facc15", fillOpacity: 1 });
    rm.marker.bringToFront();
    if (ttMap) ttMap.flyTo(rm.marker.getLatLng(), Math.max(ttMap.getZoom(), 14), { duration: 0.5 });
    document.querySelectorAll(".stop-item.selected").forEach(function (el) { el.classList.remove("selected"); });
    var rowEl = document.querySelector('.stop-item[data-stop-idx="' + i + '"]');
    if (rowEl) {
      rowEl.classList.add("selected");
      rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }
  function renderNjtDetail(row) {
    var routeStops = (row.stations || []).filter(function (s) { return s.lat != null && s.lon != null; });
    var hasVehicle = row.vehicle && row.vehicle.lat != null && row.vehicle.lon != null;
    var showMap = routeStops.length >= 2 || hasVehicle;
    ttRouteColor = "#" + (row.color || "0039a6");
    var elHead = document.getElementById("ttHead");
    elHead.style.setProperty("--tt-accent", ttRouteColor);
    elHead.style.setProperty("--tt-head-fg", "#" + (row.textColor || "ffffff"));
    // A live board refresh re-renders whichever sheet is already open
    // through this same function, so the photo is only (re)picked on a
    // genuinely fresh tap — ttMapJustOpened is already exactly that
    // signal, set in openDetail and still true the first time this runs.
    if (ttMapJustOpened) applyNjtHeaderPhoto(elHead);

    var now = Date.now();
    var nextIdx = -1;
    if (row.stations && row.stations.length) {
      for (var ni = 0; ni < row.stations.length; ni++) {
        var best = njtStopBest(row.stations[ni]);
        var ref = best.arr != null ? best.arr : best.dep;
        if (ref == null || now < ref) { nextIdx = ni; break; }
      }
    }
    var delayMin = stopDelayMin(row.schedMs, row.atMs);
    setTtHead(
      esc(row.trainNum) + " " + esc(row.routeName),
      "NJ Transit " + rowStatusBadgeHTML(row, delayMin),
      ""
    );
    document.getElementById("ttWedgeInfo").innerHTML = wedgeInfoHTML(row.stations, nextIdx, null, null);
    document.getElementById("ttMapWrap").innerHTML = showMap ? '<div id="ttMap"></div>' : "";
    elBody.innerHTML = '<div class="tt-stops" id="ttStops"></div>';

    renderStopsList(row.stations, nextIdx, function (s) {
      return [stopTimeHTML("Arr", s.schedArrMs, s.arrMs), stopTimeHTML("Dep", s.schedDepMs, s.depMs)].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
    });

    if (!showMap || !window.L) {
      if (ttMapJustOpened) { ttMapJustOpened = false; scrollStopsIntoView(nextIdx); }
      return;
    }
    // Deferred a tick so #ttMap actually exists in the DOM (it was just set
    // via innerHTML above) before Leaflet tries to measure it.
    setTimeout(function () {
      try {
        var ttSavedView = ttCaptureView();
        if (ttMap) { ttMap.remove(); ttMap = null; }
        ttStopMarkers = {};
        ttMap = L.map("ttMap", { zoomControl: false, attributionControl: false });
        L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(ttMap);
        var latlngs = routeStops.map(function (s) { return [s.lat, s.lon]; });
        if (latlngs.length >= 2) {
          // White halo underneath so the line/dots stay visible regardless of
          // what's under them on OSM's pale basemap, same convention as the
          // Amtrak board's own route map.
          L.polyline(latlngs, { color: "#ffffff", weight: 7, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
          L.polyline(latlngs, { color: ttRouteColor, weight: 4, opacity: 1, lineCap: "round", lineJoin: "round" }).addTo(ttMap);
        }
        var routeMarkers = [];
        row.stations.forEach(function (s, i) {
          if (s.lat == null || s.lon == null) return;
          L.circleMarker([s.lat, s.lon], { radius: 6, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
          var marker = L.circleMarker([s.lat, s.lon], njtMarkerDotStyle())
            .bindPopup(esc(s.name))
            .addTo(ttMap);
          marker.on("click", function () { focusStop(i); });
          var rm = { marker: marker, name: s.name, forceLabel: i === 0 || i === row.stations.length - 1 || s.code === state.station };
          routeMarkers.push(rm);
          ttStopMarkers[i] = rm;
        });
        // Endpoints and the board's own reference station always keep their
        // label; everything else only keeps one once it's far enough away (in
        // screen pixels, so this redoes itself on zoom/pan) from a label
        // that's already showing — same declutter rule the Amtrak board and
        // the LIRR live map both use for the same reason.
        var MIN_LABEL_PX = 46;
        function declutterLabels() {
          var shown = [];
          routeMarkers.forEach(function (rm) {
            rm.marker.unbindTooltip();
            var pt = ttMap.latLngToContainerPoint(rm.marker.getLatLng());
            var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
            if (rm.forceLabel || !tooClose) {
              shown.push(pt);
              rm.marker.bindTooltip(rm.name, { permanent: true, direction: "top", className: "tt-map-label", offset: [0, -4] });
            }
          });
        }
        var livePt = hasVehicle ? [row.vehicle.lat, row.vehicle.lon] : null;
        // nextIdx indexes row.stations; routeStops is its lat/lon-having
        // subset in the same order — matched back up by station code
        // rather than assumed to line up position-for-position.
        var routeNextIdx = (nextIdx !== -1 && row.stations[nextIdx])
          ? routeStops.findIndex(function (s) { return s.code === row.stations[nextIdx].code; })
          : -1;
        var tightBounds = routeStops.length ? tightBoundsAround(routeStops, routeNextIdx, livePt) : null;
        var wideBounds = latlngs.length >= 2 ? L.latLngBounds(latlngs) : null;
        if (latlngs.length >= 2) {
          ttMap.on("zoomend moveend", declutterLabels);
          ttWatchUserInteraction();
          if (ttSavedView) {
            ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
          } else if (ttTightBounds) {
            ttMap.fitBounds(ttTightBounds, { padding: [32, 32] });
          } else {
            ttMap.fitBounds(wideBounds, { padding: [24, 24] });
          }
          declutterLabels();
        } else if (ttSavedView) {
          ttMap.setView(ttSavedView.center, ttSavedView.zoom, { animate: false });
        } else if (livePt) {
          ttMap.setView(livePt, 11);
        }
        // The train's actual live GPS, when NJT's realtime feed has one for
        // this trip — bigger and higher-contrast than the fixed stop dots (a
        // white halo under a bright yellow dot), same convention the Amtrak
        // board and LIRR map use for "the one that moves". When NJT has no
        // GPS fix for this trip at all, row.vehicle is a schedule+delay
        // interpolated stand-in instead (see njtInterpolatePosition
        // server-side) — labeled "Estimated" rather than "Live" so it's
        // never mistaken for a real fix.
        if (hasVehicle) {
          L.circleMarker(livePt, { radius: 13, color: "#ffffff", weight: 0, fillColor: "#ffffff", fillOpacity: 1 }).addTo(ttMap);
          L.circleMarker(livePt, { radius: 9, color: "#000", weight: 2.5, fillColor: "#f5c518", fillOpacity: 1 })
            .bindTooltip(row.vehicle.estimated ? "Estimated position" : "Live position", { direction: "top" })
            .addTo(ttMap);
        }
        setTimeout(function () { if (ttMap) ttMap.invalidateSize(); }, 60);

        // Whole route first, then a medium pull-in at 1s, then a tight one
        // at 2s onto the train's own neighborhood — where it then stays
        // put, since ttTightBounds keeps every later refresh right there
        // instead of recomputing the wide fit. Only on the tap that opened
        // the sheet.
        if (ttMapJustOpened) {
          ttMapJustOpened = false;
          scrollStopsIntoView(nextIdx);
          if (tightBounds && wideBounds) {
            var mapAtOpen = ttMap;
            var mediumBounds = interpolateBounds(wideBounds, tightBounds, 0.5);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(mediumBounds, { padding: [32, 32], duration: 1 });
            }, 1000);
            setTimeout(function () {
              if (ttMap !== mapAtOpen) return;
              ttMap.flyToBounds(tightBounds, { padding: [32, 32], duration: 1 });
              ttTightBounds = tightBounds;
            }, 2000);
          }
        }
      } catch (e) {
        console.error("NJT train detail map failed to build:", e);
      }
    }, 0);
  }

  function openDetail(event, idx) {
    openTrain = { event: event, idx: idx };
    elSheet.classList.add("on");
    document.body.style.overflow = "hidden";
    ttMapJustOpened = true;
    ttTightBounds = null;
    ttUserAdjustedView = false;
    var row = (event === "dep" ? state.departures : state.arrivals)[idx];
    if (row) renderNjtDetail(row);
  }

  function reopenIfStillOpen() {
    if (!openTrain) return;
    var list = openTrain.event === "dep" ? state.departures : state.arrivals;
    if (openTrain.idx < list.length) renderNjtDetail(list[openTrain.idx]);
    else closeTrain(); // the train aged off the board while the sheet was open
  }

  document.addEventListener("click", function (e) {
    var more = e.target.closest("[data-more]");
    if (more) {
      var mkind = more.getAttribute("data-more");
      boardExpanded[mkind] = !boardExpanded[mkind];
      renderBoard(mkind === "dep" ? "depBody" : "arrBody", mkind === "dep" ? state.departures : state.arrivals, mkind);
      return;
    }
    // #ttStops gets replaced wholesale (elBody.innerHTML) every time a train
    // is opened or re-rendered, so a listener attached directly to it would
    // die the moment that happens — delegating from document instead, same
    // fix as every other "list gets rebuilt under you" spot in this app.
    var stopRow = e.target.closest(".stop-item");
    if (stopRow) {
      var stopIdx = stopRow.getAttribute("data-stop-idx");
      if (stopIdx != null) focusStop(+stopIdx);
      return;
    }
    var row = e.target.closest("[data-kind]");
    if (!row) return;
    var idx = +row.getAttribute("data-idx");
    openDetail(row.getAttribute("data-event"), idx);
  });
})();
</script>
</body>
</html>`;

// Systemwide live map for NJ Transit rail — same shell as the LIRR live map
// (/lirr-map), just pointed at NJT's own active-trains/stations endpoints.
// Every running trip is positioned by schedule+delay interpolation; a trip
// NJT's realtime feed currently has a real GPS fix for uses that instead
// (njtActiveTrains picks whichever's available server-side, so the client
// here just plots whatever lat/lon comes back either way).
const njtMapPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#000000">
<title>NJ Transit Live Map</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
  * { box-sizing: border-box; }
  :root {
    --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
    --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66;
    --green: #22c55e; --yellow: #f5c518; --red: #ef4444;
  }
  html, body { background: var(--bg); height: 100%; }
  body {
    margin: 0; padding: 0; -webkit-font-smoothing: antialiased;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  }
  #map { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: #0a0a0c; }
  #map .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9); }
  .back-btn {
    position: absolute; top: max(14px, env(safe-area-inset-top)); left: 14px; z-index: 1000;
    width: 34px; height: 34px; border-radius: 10px; background: var(--panel2); border: 1px solid var(--border);
    color: var(--text1); cursor: pointer; font-size: 16px; box-shadow: 0 2px 10px rgba(0,0,0,0.5);
    display: flex; align-items: center; justify-content: center;
  }
  .back-btn:active { background: var(--panel); }

  .train-detail {
    position: fixed; bottom: 0; left: 0; right: 0; background: var(--bg);
    border-top: 1px solid var(--border); border-radius: 16px 16px 0 0;
    box-shadow: 0 -4px 24px rgba(0,0,0,0.6); max-height: 78vh; overflow-y: auto;
    transform: translateY(100%); transition: transform 0.25s cubic-bezier(0.2,0.8,0.3,1); z-index: 900;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .train-detail.open { transform: translateY(0); }
  .tt-grip { width: 34px; height: 4px; border-radius: 3px; background: var(--border); margin: 7px auto 0; }
  .train-detail-header { padding: 8px 14px 8px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  /* NJT-only: a header photo picked client-side from the njt/ photo pool,
     same treatment the /trains and /njt-board detail sheets already use —
     this map's own sheet never had it. */
  .train-detail-header.has-photo {
    background-image:
      linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
      var(--tt-photo);
    background-size: cover;
    background-position: center;
  }
  .train-detail-title-wrap { min-width: 0; flex: 1; }
  .train-detail-title { font-size: 15.5px; font-weight: 800; color: var(--text1); }
  .train-detail-sub { font-size: 11.5px; color: var(--text2); margin-top: 3px; font-weight: 700; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; }
  .train-status-badge.ontime { background: rgba(34,197,94,0.16); color: var(--green); }
  .train-status-badge.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
  .train-status-badge.verylate { background: #ef4444; color: #fff; }
  .train-detail-position {
    font-size: 12px; color: var(--text1); font-weight: 600; margin-top: 6px;
    background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px;
  }
  .train-detail-position b { color: var(--yellow); }
  .train-detail-close {
    background: var(--panel2); border: 1px solid var(--border); color: var(--text2); cursor: pointer;
    font-size: 17px; line-height: 1; flex-shrink: 0; width: 26px; height: 26px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
  }
  .train-detail-close:active { background: var(--panel); color: var(--text1); }

  #trainRouteMap { height: 24vh; margin: 10px 14px 0; border-radius: 10px; overflow: hidden; background: var(--panel2); }
  #trainRouteMap .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9); }
  .station-label {
    background: rgba(11,11,13,0.85); color: #fff; border: none; border-radius: 4px;
    padding: 1px 5px; font-size: 9px; font-weight: 700; box-shadow: none;
  }
  .station-label::before { display: none; }

  .stops-list { padding: 4px 14px 14px; }
  .stop-item { padding: 6px 0; border-bottom: 1px solid var(--border); }
  .stop-item:last-child { border-bottom: none; }
  .stop-item.past { opacity: 0.5; }
  .stop-item.next {
    background: rgba(34,197,94,0.12); margin: 0 -14px; padding: 6px 14px;
    border-left: 3px solid var(--green);
  }
  .stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
  .stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
  .stop-status.next { color: var(--green); }
  .stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .stt-label { color: var(--text3); font-weight: 600; }
  .stt-time { color: var(--text1); font-weight: 800; }
  .stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
  .stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
  .stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
  .stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
  .stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
</style>
</head>
<body>
  <button class="back-btn" onclick="window.location.href='/njt-board'" title="Back">←</button>
  <div id="map"></div>
  <div class="train-detail" id="trainDetail">
    <div class="tt-grip"></div>
    <div class="train-detail-header" id="trainDetailHeader">
      <div class="train-detail-title-wrap">
        <div class="train-detail-title" id="trainTitle">Train</div>
        <div class="train-detail-sub" id="trainSubtitle"></div>
        <div class="train-detail-position" id="trainPosition"></div>
      </div>
      <button class="train-detail-close" onclick="document.getElementById('trainDetail').classList.remove('open')">×</button>
    </div>
    <div id="trainRouteMap"></div>
    <div class="stops-list" id="stopsList"></div>
  </div>

  <script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
  <script>
    let map = null;
    let markers = new Map();
    let selectedTripId = null;
    // true only for the showTrain() call that follows a genuine marker
    // tap — a live 10s poll re-renders whatever's already open through
    // the same function (see reopenIfStillOpen), and re-picking the photo
    // on every one of those would reshuffle it out from under someone
    // still looking at it.
    let mapJustOpened = false;
    // NJT detail-sheet header photo pool — fetched once per page load
    // from the njt/ folder beside this repo's bitcoin/ folder (see
    // /api/njt-photos); empty until the fetch resolves, which is fine —
    // a sheet opened in that brief window just shows no photo.
    let njtPhotoPool = [];
    fetch("/api/njt-photos").then(function (r) { return r.json(); }).then(function (d) {
      njtPhotoPool = (d && d.photos) || [];
    }).catch(function () {});
    // The last few photos shown, oldest first — excluded from the next
    // pick so reopening sheets back-to-back doesn't keep putting the same
    // one or two back up.
    let njtPhotoHistory = [];
    function pickNjtPhoto() {
      if (!njtPhotoPool.length) return null;
      const avoid = njtPhotoHistory.slice(-Math.min(3, njtPhotoPool.length - 1));
      let candidates = njtPhotoPool.filter(function (p) { return avoid.indexOf(p) === -1; });
      if (!candidates.length) candidates = njtPhotoPool;
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      njtPhotoHistory.push(pick);
      if (njtPhotoHistory.length > 6) njtPhotoHistory.shift();
      return pick;
    }
    function applyNjtHeaderPhoto() {
      const elHead = document.getElementById("trainDetailHeader");
      const photo = pickNjtPhoto();
      if (photo) {
        elHead.classList.add("has-photo");
        elHead.style.setProperty("--tt-photo", 'url("/njt-photos/' + encodeURIComponent(photo) + '")');
      } else {
        elHead.classList.remove("has-photo");
        elHead.style.removeProperty("--tt-photo");
      }
    }
    let latestTrains = [];
    let detailMapInstance = null;
    let stationMarkers = []; // { marker, name } — static layer, built once

    function esc(v) {
      return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
    }

    function formatTime(ms) {
      if (!ms) return "—";
      const d = new Date(ms);
      const h = String(d.getHours()).padStart(2, "0");
      const m = String(d.getMinutes()).padStart(2, "0");
      return h + ":" + m;
    }

    function createArrowMarker(lat, lon, bearing, color) {
      const b = bearing || 0;
      const svgString = '<svg width="30" height="30" viewBox="0 0 30 30" xmlns="http://www.w3.org/2000/svg">' +
        '<g transform="rotate(' + b + ' 15 15)">' +
        '<circle cx="15" cy="15" r="12" fill="' + color + '" stroke="white" stroke-width="1.5"/>' +
        '<polygon points="15,6 20,15 15,13 10,15" fill="white"/>' +
        '</g></svg>';

      const img = new Image();
      img.src = "data:image/svg+xml;base64," + btoa(svgString);
      return new L.Icon({ iconUrl: img.src, iconSize: [30, 30], iconAnchor: [15, 15] });
    }

    const COMPASS_LABELS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    function bearingToCompass(bearing) {
      if (bearing == null || !Number.isFinite(bearing)) return null;
      const idx = Math.round((((bearing % 360) + 360) % 360) / 22.5) % 16;
      return COMPASS_LABELS[idx];
    }

    // How late (minutes) a stop's actual time is against its own schedule —
    // null when there's no actual (live) time yet to compare against.
    function stopDelayMin(schedMs, actualMs) {
      if (schedMs == null || actualMs == null) return null;
      return Math.round((actualMs - schedMs) / 60000);
    }

    function deltaBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
      if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
      return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
    }

    // One stop's arrival/departure line: the actual (delay-adjusted) time
    // wins over scheduled whenever both exist, tagged with how late it ran;
    // a stop with only a schedule shows "(est)" instead of a delay badge.
    function stopTimeHTML(label, schedMs, actualMs) {
      const ms = actualMs != null ? actualMs : schedMs;
      if (ms == null) return "";
      const delayMin = stopDelayMin(schedMs, actualMs);
      return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + formatTime(ms) + '</span>' +
        (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(delayMin));
    }

    // Looks backward from the train's current position for the most recent
    // stop with both a schedule and an actual time, and uses that gap as
    // "how late is this train running right now" — falling back to the next
    // stop's own predicted arrival if the train hasn't left its first stop.
    function trainDelayMin(stations, nextIdx) {
      for (let i = Math.min(nextIdx, stations.length) - 1; i >= 0; i--) {
        const s = stations[i];
        const actual = s.depMs != null ? s.depMs : s.arrMs;
        const sched = s.depMs != null ? s.schedDepMs : s.schedArrMs;
        const d = stopDelayMin(sched, actual);
        if (d != null) return d;
      }
      if (nextIdx >= 0 && nextIdx < stations.length) {
        const s = stations[nextIdx];
        const actual = s.arrMs != null ? s.arrMs : s.depMs;
        const sched = s.schedArrMs != null ? s.schedArrMs : s.schedDepMs;
        return stopDelayMin(sched, actual);
      }
      return null;
    }

    function statusBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
      if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
      return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
    }

    // The small route map inside the detail sheet — stop-to-stop straight
    // lines, the train's own line color, and its current position as a dot
    // (real GPS when the server had one, interpolated otherwise — the
    // client doesn't need to know which, since njtActiveTrains already
    // picked for it).
    function renderTrainRouteMap(train) {
      if (detailMapInstance) { detailMapInstance.remove(); detailMapInstance = null; }
      const stations = train.stations || [];
      const pts = stations.filter(s => s.lat != null && s.lon != null).map(s => [s.lat, s.lon]);
      if (!pts.length) return;
      detailMapInstance = L.map("trainRouteMap", { zoomControl: false, attributionControl: false });
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(detailMapInstance);

      const routeColor = "#" + (train.color || "0039a6");
      L.polyline(pts, { color: routeColor, weight: 4 }).addTo(detailMapInstance);
      stations.forEach(s => {
        if (s.lat == null || s.lon == null) return;
        L.circleMarker([s.lat, s.lon], { radius: 5, color: "#fff", weight: 2, fillColor: routeColor, fillOpacity: 1 })
          .bindPopup(esc(s.name)).addTo(detailMapInstance);
      });
      if (train.lat != null && train.lon != null) {
        L.circleMarker([train.lat, train.lon], { radius: 9, color: "#fff", weight: 0, fillColor: "#fff", fillOpacity: 1 }).addTo(detailMapInstance);
        L.circleMarker([train.lat, train.lon], { radius: 6, color: "#000", weight: 2, fillColor: "#f5c518", fillOpacity: 1 })
          .bindTooltip(train.live ? "Live GPS position" : "Estimated position", { direction: "top" }).addTo(detailMapInstance);
      }
      detailMapInstance.fitBounds(L.latLngBounds(pts), { padding: [20, 20] });
      setTimeout(() => { if (detailMapInstance) detailMapInstance.invalidateSize(); }, 60);
    }

    function showTrain(train) {
      selectedTripId = train.tripId;
      document.getElementById("trainTitle").textContent = train.trainNum + " " + train.routeName;
      if (mapJustOpened) { applyNjtHeaderPhoto(); mapJustOpened = false; }

      const stations = train.stations || [];
      const now = Date.now();
      let nextIdx = -1;
      for (let i = 0; i < stations.length; i++) {
        const s = stations[i];
        const ref = s.arrMs != null ? s.arrMs : (s.schedArrMs != null ? s.schedArrMs : (s.depMs != null ? s.depMs : s.schedDepMs));
        if (ref == null || now < ref) { nextIdx = i; break; }
      }

      const dirLabel = bearingToCompass(train.heading);
      const subText = (dirLabel ? dirLabel + "-bound" : "Direction unavailable") + (train.live ? " · Live GPS" : "");
      const delayMin = stations.length ? trainDelayMin(stations, nextIdx) : null;
      document.getElementById("trainSubtitle").innerHTML = esc(subText) + " " + statusBadgeHTML(delayMin);

      const posEl = document.getElementById("trainPosition");
      if (!stations.length) {
        posEl.textContent = "";
      } else if (nextIdx === -1) {
        posEl.innerHTML = "Arrived at <b>" + esc(stations[stations.length - 1].name) + "</b>";
      } else if (nextIdx === 0) {
        posEl.innerHTML = "Not yet departed <b>" + esc(stations[0].name) + "</b>";
      } else {
        const prev = stations[nextIdx - 1], next = stations[nextIdx];
        const eta = next.arrMs != null ? next.arrMs : next.schedArrMs;
        posEl.innerHTML = "Between <b>" + esc(prev.name) + "</b> and <b>" + esc(next.name) + "</b>" + (eta != null ? " · due " + formatTime(eta) : "");
      }

      const stopsList = document.getElementById("stopsList");
      stopsList.innerHTML = "";

      stations.forEach(function (stop, i) {
        const isPast = nextIdx === -1 ? true : i < nextIdx;
        const isNext = i === nextIdx;
        const item = document.createElement("div");
        item.className = "stop-item" + (isPast ? " past" : "") + (isNext ? " next" : "");
        const timeLines = [
          stopTimeHTML("Arr", stop.schedArrMs, stop.arrMs),
          stopTimeHTML("Dep", stop.schedDepMs, stop.depMs),
        ].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
        item.innerHTML =
          '<div class="stop-row-top">' +
            '<span class="stop-name">' + esc(stop.name) + '</span>' +
            (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
          '</div>' +
          '<div class="stop-times">' + (timeLines || "&mdash;") + '</div>';
        stopsList.appendChild(item);
      });

      document.getElementById("trainDetail").classList.add("open");
      renderTrainRouteMap(train);
    }

    // A live poll shouldn't freeze an open sheet at whatever it showed when
    // it was tapped — re-render it with the freshly fetched data each time.
    function reopenIfStillOpen() {
      if (selectedTripId == null) return;
      if (!document.getElementById("trainDetail").classList.contains("open")) return;
      const train = latestTrains.find(function (t) { return t.tripId === selectedTripId; });
      if (train) showTrain(train);
      else document.getElementById("trainDetail").classList.remove("open"); // train finished its run
    }

    async function updateTrains() {
      try {
        const res = await fetch("/api/njt-active-trains");
        const trains = await res.json();
        latestTrains = trains;

        markers.forEach(m => map.removeLayer(m));
        markers.clear();

        for (const train of trains) {
          const color = "#" + (train.color || "0039a6");
          const icon = createArrowMarker(train.lat, train.lon, train.heading, color);
          const marker = L.marker([train.lat, train.lon], { icon })
            .addTo(map)
            .on("click", () => { mapJustOpened = true; showTrain(train); });
          markers.set(train.tripId, marker);
        }

        reopenIfStillOpen();
      } catch (e) {
        console.error("Failed to fetch trains:", e);
      }
    }

    // Every station as a small fixed dot, labeled once zoomed in enough that
    // the ~170 statewide names wouldn't just overlap into noise — re-run on
    // every zoom/pan since which labels fit changes with it, same declutter
    // technique the LIRR live map and the per-train route maps both use.
    var STATION_LABEL_MIN_ZOOM = 11;
    var MIN_LABEL_PX = 50;
    function declutterStationLabels() {
      var zoom = map.getZoom();
      if (zoom < STATION_LABEL_MIN_ZOOM) {
        stationMarkers.forEach(function (sm) { sm.marker.unbindTooltip(); });
        return;
      }
      var shown = [];
      stationMarkers.forEach(function (sm) {
        sm.marker.unbindTooltip();
        var pt = map.latLngToContainerPoint(sm.marker.getLatLng());
        var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
        if (!tooClose) {
          shown.push(pt);
          sm.marker.bindTooltip(sm.name, { permanent: true, direction: "top", className: "station-label", offset: [0, -3] });
        }
      });
    }

    async function loadStations() {
      try {
        const res = await fetch("/api/njt-stations");
        const stations = await res.json();
        stationMarkers = stations
          .filter(s => s.lat != null && s.lon != null)
          .map(s => {
            const marker = L.circleMarker([s.lat, s.lon], {
              radius: 3, color: "#aab0c0", weight: 1, fillColor: "#d8dce6", fillOpacity: 0.9,
            }).addTo(map);
            return { marker, name: s.name };
          });
        declutterStationLabels();
      } catch (e) {
        console.error("Failed to load stations:", e);
      }
    }

    function initMap() {
      // NJT's rail network spans the whole state (NYC down to Atlantic
      // City and Philadelphia, west to Hackettstown) — much wider than
      // LIRR's Long Island map, so this centers lower/wider (near Newark)
      // at a zoom that keeps the core NYC-Newark-Trenton corridor in frame
      // without cutting off the shore and Atlantic City lines entirely.
      map = L.map("map").setView([40.4, -74.4], 9);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(map);
      map.on("zoomend moveend", declutterStationLabels);

      loadStations();
      updateTrains();
      setInterval(updateTrains, 10000);
    }

    window.addEventListener("load", initMap);
  </script>
</body>
</html>`;

const amtrakNECMapPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#000000">
<title>NEC Trains</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
  * { box-sizing: border-box; }
  :root {
    --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
    --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66;
    --green: #22c55e; --yellow: #f5c518; --red: #ef4444;
  }
  html, body { background: var(--bg); height: 100%; }
  body {
    margin: 0; padding: 0; -webkit-font-smoothing: antialiased;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  }
  #map { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: #0a0a0c; }
  /* CartoDB's free dark tile endpoint now requires an API key (started
     showing a giant "API KEY REQUIRED" watermark instead of the map) — back
     to plain OpenStreetMap tiles, darkened with a CSS filter instead of
     relying on a third-party dark tile server at all. */
  #map .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9); }
  .back-btn {
    position: absolute; top: max(14px, env(safe-area-inset-top)); left: 14px; z-index: 1000;
    width: 34px; height: 34px; border-radius: 10px; background: var(--panel2); border: 1px solid var(--border);
    color: var(--text1); cursor: pointer; font-size: 16px; box-shadow: 0 2px 10px rgba(0,0,0,0.5);
    display: flex; align-items: center; justify-content: center;
  }
  .back-btn:active { background: var(--panel); }

  /* Slide-up detail sheet — same grip/scrim-free bottom-docked pattern used
     by the other train pages in this app, just dark instead of the old
     white card that clashed with everything else. The header itself is
     the exact same livery-stripe treatment (gradient + diagonal accent
     wedge in the route's color + glossy sheen + pulsing signal-light dot,
     optionally a rotating photo from the Amtrak/ pool) as the /trains and
     /amtrak-board detail sheets — this page used to be a flat gray panel
     with no connection to that design. */
  .train-detail {
    position: fixed; bottom: 0; left: 0; right: 0; background: var(--bg);
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -4px 24px rgba(0,0,0,0.6); max-height: 72vh; overflow-y: auto;
    transform: translateY(100%); transition: transform 0.25s cubic-bezier(0.2,0.8,0.3,1); z-index: 900;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .train-detail.open { transform: translateY(0); }
  .train-detail-header {
    background: linear-gradient(165deg, #11141f 0%, #1a2033 60%, #11141f 100%);
    border-radius: 16px 16px 0 0;
    padding: 8px 14px 38px;
    position: relative;
    overflow: hidden;
  }
  .train-detail-header::before {
    content: ""; position: absolute; inset: 0;
    background: var(--tt-accent, var(--panel2));
    clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
  }
  .train-detail-header::after {
    content: ""; position: absolute; inset: 0;
    background: linear-gradient(115deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 38%);
    clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
    mix-blend-mode: overlay;
  }
  .train-detail-header.has-photo {
    background-image:
      linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
      var(--tt-photo);
    background-size: cover;
    background-position: center;
  }
  .tt-grip { width: 34px; height: 4px; border-radius: 3px; background: rgba(255,255,255,0.22); margin: 0 auto 10px; position: relative; z-index: 1; }
  .train-detail-title-wrap { min-width: 0; flex: 1; }
  .train-detail-title { font-size: 15.5px; font-weight: 800; color: #fff; text-shadow: 0 1px 3px rgba(0,0,0,0.5); position: relative; z-index: 1; }
  .train-detail-title::before {
    content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 3px;
    background: var(--tt-accent, var(--yellow)); margin-right: 7px; vertical-align: 1px;
    animation: ttSignalPulse 2.4s ease-in-out infinite;
  }
  @keyframes ttSignalPulse {
    0%, 100% { box-shadow: 0 0 5px 0px var(--tt-accent, transparent); }
    50% { box-shadow: 0 0 9px 3px var(--tt-accent, transparent); }
  }
  .train-detail-sub {
    font-size: 11.5px; color: rgba(255,255,255,0.8); opacity: 0.85; margin-top: 3px; font-weight: 700;
    display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
    position: relative; z-index: 1; text-shadow: 0 1px 2px rgba(0,0,0,0.4);
  }
  .train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; opacity: 1; }
  .train-status-badge.ontime { background: rgba(34,197,94,0.22); color: #d7ffe8; }
  .train-status-badge.late { background: rgba(245,197,24,0.25); color: #fff6d6; }
  .train-status-badge.verylate { background: #ef4444; color: #fff; }
  .train-detail-position {
    font-size: 12px; color: #fff; font-weight: 600; margin-top: 8px;
    background: rgba(0,0,0,0.3); border-radius: 8px; padding: 6px 10px;
    position: relative; z-index: 1;
  }
  .train-detail-position:empty { display: none; }
  .train-detail-position b { color: #fff; }
  /* The old "Between X and Y" line is gone — the upcoming stop and speed
     move up into the header's own color wedge instead. */
  .train-detail-wedge-info {
    position: absolute; right: 14px; bottom: 12px; z-index: 1;
    max-width: 60%;
    text-align: right; color: var(--tt-head-fg, #fff);
  }
  .train-detail-wedge-next-tag {
    font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
    color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.5);
  }
  .train-detail-wedge-next {
    display: inline-block;
    font-size: 9px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; margin-top: 4px;
    background: rgba(0,0,0,0.3); border-radius: 4px; padding: 2px 8px;
    overflow-wrap: break-word;
    text-shadow: 0 1px 2px rgba(0,0,0,0.5);
  }
  .train-detail-wedge-speed {
    font-size: 11px; font-weight: 700; opacity: 0.9; margin-top: 4px;
    text-shadow: 0 1px 2px rgba(0,0,0,0.4);
  }
  .train-detail-close {
    position: absolute; top: 8px; right: 10px; z-index: 2;
    width: 30px; height: 30px; border-radius: 50%;
    border: none; background: rgba(0,0,0,0.35); color: #fff;
    font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
  }
  .train-detail-close:active { background: rgba(0,0,0,0.5); }

  /* Compact stop list — tight enough that a full route fits with minimal
     scrolling instead of one big padded card per stop. */
  .stops-list { padding: 4px 14px 14px; }
  .stop-item { padding: 6px 0; border-bottom: 1px solid var(--border); }
  .stop-item:last-child { border-bottom: none; }
  .stop-item.past { opacity: 0.5; }
  .stop-item.next {
    background: rgba(34,197,94,0.12); margin: 0 -14px; padding: 6px 14px;
    border-left: 3px solid var(--green);
  }
  .stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
  .stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
  .stop-status.next { color: var(--green); }
  .stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .stt-label { color: var(--text3); font-weight: 600; }
  .stt-time { color: var(--text1); font-weight: 800; }
  .stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
  .stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
  .stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
  .stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
  .stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
</style>
</head>
<body>
  <button class="back-btn" onclick="window.location.href='/trains'" title="Back">←</button>
  <div id="map"></div>
  <div class="train-detail" id="trainDetail">
    <div class="train-detail-header" id="trainDetailHeader">
      <div class="tt-grip"></div>
      <button class="train-detail-close" onclick="document.getElementById('trainDetail').classList.remove('open')">×</button>
      <div class="train-detail-title" id="trainTitle">Train</div>
      <div class="train-detail-sub" id="trainSubtitle"></div>
      <div class="train-detail-position" id="trainPosition"></div>
      <div class="train-detail-wedge-info" id="trainDetailWedgeInfo"></div>
    </div>
    <div class="stops-list" id="stopsList"></div>
  </div>

  <script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
  <script>
    let map = null;
    let markers = new Map();
    let selectedTrainNum = null;
    let latestTrains = [];

    function esc(v) {
      return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
    }

    // Same per-service accent used by the /trains and /amtrak-board detail
    // sheets, so a train tapped here gets the identical livery-stripe color.
    const SERVICE_COLORS = {
      acela:    "#7126aa",
      regional: "#303ac2",
      keystone: "#ebb402",
      empire:   "#00985f",
      longdist: "#c60c30",
    };
    // The moving map marker gets the same color a train would show as a
    // board row — base SERVICE_COLORS, with Acela/Regional's own north-vs-
    // south split layered on top — rather than the separate "realistic
    // livery" palette this used to carry.
    function markerColorFor(train) {
      const base = SERVICE_COLORS[train.serviceType] || SERVICE_COLORS.longdist;
      if (train.serviceType === "regional" && train.direction === "north") return "#03a3df";
      if (train.serviceType === "regional" && train.direction === "south") return "#006ec7";
      if (train.serviceType === "acela" && train.direction === "north") return "#a626aa";
      return base;
    }
    function isYellowish(hex) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      if (d === 0) return false;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
      const l = (max + min) / 2;
      const s = d / (1 - Math.abs(2 * l - 1));
      return h >= 35 && h <= 65 && s > 0.6;
    }

    // Amtrak detail-sheet header photo pool — fetched once per page load
    // from the Amtrak/ folder beside this repo's bitcoin/ folder (see
    // /api/amtrak-photos); a file dropped in or removed there takes effect
    // on the next page load, no deploy needed. Empty until the fetch
    // resolves, which is fine — a sheet opened in that brief window just
    // shows no photo rather than waiting on it.
    let necAmtrakPhotos = [];
    fetch("/api/amtrak-photos").then(function (r) { return r.json(); }).then(function (d) {
      necAmtrakPhotos = (d && d.photos) || [];
    }).catch(function () {});
    // The last few photos shown, oldest first — excluded from the next
    // pick so reopening sheets back-to-back doesn't keep putting the same
    // one or two back up.
    let necPhotoHistory = [];
    function pickAmtrakPhoto() {
      if (!necAmtrakPhotos.length) return null;
      const avoid = necPhotoHistory.slice(-Math.min(3, necAmtrakPhotos.length - 1));
      let candidates = necAmtrakPhotos.filter(function (p) { return avoid.indexOf(p) === -1; });
      if (!candidates.length) candidates = necAmtrakPhotos;
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      necPhotoHistory.push(pick);
      if (necPhotoHistory.length > 6) necPhotoHistory.shift();
      return pick;
    }
    function applyAmtrakHeaderPhoto(elHead) {
      const photo = pickAmtrakPhoto();
      if (photo) {
        elHead.classList.add("has-photo");
        elHead.style.setProperty("--tt-photo", 'url("/amtrak-photos/' + encodeURIComponent(photo) + '")');
      } else {
        elHead.classList.remove("has-photo");
        elHead.style.removeProperty("--tt-photo");
      }
    }

    // Amtrak's own per-stop status ("Departed"/"Station"/"Enroute") is
    // authoritative when present — a train can keep sitting at a platform
    // well past its own estimated departure time (a growing real-world
    // delay that hasn't been folded into a new depMs estimate yet shows as
    // "Station" the whole time it's happening), which comparing timestamps
    // to now alone can't tell apart from having actually left. Falls back
    // to the old timestamp comparison only when a stop carries no status.
    function stopBest(s) {
      const arr = s.arrMs != null ? s.arrMs : s.schedArrMs;
      const dep = s.depMs != null ? s.depMs : s.schedDepMs;
      return { arr, dep };
    }
    function amtrakNextIdx(stations, now) {
      if (!stations || !stations.length) return -1;
      for (let ni = 0; ni < stations.length; ni++) {
        const s = stations[ni];
        const isLast = ni === stations.length - 1;
        if (isLast) {
          const arrived = s.status != null ? s.status !== "Enroute" : (() => {
            const b = stopBest(s);
            const ref = b.arr != null ? b.arr : b.dep;
            return ref != null && now >= ref;
          })();
          return arrived ? -1 : ni;
        }
        const stillHere = s.status != null ? s.status !== "Departed" : (() => {
          const b = stopBest(s);
          const ref = b.dep != null ? b.dep : b.arr;
          return ref == null || now < ref;
        })();
        if (stillHere) return ni;
      }
      return -1;
    }

    function formatTime(ms) {
      if (!ms) return "—";
      const d = new Date(ms);
      const h = String(d.getHours()).padStart(2, "0");
      const m = String(d.getMinutes()).padStart(2, "0");
      return h + ":" + m;
    }

    function createArrowMarker(lat, lon, bearing, color) {
      const b = bearing || 0;
      const svgString = '<svg width="30" height="30" viewBox="0 0 30 30" xmlns="http://www.w3.org/2000/svg">' +
        '<g transform="rotate(' + b + ' 15 15)">' +
        '<circle cx="15" cy="15" r="12" fill="' + color + '" stroke="white" stroke-width="1.5"/>' +
        '<polygon points="15,6 20,15 15,13 10,15" fill="white"/>' +
        '</g></svg>';

      const img = new Image();
      img.src = "data:image/svg+xml;base64," + btoa(svgString);
      return new L.Icon({ iconUrl: img.src, iconSize: [30, 30], iconAnchor: [15, 15] });
    }

    // How late (minutes) a stop's actual time is against its own schedule —
    // null when there's no actual (live) time yet to compare against.
    function stopDelayMin(schedMs, actualMs) {
      if (schedMs == null || actualMs == null) return null;
      return Math.round((actualMs - schedMs) / 60000);
    }

    function deltaBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
      if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
      return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
    }

    // One stop's arrival/departure line: the actual (live-reported) time
    // wins over scheduled whenever both exist, tagged with how late it ran;
    // a stop with only a schedule shows "(est)" instead of a delay badge.
    function stopTimeHTML(label, schedMs, actualMs) {
      const ms = actualMs != null ? actualMs : schedMs;
      if (ms == null) return "";
      const delayMin = stopDelayMin(schedMs, actualMs);
      return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + formatTime(ms) + '</span>' +
        (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(delayMin));
    }

    // Looks backward from the train's current position for the most recent
    // stop with both a schedule and an actual time, and uses that gap as
    // "how late is this train running right now" — falling back to the next
    // stop's own predicted arrival if the train hasn't left its first stop.
    function trainDelayMin(stations, nextIdx) {
      for (let i = Math.min(nextIdx, stations.length) - 1; i >= 0; i--) {
        const s = stations[i];
        const actual = s.depMs != null ? s.depMs : s.arrMs;
        const sched = s.depMs != null ? s.schedDepMs : s.schedArrMs;
        const d = stopDelayMin(sched, actual);
        if (d != null) return d;
      }
      if (nextIdx >= 0 && nextIdx < stations.length) {
        const s = stations[nextIdx];
        const actual = s.arrMs != null ? s.arrMs : s.depMs;
        const sched = s.schedArrMs != null ? s.schedArrMs : s.schedDepMs;
        return stopDelayMin(sched, actual);
      }
      return null;
    }

    function statusBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
      if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
      return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
    }

    function showTrain(train, isFreshOpen) {
      selectedTrainNum = train.trainNum;
      const elHead = document.getElementById("trainDetailHeader");
      const accentBg = SERVICE_COLORS[train.serviceType] || SERVICE_COLORS.longdist;
      const accentFg = isYellowish(accentBg.replace("#", "").toLowerCase()) ? "#121212" : "#ffffff";
      elHead.style.setProperty("--tt-accent", accentBg);
      elHead.style.setProperty("--tt-head-fg", accentFg);
      // A live poll re-renders whichever sheet is already open through this
      // same function (see reopenIfStillOpen) — the photo is only (re)picked
      // on a genuine marker tap, not every refresh, so it doesn't reshuffle
      // out from under someone mid-read.
      if (isFreshOpen) applyAmtrakHeaderPhoto(elHead);
      document.getElementById("trainTitle").textContent = train.trainNum + " " + train.routeName;

      const stations = train.stations || [];
      const now = Date.now();
      const nextIdx = amtrakNextIdx(stations, now);
      const delayMin = stations.length ? trainDelayMin(stations, nextIdx) : null;
      document.getElementById("trainSubtitle").innerHTML = statusBadgeHTML(delayMin);
      // The old "Between X and Y" line (and its separate speed/direction
      // subtitle text) is gone — the upcoming stop and speed now live in
      // the header's own color wedge instead, same as /trains and
      // /amtrak-board.
      document.getElementById("trainPosition").innerHTML = "";
      const wedgeEl = document.getElementById("trainDetailWedgeInfo");
      if (!stations.length) {
        wedgeEl.innerHTML = "";
      } else {
        const atIdx = nextIdx === -1 ? stations.length - 1 : nextIdx;
        const tag = nextIdx === -1 ? "Arrived" : "Next";
        let html = '<div class="train-detail-wedge-next-tag">' + tag + '</div>' +
          '<div class="train-detail-wedge-next">' + esc(stations[atIdx].name) + '</div>';
        if (train.velocity != null) {
          html += '<div class="train-detail-wedge-speed">' + Math.round(train.velocity) + ' mph' + (train.directionLabel ? ' ' + esc(train.directionLabel) : '') + '</div>';
        }
        wedgeEl.innerHTML = html;
      }

      const stopsList = document.getElementById("stopsList");
      stopsList.innerHTML = "";

      stations.forEach(function (stop, i) {
        const isPast = nextIdx === -1 ? true : i < nextIdx;
        const isNext = i === nextIdx;
        const item = document.createElement("div");
        item.className = "stop-item" + (isPast ? " past" : "") + (isNext ? " next" : "");
        const timeLines = [
          stopTimeHTML("Arr", stop.schedArrMs, stop.arrMs),
          stopTimeHTML("Dep", stop.schedDepMs, stop.depMs),
        ].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
        item.innerHTML =
          '<div class="stop-row-top">' +
            '<span class="stop-name">' + esc(stop.name) + '</span>' +
            (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
          '</div>' +
          '<div class="stop-times">' + (timeLines || "&mdash;") + '</div>';
        stopsList.appendChild(item);
      });

      document.getElementById("trainDetail").classList.add("open");
    }

    // A live poll shouldn't freeze an open sheet at whatever it showed when
    // it was tapped — re-render it with the freshly fetched data each time,
    // same as the board pages do for their own detail sheets.
    function reopenIfStillOpen() {
      if (selectedTrainNum == null) return;
      if (!document.getElementById("trainDetail").classList.contains("open")) return;
      const train = latestTrains.find(function (t) { return t.trainNum === selectedTrainNum; });
      if (train) showTrain(train, false);
    }

    async function updateTrains() {
      try {
        const res = await fetch("/api/amtrak-nec-trains");
        const trains = await res.json();
        latestTrains = trains;

        // Clear old markers
        markers.forEach(m => map.removeLayer(m));
        markers.clear();

        // Add new markers
        for (const train of trains) {
          const icon = createArrowMarker(train.lat, train.lon, train.heading, markerColorFor(train));
          const marker = L.marker([train.lat, train.lon], { icon })
            .addTo(map)
            .on("click", () => showTrain(train, true));

          markers.set(train.trainNum, marker);
        }

        reopenIfStillOpen();
      } catch (e) {
        console.error("Failed to fetch trains:", e);
      }
    }

    function initMap() {
      map = L.map("map").setView([39.5, -76], 7);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(map);

      updateTrains();
      setInterval(updateTrains, 10000); // Update every 10 seconds
    }

    window.addEventListener("load", initMap);
  </script>
</body>
</html>`;

// Every currently-running LIRR trip network-wide, each shown at its
// extrapolated (schedule + live delay, not raw GPS) position — same dark
// map/detail-sheet shell as the NEC map, but centered on Jamaica (the
// system's real hub, where most branches converge) instead of the whole
// Northeast Corridor, and colored directly by each branch's own real GTFS
// color instead of a bucketed service-type palette.
const lirrMapPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#000000">
<title>LIRR Live Map</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
  * { box-sizing: border-box; }
  :root {
    --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
    --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66;
    --green: #22c55e; --yellow: #f5c518; --red: #ef4444;
  }
  html, body { background: var(--bg); height: 100%; }
  body {
    margin: 0; padding: 0; -webkit-font-smoothing: antialiased;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  }
  #map { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: #0a0a0c; }
  /* CartoDB's free dark tile endpoint now requires an API key (started
     showing a giant "API KEY REQUIRED" watermark instead of the map) — back
     to plain OpenStreetMap tiles, darkened with a CSS filter instead of
     relying on a third-party dark tile server at all. */
  #map .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9); }
  .back-btn {
    position: absolute; top: max(14px, env(safe-area-inset-top)); left: 14px; z-index: 1000;
    width: 34px; height: 34px; border-radius: 10px; background: var(--panel2); border: 1px solid var(--border);
    color: var(--text1); cursor: pointer; font-size: 16px; box-shadow: 0 2px 10px rgba(0,0,0,0.5);
    display: flex; align-items: center; justify-content: center;
  }
  .back-btn:active { background: var(--panel); }

  .train-detail {
    position: fixed; bottom: 0; left: 0; right: 0; background: var(--bg);
    border-top: 1px solid var(--border); border-radius: 16px 16px 0 0;
    box-shadow: 0 -4px 24px rgba(0,0,0,0.6); max-height: 78vh; overflow-y: auto;
    transform: translateY(100%); transition: transform 0.25s cubic-bezier(0.2,0.8,0.3,1); z-index: 900;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .train-detail.open { transform: translateY(0); }
  .tt-grip { width: 34px; height: 4px; border-radius: 3px; background: var(--border); margin: 7px auto 0; }
  .train-detail-header { padding: 8px 14px 8px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  /* LIRR-only: a header photo picked client-side from the lirr/ photo
     pool, same treatment the /trains and /lirr-board detail sheets
     already use — this map's own sheet never had it. */
  .train-detail-header.has-photo {
    background-image:
      linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
      var(--tt-photo);
    background-size: cover;
    background-position: center;
  }
  .train-detail-title-wrap { min-width: 0; flex: 1; }
  .train-detail-title { font-size: 15.5px; font-weight: 800; color: var(--text1); }
  .train-detail-sub { font-size: 11.5px; color: var(--text2); margin-top: 3px; font-weight: 700; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; }
  .train-status-badge.ontime { background: rgba(34,197,94,0.16); color: var(--green); }
  .train-status-badge.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
  .train-status-badge.verylate { background: #ef4444; color: #fff; }
  .train-detail-position {
    font-size: 12px; color: var(--text1); font-weight: 600; margin-top: 6px;
    background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px;
  }
  .train-detail-position b { color: var(--yellow); }
  .train-detail-close {
    background: var(--panel2); border: 1px solid var(--border); color: var(--text2); cursor: pointer;
    font-size: 17px; line-height: 1; flex-shrink: 0; width: 26px; height: 26px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
  }
  .train-detail-close:active { background: var(--panel); color: var(--text1); }

  #trainRouteMap { height: 24vh; margin: 10px 14px 0; border-radius: 10px; overflow: hidden; background: var(--panel2); }
  #trainRouteMap .leaflet-tile-pane { filter: invert(1) hue-rotate(180deg) brightness(0.95) contrast(0.9); }
  .station-label {
    background: rgba(11,11,13,0.85); color: #fff; border: none; border-radius: 4px;
    padding: 1px 5px; font-size: 9px; font-weight: 700; box-shadow: none;
  }
  .station-label::before { display: none; }

  .stops-list { padding: 4px 14px 14px; }
  .stop-item { padding: 6px 0; border-bottom: 1px solid var(--border); }
  .stop-item:last-child { border-bottom: none; }
  .stop-item.past { opacity: 0.5; }
  .stop-item.next {
    background: rgba(34,197,94,0.12); margin: 0 -14px; padding: 6px 14px;
    border-left: 3px solid var(--green);
  }
  .stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .stop-name { font-size: 13px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .stop-item.past .stop-name { color: var(--text2); font-weight: 600; }
  .stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: var(--text3); flex-shrink: 0; }
  .stop-status.next { color: var(--green); }
  .stop-times { font-size: 12px; color: var(--text2); margin-top: 2px; font-variant-numeric: tabular-nums; }
  .stt-label { color: var(--text3); font-weight: 600; }
  .stt-time { color: var(--text1); font-weight: 800; }
  .stt-est { font-size: 9.5px; color: var(--text3); font-weight: 600; margin-left: 1px; }
  .stt-delta { font-size: 9px; font-weight: 800; padding: 1px 5px; border-radius: 4px; margin-left: 3px; white-space: nowrap; }
  .stt-delta.ontime { background: rgba(34,197,94,0.15); color: var(--green); }
  .stt-delta.late { background: rgba(245,197,24,0.18); color: var(--yellow); }
  .stt-delta.verylate { background: rgba(239,68,68,0.18); color: var(--red); }
</style>
</head>
<body>
  <button class="back-btn" onclick="window.location.href='/lirr-board'" title="Back">←</button>
  <div id="map"></div>
  <div class="train-detail" id="trainDetail">
    <div class="tt-grip"></div>
    <div class="train-detail-header" id="trainDetailHeader">
      <div class="train-detail-title-wrap">
        <div class="train-detail-title" id="trainTitle">Train</div>
        <div class="train-detail-sub" id="trainSubtitle"></div>
        <div class="train-detail-position" id="trainPosition"></div>
      </div>
      <button class="train-detail-close" onclick="document.getElementById('trainDetail').classList.remove('open')">×</button>
    </div>
    <div id="trainRouteMap"></div>
    <div class="stops-list" id="stopsList"></div>
  </div>

  <script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
  <script>
    let map = null;
    let markers = new Map();
    let selectedTripId = null;
    // true only for the showTrain() call that follows a genuine marker
    // tap — a live 10s poll re-renders whatever's already open through
    // the same function (see reopenIfStillOpen), and re-picking the photo
    // on every one of those would reshuffle it out from under someone
    // still looking at it.
    let mapJustOpened = false;
    // LIRR detail-sheet header photo pool — fetched once per page load
    // from the lirr/ folder beside this repo's bitcoin/ folder (see
    // /api/lirr-photos); empty until the fetch resolves, which is fine —
    // a sheet opened in that brief window just shows no photo.
    let lirrPhotoPool = [];
    fetch("/api/lirr-photos").then(function (r) { return r.json(); }).then(function (d) {
      lirrPhotoPool = (d && d.photos) || [];
    }).catch(function () {});
    // The last few photos shown, oldest first — excluded from the next
    // pick so reopening sheets back-to-back doesn't keep putting the same
    // one or two back up.
    let lirrPhotoHistory = [];
    function pickLirrPhoto() {
      if (!lirrPhotoPool.length) return null;
      const avoid = lirrPhotoHistory.slice(-Math.min(3, lirrPhotoPool.length - 1));
      let candidates = lirrPhotoPool.filter(function (p) { return avoid.indexOf(p) === -1; });
      if (!candidates.length) candidates = lirrPhotoPool;
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      lirrPhotoHistory.push(pick);
      if (lirrPhotoHistory.length > 6) lirrPhotoHistory.shift();
      return pick;
    }
    function applyLirrHeaderPhoto() {
      const elHead = document.getElementById("trainDetailHeader");
      const photo = pickLirrPhoto();
      if (photo) {
        elHead.classList.add("has-photo");
        elHead.style.setProperty("--tt-photo", 'url("/lirr-photos/' + encodeURIComponent(photo) + '")');
      } else {
        elHead.classList.remove("has-photo");
        elHead.style.removeProperty("--tt-photo");
      }
    }
    let latestTrains = [];
    let detailMapInstance = null;
    let stationMarkers = []; // { marker, name } — static layer, built once

    function esc(v) {
      return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
      });
    }

    function formatTime(ms) {
      if (!ms) return "—";
      const d = new Date(ms);
      const h = String(d.getHours()).padStart(2, "0");
      const m = String(d.getMinutes()).padStart(2, "0");
      return h + ":" + m;
    }

    function createArrowMarker(lat, lon, bearing, color) {
      const b = bearing || 0;
      const svgString = '<svg width="30" height="30" viewBox="0 0 30 30" xmlns="http://www.w3.org/2000/svg">' +
        '<g transform="rotate(' + b + ' 15 15)">' +
        '<circle cx="15" cy="15" r="12" fill="' + color + '" stroke="white" stroke-width="1.5"/>' +
        '<polygon points="15,6 20,15 15,13 10,15" fill="white"/>' +
        '</g></svg>';

      const img = new Image();
      img.src = "data:image/svg+xml;base64," + btoa(svgString);
      return new L.Icon({ iconUrl: img.src, iconSize: [30, 30], iconAnchor: [15, 15] });
    }

    const COMPASS_LABELS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
    function bearingToCompass(bearing) {
      if (bearing == null || !Number.isFinite(bearing)) return null;
      const idx = Math.round((((bearing % 360) + 360) % 360) / 22.5) % 16;
      return COMPASS_LABELS[idx];
    }

    // How late (minutes) a stop's actual time is against its own schedule —
    // null when there's no actual (live) time yet to compare against.
    function stopDelayMin(schedMs, actualMs) {
      if (schedMs == null || actualMs == null) return null;
      return Math.round((actualMs - schedMs) / 60000);
    }

    function deltaBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return ' <span class="stt-delta ontime">On time</span>';
      if (delayMin < 15) return ' <span class="stt-delta late">+' + delayMin + 'm</span>';
      return ' <span class="stt-delta verylate">+' + delayMin + 'm</span>';
    }

    // One stop's arrival/departure line: the actual (delay-adjusted) time
    // wins over scheduled whenever both exist, tagged with how late it ran;
    // a stop with only a schedule shows "(est)" instead of a delay badge.
    function stopTimeHTML(label, schedMs, actualMs) {
      const ms = actualMs != null ? actualMs : schedMs;
      if (ms == null) return "";
      const delayMin = stopDelayMin(schedMs, actualMs);
      return '<span class="stt-label">' + label + '</span> <span class="stt-time">' + formatTime(ms) + '</span>' +
        (actualMs == null ? ' <span class="stt-est">est</span>' : deltaBadgeHTML(delayMin));
    }

    // Looks backward from the train's current position for the most recent
    // stop with both a schedule and an actual time, and uses that gap as
    // "how late is this train running right now" — falling back to the next
    // stop's own predicted arrival if the train hasn't left its first stop.
    function trainDelayMin(stations, nextIdx) {
      for (let i = Math.min(nextIdx, stations.length) - 1; i >= 0; i--) {
        const s = stations[i];
        const actual = s.depMs != null ? s.depMs : s.arrMs;
        const sched = s.depMs != null ? s.schedDepMs : s.schedArrMs;
        const d = stopDelayMin(sched, actual);
        if (d != null) return d;
      }
      if (nextIdx >= 0 && nextIdx < stations.length) {
        const s = stations[nextIdx];
        const actual = s.arrMs != null ? s.arrMs : s.depMs;
        const sched = s.schedArrMs != null ? s.schedArrMs : s.schedDepMs;
        return stopDelayMin(sched, actual);
      }
      return null;
    }

    function statusBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
      if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
      return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
    }

    // The small route map inside the detail sheet — stop-to-stop straight
    // lines (same simplification the per-station board's own detail map
    // uses; LIRR's real rail alignment isn't loaded for this), the train's
    // own branch color, and its current extrapolated position as a dot.
    function renderTrainRouteMap(train) {
      if (detailMapInstance) { detailMapInstance.remove(); detailMapInstance = null; }
      const stations = train.stations || [];
      const pts = stations.filter(s => s.lat != null && s.lon != null).map(s => [s.lat, s.lon]);
      if (!pts.length) return;
      detailMapInstance = L.map("trainRouteMap", { zoomControl: false, attributionControl: false });
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(detailMapInstance);

      const routeColor = "#" + (train.color || "6a6a6a");
      L.polyline(pts, { color: routeColor, weight: 4 }).addTo(detailMapInstance);
      stations.forEach(s => {
        if (s.lat == null || s.lon == null) return;
        L.circleMarker([s.lat, s.lon], { radius: 5, color: "#fff", weight: 2, fillColor: routeColor, fillOpacity: 1 })
          .bindPopup(esc(s.name)).addTo(detailMapInstance);
      });
      if (train.lat != null && train.lon != null) {
        L.circleMarker([train.lat, train.lon], { radius: 9, color: "#fff", weight: 0, fillColor: "#fff", fillOpacity: 1 }).addTo(detailMapInstance);
        L.circleMarker([train.lat, train.lon], { radius: 6, color: "#000", weight: 2, fillColor: "#f5c518", fillOpacity: 1 })
          .bindTooltip("Current position", { direction: "top" }).addTo(detailMapInstance);
      }
      detailMapInstance.fitBounds(L.latLngBounds(pts), { padding: [20, 20] });
      setTimeout(() => { if (detailMapInstance) detailMapInstance.invalidateSize(); }, 60);
    }

    function showTrain(train) {
      selectedTripId = train.tripId;
      document.getElementById("trainTitle").textContent = train.trainNum + " " + train.routeName;
      if (mapJustOpened) { applyLirrHeaderPhoto(); mapJustOpened = false; }

      const stations = train.stations || [];
      const now = Date.now();
      let nextIdx = -1;
      for (let i = 0; i < stations.length; i++) {
        const s = stations[i];
        const ref = s.arrMs != null ? s.arrMs : (s.schedArrMs != null ? s.schedArrMs : (s.depMs != null ? s.depMs : s.schedDepMs));
        if (ref == null || now < ref) { nextIdx = i; break; }
      }

      const dirLabel = bearingToCompass(train.heading);
      const subText = dirLabel ? dirLabel + "-bound" : "Direction unavailable";
      const delayMin = stations.length ? trainDelayMin(stations, nextIdx) : null;
      document.getElementById("trainSubtitle").innerHTML = esc(subText) + " " + statusBadgeHTML(delayMin);

      const posEl = document.getElementById("trainPosition");
      if (!stations.length) {
        posEl.textContent = "";
      } else if (nextIdx === -1) {
        posEl.innerHTML = "Arrived at <b>" + esc(stations[stations.length - 1].name) + "</b>";
      } else if (nextIdx === 0) {
        posEl.innerHTML = "Not yet departed <b>" + esc(stations[0].name) + "</b>";
      } else {
        const prev = stations[nextIdx - 1], next = stations[nextIdx];
        const eta = next.arrMs != null ? next.arrMs : next.schedArrMs;
        posEl.innerHTML = "Between <b>" + esc(prev.name) + "</b> and <b>" + esc(next.name) + "</b>" + (eta != null ? " · due " + formatTime(eta) : "");
      }

      const stopsList = document.getElementById("stopsList");
      stopsList.innerHTML = "";

      stations.forEach(function (stop, i) {
        const isPast = nextIdx === -1 ? true : i < nextIdx;
        const isNext = i === nextIdx;
        const item = document.createElement("div");
        item.className = "stop-item" + (isPast ? " past" : "") + (isNext ? " next" : "");
        const timeLines = [
          stopTimeHTML("Arr", stop.schedArrMs, stop.arrMs),
          stopTimeHTML("Dep", stop.schedDepMs, stop.depMs),
        ].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
        item.innerHTML =
          '<div class="stop-row-top">' +
            '<span class="stop-name">' + esc(stop.name) + '</span>' +
            (isPast ? '<span class="stop-status">Departed</span>' : isNext ? '<span class="stop-status next">Next</span>' : '') +
          '</div>' +
          '<div class="stop-times">' + (timeLines || "&mdash;") + '</div>';
        stopsList.appendChild(item);
      });

      document.getElementById("trainDetail").classList.add("open");
      renderTrainRouteMap(train);
    }

    // A live poll shouldn't freeze an open sheet at whatever it showed when
    // it was tapped — re-render it with the freshly fetched data each time.
    function reopenIfStillOpen() {
      if (selectedTripId == null) return;
      if (!document.getElementById("trainDetail").classList.contains("open")) return;
      const train = latestTrains.find(function (t) { return t.tripId === selectedTripId; });
      if (train) showTrain(train);
      else document.getElementById("trainDetail").classList.remove("open"); // train finished its run
    }

    async function updateTrains() {
      try {
        const res = await fetch("/api/lirr-active-trains");
        const trains = await res.json();
        latestTrains = trains;

        markers.forEach(m => map.removeLayer(m));
        markers.clear();

        for (const train of trains) {
          const color = "#" + (train.color || "6a6a6a");
          const icon = createArrowMarker(train.lat, train.lon, train.heading, color);
          const marker = L.marker([train.lat, train.lon], { icon })
            .addTo(map)
            .on("click", () => { mapJustOpened = true; showTrain(train); });
          markers.set(train.tripId, marker);
        }

        reopenIfStillOpen();
      } catch (e) {
        console.error("Failed to fetch trains:", e);
      }
    }

    // Every station as a small fixed dot, labeled once zoomed in enough that
    // ~127 names wouldn't just overlap into noise — re-run on every zoom/pan
    // since which labels fit changes with it, same declutter technique the
    // per-station board's own route map uses for one route's stops, just
    // applied here to the whole system's station list instead.
    var STATION_LABEL_MIN_ZOOM = 12;
    var MIN_LABEL_PX = 50;
    function declutterStationLabels() {
      var zoom = map.getZoom();
      if (zoom < STATION_LABEL_MIN_ZOOM) {
        stationMarkers.forEach(function (sm) { sm.marker.unbindTooltip(); });
        return;
      }
      var shown = [];
      stationMarkers.forEach(function (sm) {
        sm.marker.unbindTooltip();
        var pt = map.latLngToContainerPoint(sm.marker.getLatLng());
        var tooClose = shown.some(function (p) { return Math.hypot(pt.x - p.x, pt.y - p.y) < MIN_LABEL_PX; });
        if (!tooClose) {
          shown.push(pt);
          sm.marker.bindTooltip(sm.name, { permanent: true, direction: "top", className: "station-label", offset: [0, -3] });
        }
      });
    }

    async function loadStations() {
      try {
        const res = await fetch("/api/lirr-stations");
        const stations = await res.json();
        stationMarkers = stations
          .filter(s => s.lat != null && s.lon != null)
          .map(s => {
            const marker = L.circleMarker([s.lat, s.lon], {
              radius: 3, color: "#aab0c0", weight: 1, fillColor: "#d8dce6", fillOpacity: 0.9,
            }).addTo(map);
            return { marker, name: s.name };
          });
        declutterStationLabels();
      } catch (e) {
        console.error("Failed to load stations:", e);
      }
    }

    function initMap() {
      // Jamaica — the hub where most LIRR branches converge — centered at a
      // medium zoom rather than fit-bounding the whole system by default.
      map = L.map("map").setView([40.69960817, -73.80852987], 12);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "© OpenStreetMap contributors",
        maxZoom: 19,
      }).addTo(map);
      map.on("zoomend moveend", declutterStationLabels);

      loadStations();
      updateTrains();
      setInterval(updateTrains, 10000);
    }

    window.addEventListener("load", initMap);
  </script>
</body>
</html>`;

const lirrBoardPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<title>LIRR Departures</title>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: #000; overflow-x: hidden; }
  body { font-family: Helvetica, Arial, sans-serif; display: flex; flex-direction: column; -webkit-font-smoothing: antialiased; }

  /* Hero train + full-bleed skyline, same pattern as the Amtrak board page:
     a dedicated frame sized to the train art's own aspect ratio, the
     skyline breaking out past #app's width to the real viewport edges
     (left:50% + 100vw + translateX(-50%)), and the train slides in from
     off the right edge on load. Which of the three skylines (day/
     golden-hour/night) shows is picked by the script further down, based
     on NYC's real sunrise/sunset for today — same images the Amtrak page
     uses, not separate art. */
  @keyframes heroSlideIn {
    from { transform: translateX(120%); opacity: 0; }
    to { transform: translateX(0); opacity: 1; }
  }
  .tp-hero { padding: 6px 14px 10px; background: #000; }
  .tp-hero-frame { position: relative; aspect-ratio: 2172 / 724; }
  .tp-hero-skyline {
    position: absolute; top: 0; bottom: 0; left: 50%; width: 100vw; transform: translateX(-50%);
    background-image: url("/amtrakskyline.jpg");
    background-repeat: repeat-x; background-position: center; background-size: auto 100%;
    z-index: 0;
  }
  /* The animation only starts once the image has actually decoded (see the
     script below) rather than on a fixed clock from page parse — a plain
     CSS animation would run on schedule regardless of whether the (fairly
     large) PNG has any pixels ready to paint yet, and on a slow connection
     that reads as the train jumping into view partway through its slide
     instead of a clean entrance from off-screen. Held at the "from" frame
     (fully off-screen, invisible) as its own resting style until then. */
  .tp-hero-img {
    position: absolute; z-index: 1; left: 0; right: 0; bottom: -8px;
    display: block; width: 100%; height: auto;
    opacity: 0; transform: translateX(120%);
  }
  .tp-hero-img.hero-ready {
    animation: heroSlideIn 1.3s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }

  .header { background: #000; color: white; padding: 10px 14px 8px; border-bottom: 1px solid #333; }
  .header-top { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 8px; }
  .header-left { display: flex; align-items: baseline; gap: 10px; }
  .back-btn { background: none; border: none; color: #999; font-size: 20px; cursor: pointer; padding: 0; line-height: 1; }
  .header-title { font-size: 17px; font-weight: bold; letter-spacing: 0.3px; }
  .header-clock { font-size: 22px; font-weight: bold; font-variant-numeric: tabular-nums; }

  .controls-row { display: flex; gap: 8px; align-items: center; }
  .station-selector { flex: 1; position: relative; }
  .station-input { width: 100%; padding: 7px 10px; background: #1c1c1e; color: white; border: 1px solid #3a3a3c; border-radius: 4px; font-size: 14px; }
  .station-input::placeholder { color: #666; }
  .autocomplete-list { position: absolute; top: 100%; left: 0; right: 0; background: #1c1c1e; border: 1px solid #3a3a3c; border-top: none; max-height: 180px; overflow-y: auto; z-index: 1000; display: none; border-radius: 0 0 4px 4px; }
  .autocomplete-list.show { display: block; }
  .autocomplete-item { padding: 8px 10px; cursor: pointer; border-bottom: 1px solid #2c2c2e; font-size: 13px; color: white; }
  .autocomplete-item:hover { background: #2c2c2e; }

  .quick-links { display: flex; gap: 6px; flex-shrink: 0; }
  .quick-link { padding: 7px 12px; background: #0a5cd8; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 12px; font-weight: bold; white-space: nowrap; }
  .quick-link:active, .quick-link.active { background: #063d94; }

  .col-headers { display: grid; grid-template-columns: 78px 1fr 56px; gap: 10px; padding: 6px 14px; font-size: 11px; font-weight: bold; letter-spacing: 0.5px; color: #8a8a8e; text-transform: uppercase; background: #000; }

  .board { flex: 1; overflow-y: auto; background: #000; }
  .board-empty { text-align: center; color: #666; padding: 60px 16px; font-size: 15px; }

  /* A black separator here used to vanish between two consecutive rows
     that both happen to render on a black/near-black background (several
     LIRR routes' own real GTFS color, e.g. Penn Station runs) — a thin
     white line stays visible against any row color, dark or light. */
  .dep { border-bottom: 1px solid rgba(255,255,255,0.3); }
  .dep-bar { display: grid; grid-template-columns: 78px 1fr 56px; gap: 10px; padding: 12px 14px; align-items: baseline; }
  .dep-time { font-size: 22px; font-weight: bold; font-variant-numeric: tabular-nums; }
  .dep-dest { display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 20px; font-weight: bold; }
  .dep-dest-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .dep-track { font-size: 20px; font-weight: bold; text-align: right; }
  /* A departed train stays on the board a few minutes past its own time
     (same grace window Amtrak/NJT already use) — dimmed, with "Departed"
     taking over the track slot, so it still reads as "gone" at a glance
     rather than looking like a live upcoming row. */
  .dep.departed { opacity: 0.55; }
  .dep-gone { font-size: 11px; font-style: italic; font-weight: bold; white-space: nowrap; }
  /* Same small airport-transfer badge every other board (Amtrak, NJT, the
     combined page) already shows inline next to a train's destination —
     it used to be its own line under the row instead ("JFK ✈"), which
     added a black gap under nearly every single train, since almost every
     LIRR train either stops at or skips Jamaica. */
  .board-badge {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; border-radius: 50%; flex-shrink: 0;
    background: rgba(0,0,0,0.4); color: #fff; font-size: 9px; font-weight: 800; line-height: 1;
  }
  .dep { cursor: pointer; }
  .dep:active { filter: brightness(0.85); }

  .detail-overlay { position: fixed; inset: 0; background: #000; z-index: 2000; display: none; flex-direction: column; }
  .detail-overlay.show { display: flex; }
  .detail-head {
    padding: 10px 14px 34px; display: flex; align-items: flex-start; gap: 12px;
    background: linear-gradient(165deg, #11141f 0%, #1a2033 60%, #11141f 100%);
    flex-shrink: 0; position: relative; overflow: hidden;
  }
  .detail-head::before {
    content: ""; position: absolute; inset: 0;
    background: var(--tt-accent, #141418);
    clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
  }
  .detail-head::after {
    content: ""; position: absolute; inset: 0;
    background: linear-gradient(115deg, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 38%);
    clip-path: polygon(58% 100%, 100% 18%, 100% 100%);
    mix-blend-mode: overlay;
  }
  /* LIRR-only: a header photo picked client-side from the lirr/ photo
     pool sits as .detail-head's own (lowest) background layer — --tt-photo
     and this class are set on #detailOverlay (the parent), and inherit
     down the same way --tt-accent already does. */
  .detail-overlay.has-photo .detail-head {
    background-image:
      linear-gradient(100deg, rgba(8,10,16,0.5) 0%, rgba(8,10,16,0.28) 45%, rgba(8,10,16,0.05) 85%),
      var(--tt-photo);
    background-size: cover;
    background-position: center;
  }
  .detail-title-wrap { min-width: 0; flex: 1; position: relative; z-index: 1; }
  .detail-close {
    background: rgba(0,0,0,0.35); border: none; color: #fff; font-size: 20px; cursor: pointer;
    padding: 0; line-height: 1; width: 26px; height: 26px; border-radius: 50%; flex-shrink: 0;
    display: flex; align-items: center; justify-content: center;
    position: relative; z-index: 1;
  }
  .detail-title {
    color: #fff; font-size: 15.5px; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    text-shadow: 0 1px 3px rgba(0,0,0,0.5);
  }
  .detail-title::before {
    content: ""; display: inline-block; width: 9px; height: 9px; border-radius: 3px;
    background: var(--tt-accent, var(--yellow)); margin-right: 7px; vertical-align: 1px;
    animation: ttSignalPulse 2.4s ease-in-out infinite;
  }
  @keyframes ttSignalPulse {
    0%, 100% { box-shadow: 0 0 5px 0px var(--tt-accent, transparent); }
    50% { box-shadow: 0 0 9px 3px var(--tt-accent, transparent); }
  }
  .detail-sub { font-size: 11.5px; color: rgba(255,255,255,0.8); opacity: 0.85; margin-top: 3px; font-weight: 700; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; text-shadow: 0 1px 2px rgba(0,0,0,0.4); }
  .detail-position {
    font-size: 12px; color: #fff; font-weight: 600; margin-top: 8px;
    background: rgba(0,0,0,0.3); border-radius: 8px; padding: 6px 10px;
  }
  .detail-position b { color: #fff; }
  /* The header's own color wedge carries the upcoming stop — same
     "Next"/"Arrived" treatment the Amtrak/NJT detail sheets use. */
  .detail-wedge-info {
    position: absolute; right: 14px; bottom: 12px; z-index: 1;
    max-width: 60%;
    text-align: right; color: var(--tt-head-fg, #fff);
  }
  .detail-wedge-next-tag {
    font-size: 9px; font-weight: 800; letter-spacing: 0.5px; text-transform: uppercase;
    color: #fff; text-shadow: 0 1px 2px rgba(0,0,0,0.5);
  }
  .detail-wedge-next {
    display: inline-block;
    font-size: 9px; font-weight: 800; letter-spacing: 0.3px; text-transform: uppercase; margin-top: 4px;
    background: rgba(0,0,0,0.3); border-radius: 4px; padding: 2px 8px;
    overflow-wrap: break-word;
    text-shadow: 0 1px 2px rgba(0,0,0,0.5);
  }
  .train-status-badge { font-size: 9.5px; font-weight: 800; padding: 2px 6px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.3px; }
  .train-status-badge.ontime { background: rgba(34,197,94,0.22); color: #d7ffe8; }
  .train-status-badge.late { background: rgba(245,197,24,0.25); color: #fff6d6; }
  .train-status-badge.verylate { background: #ef4444; color: #fff; }
  .train-status-badge.gone { background: rgba(255,255,255,0.12); color: #fff; opacity: 0.75; font-style: italic; text-transform: none; }
  .detail-map { height: 38vh; flex-shrink: 0; background: #111; }
  .detail-stops { flex: 1; overflow-y: auto; }
  /* Same stop-list look the other boards' detail sheets use now — a flat
     list, the boarding stop called out in green ("Board here" takes the
     place of "Next", since this view is anchored on a specific boarding
     station rather than a live train's current position). */
  .stop-item { padding: 8px 14px; border-bottom: 1px solid #1c1c1e; color: white; cursor: pointer; }
  .stop-item:last-child { border-bottom: none; }
  /* Stops before the boarding station are earlier on this same trip's run —
     shown dimmed for route context, not as something the rider will see. */
  .stop-item.past { opacity: 0.45; }
  .stop-item.past .stop-name { color: #999; }
  .stop-item.next { background: rgba(74,222,128,0.12); border-left: 3px solid #4ade80; padding-left: 11px; }
  .stop-item.next .stop-name { color: #4ade80; }
  .stop-item.next .stop-status.next { color: #4ade80; }
  .stop-item.dest .stop-name { font-weight: bold; }
  /* Tapping a stop (in the list or on the map) highlights both — this is
     the one state that always wins visually, even over next/dest/dimmed. */
  .stop-item.selected { background: rgba(250,204,21,0.18); border-left: 3px solid #facc15; padding-left: 11px; }
  .stop-item.selected .stop-name { color: #facc15; }
  .stop-row-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .stop-name { font-size: 15px; font-weight: 700; color: white; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .stop-status { font-size: 9px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.4px; color: #777; flex-shrink: 0; }
  .stop-times { font-size: 13px; color: #ccc; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .stt-label { color: #777; font-weight: 600; font-size: 11px; }
  .stt-time { color: white; font-weight: 800; }
</style>
</head>
<body>
  <div class="header">
    <div class="header-top">
      <div class="header-left">
        <button class="back-btn" onclick="window.location.href='/trains'" title="Back">←</button>
        <span class="header-title">Long Island Rail Road</span>
      </div>
      <span class="header-clock" id="currentTime">--:--</span>
    </div>
    <div class="controls-row">
      <div class="station-selector">
        <input type="text" class="station-input" id="stationInput" placeholder="Select station..." autocomplete="off">
        <div class="autocomplete-list" id="autocompleteList"></div>
      </div>
      <div class="quick-links">
        <button class="quick-link" id="qlPenn" onclick="selectStation('Penn Station')">Penn</button>
        <button class="quick-link" id="qlJamaica" onclick="selectStation('Jamaica')">Jamaica</button>
        <button class="quick-link" id="qlGCT" onclick="selectStation('Grand Central')">GCT</button>
        <button class="quick-link" onclick="window.location.href='/lirr-map'">Map</button>
      </div>
    </div>
  </div>

  <div class="tp-hero">
    <div class="tp-hero-frame">
      <div class="tp-hero-skyline" id="heroSkyline" aria-hidden="true"></div>
      <img class="tp-hero-img" id="heroTrainImg" src="/lirrherotrain.png?v=${logoVersion("lirrherotrain.png")}" alt="LIRR">
    </div>
  </div>

  <div class="col-headers">
    <div>Time</div>
    <div>Destination</div>
    <div style="text-align:right;">Track</div>
  </div>

  <div class="board" id="board"></div>

  <div class="detail-overlay" id="detailOverlay">
    <div class="detail-head">
      <div class="detail-wedge-info" id="detailWedgeInfo"></div>
      <div class="detail-title-wrap">
        <div class="detail-title" id="detailTitle"></div>
        <div class="detail-sub" id="detailSub"></div>
        <div class="detail-position" id="detailPosition"></div>
      </div>
      <button class="detail-close" onclick="closeDetail()">&times;</button>
    </div>
    <div class="detail-map" id="detailMap"></div>
    <div class="detail-stops" id="detailStops"></div>
  </div>

  <script src="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js"></script>
  <script>
    // ---------- hero skyline: day / golden-hour / night, by NYC's real
    // sunrise & sunset — same solar math and the same three skyline images
    // as the Amtrak board page, just the train sprite differs. ----------
    (function () {
      var NYC_LAT = 40.7128, NYC_LON = -74.0060;
      var rad = Math.PI / 180;
      var dayMs = 1000 * 60 * 60 * 24;
      var J1970 = 2440588, J2000 = 2451545;
      var e = rad * 23.4397;
      function toDays(date) { return date.valueOf() / dayMs - 0.5 + J1970 - J2000; }
      function solarMeanAnomaly(d) { return rad * (357.5291 + 0.98560028 * d); }
      function eclipticLongitude(M) {
        var C = rad * (1.9148 * Math.sin(M) + 0.0200 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
        var P = rad * 102.9372;
        return M + C + P + Math.PI;
      }
      function declination(l) { return Math.asin(Math.sin(l) * Math.sin(e)); }
      function julianCycle(d, lw) { return Math.round(d - 0.0009 - lw / (2 * Math.PI)); }
      function approxTransit(Ht, lw, n) { return 0.0009 + (Ht + lw) / (2 * Math.PI) + n; }
      function solarTransitJ(ds, M, L) { return J2000 + ds + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L); }
      function hourAngle(h, phi, d) { return Math.acos((Math.sin(h) - Math.sin(phi) * Math.sin(d)) / (Math.cos(phi) * Math.cos(d))); }
      function getSunTimes(date, lat, lng) {
        var lw = rad * -lng, phi = rad * lat, d = toDays(date);
        var n = julianCycle(d, lw), ds = approxTransit(0, lw, n);
        var M = solarMeanAnomaly(ds), L = eclipticLongitude(M), dec = declination(L);
        var Jnoon = solarTransitJ(ds, M, L);
        var h0 = -0.833 * rad;
        var w = hourAngle(h0, phi, dec);
        var Jset = solarTransitJ(approxTransit(w, lw, n), M, L);
        var Jrise = Jnoon - (Jset - Jnoon);
        var toMs = function (j) { return (j + 0.5 - J1970) * dayMs; };
        return { sunrise: toMs(Jrise), sunset: toMs(Jset) };
      }

      var SKYLINE_DAY = "/amtrakskyline.jpg?v=${logoVersion("amtrakskyline.jpg")}";
      var SKYLINE_DUSK = "/amtrakskylinedusk.jpg?v=${logoVersion("amtrakskylinedusk.jpg")}";
      var SKYLINE_NIGHT = "/amtrakskylinenight.jpg?v=${logoVersion("amtrakskylinenight.jpg")}";
      var heroSkylineEl = document.getElementById("heroSkyline");
      function updateHeroSkyline() {
        var now = Date.now();
        var events = [];
        [-1, 0, 1].forEach(function (dayOffset) {
          var t = getSunTimes(new Date(now + dayOffset * dayMs), NYC_LAT, NYC_LON);
          events.push({ t: t.sunrise, type: "sunrise" });
          events.push({ t: t.sunset, type: "sunset" });
        });
        events.sort(function (a, b) { return a.t - b.t; });
        var prev = null, next = null;
        events.forEach(function (ev) {
          if (ev.t <= now) prev = ev;
          if (ev.t > now && !next) next = ev;
        });
        var afterPrevGolden = prev && (now - prev.t) <= (prev.type === "sunrise" ? 60 : 10) * 60000;
        var beforeNextGolden = next && (next.t - now) <= (next.type === "sunrise" ? 60 : 90) * 60000;
        var src = (afterPrevGolden || beforeNextGolden) ? SKYLINE_DUSK
          : (prev && prev.type === "sunrise") ? SKYLINE_DAY
          : SKYLINE_NIGHT;
        heroSkylineEl.style.backgroundImage = "url('" + src + "')";
      }
      updateHeroSkyline();
      setInterval(updateHeroSkyline, 60000);
    })();

    (function () {
      var heroTrainEl = document.getElementById("heroTrainImg");
      function playHeroAnim() { heroTrainEl.classList.add("hero-ready"); }
      if (heroTrainEl.complete && heroTrainEl.naturalWidth > 0) playHeroAnim();
      else heroTrainEl.addEventListener("load", playHeroAnim);
    })();

    let allStations = [];
    let currentStation = "Penn Station";
    const BADGE_PLANE_SVG = '<svg width="9" height="9" viewBox="0 0 24 24" fill="#fff" xmlns="http://www.w3.org/2000/svg">' +
      '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2.5 1.5V22l4-1 4 1v-1.5L13 19v-5.5z"/></svg>';

    function formatTime(ms) {
      const d = new Date(ms);
      return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    }

    function updateClock() {
      const now = new Date();
      const h = String(now.getHours()).padStart(2, "0");
      const m = String(now.getMinutes()).padStart(2, "0");
      document.getElementById("currentTime").textContent = h + ":" + m;
    }
    setInterval(updateClock, 1000);
    updateClock();

    async function loadStations() {
      try {
        const res = await fetch("/api/lirr-stations");
        allStations = await res.json();
      } catch (e) {
        console.error("Failed to load stations:", e);
      }
    }

    const input = document.getElementById("stationInput");
    const autocompleteList = document.getElementById("autocompleteList");

    // Tapping back into the field with a station name already sitting in it
    // should read as "start a fresh search," not force a select-all/delete
    // first — clear it the instant it's focused.
    input.addEventListener("focus", function() {
      input.value = "";
      autocompleteList.classList.remove("show");
    });

    input.addEventListener("input", function() {
      const val = this.value.toLowerCase().trim();
      if (!val) {
        autocompleteList.classList.remove("show");
        return;
      }
      const matches = allStations.filter(s => s.name.toLowerCase().includes(val)).slice(0, 8);
      if (matches.length === 0) {
        autocompleteList.classList.remove("show");
        return;
      }
      autocompleteList.innerHTML = matches.map(s =>
        '<div class="autocomplete-item" data-name="' + esc(s.name) + '">' + esc(s.name) + '</div>'
      ).join("");
      autocompleteList.classList.add("show");
    });

    // A plain click on the list fires after the input's own blur on mobile
    // Safari, and the on-screen keyboard dismissing mid-tap can reflow the
    // list out from under the finger before that click lands — the tap
    // visibly does nothing. mousedown fires first, so preventDefault() here
    // keeps the input focused (no keyboard-dismiss reflow) and selection
    // happens right on the press instead of racing the blur.
    autocompleteList.addEventListener("mousedown", function(e) {
      const item = e.target.closest(".autocomplete-item");
      if (!item) return;
      e.preventDefault();
      selectStation(item.getAttribute("data-name"));
    });

    document.addEventListener("click", function(e) {
      if (e.target !== input && !e.target.closest(".autocomplete-list")) {
        autocompleteList.classList.remove("show");
      }
    });

    function selectStation(name) {
      currentStation = name;
      input.value = name;
      autocompleteList.classList.remove("show");
      document.getElementById("qlPenn").classList.toggle("active", name === "Penn Station");
      document.getElementById("qlJamaica").classList.toggle("active", name === "Jamaica");
      document.getElementById("qlGCT").classList.toggle("active", name === "Grand Central");
      loadBoard();
    }

    function esc(s) {
      return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    let currentDepartures = [];
    let detailMapInstance = null;
    let openTripId = null;
    // Set fresh by renderDetail() on every open/refresh — lets the stop-list
    // tap handler and the map markers' own click handlers reach each other
    // without renderDetail having to re-attach listeners every 30s refresh.
    let currentStops = [];
    let currentBoardIdx = -1;
    let currentRouteColor = "#888888";
    let stopMarkers = [];
    // Same full-route -> (3s) -> train's-neighborhood zoom every other
    // board's detail map does now. mapJustOpened is true only for the
    // render that follows a fresh tap (loadBoard()'s 30s refresh also
    // calls renderDetail() for an already-open sheet, which must never
    // re-trigger or yank the zoom); tightBoundsCache is the bounds that
    // 3-second zoom last settled on, re-applied on such a refresh instead
    // of resetting back out to the wide route view.
    let mapJustOpened = false;
    let tightBoundsCache = null;
    // Whether the rider has actually touched this map (pinch/scroll/drag/
    // double-tap) since it was opened — once true, a board-refresh re-render
    // restores the rider's own last view instead of re-applying
    // tightBoundsCache, which was otherwise overriding whatever they'd
    // deliberately zoomed or panned to moments earlier.
    let userAdjustedView = false;
    function captureDetailMapView() {
      if (!detailMapInstance || !userAdjustedView) return null;
      return { center: detailMapInstance.getCenter(), zoom: detailMapInstance.getZoom() };
    }
    function watchDetailMapUserInteraction() {
      var el = detailMapInstance.getContainer();
      var mark = function () { userAdjustedView = true; };
      ["wheel", "touchstart", "mousedown", "dblclick"].forEach(function (evt) {
        el.addEventListener(evt, mark, { passive: true });
      });
    }
    // Detail-sheet header photo pool — fetched once per page load from a
    // lirr/ folder beside this repo's bitcoin/ folder (see
    // /api/lirr-photos); a file dropped in or removed there takes effect
    // on the next page load, no deploy needed. Empty until the fetch
    // resolves, which is fine — a sheet opened in that brief window just
    // shows no photo rather than waiting on it.
    let lirrPhotoPool = [];
    fetch("/api/lirr-photos").then(r => r.json()).then(d => {
      lirrPhotoPool = (d && d.photos) || [];
    }).catch(() => {});
    // The last few photos shown, oldest first — excluded from the next
    // pick so reopening sheets back-to-back doesn't keep putting the same
    // one or two back up.
    let lirrPhotoHistory = [];
    function pickLirrPhoto() {
      if (!lirrPhotoPool.length) return null;
      const avoid = lirrPhotoHistory.slice(-Math.min(3, lirrPhotoPool.length - 1));
      let candidates = lirrPhotoPool.filter(p => avoid.indexOf(p) === -1);
      if (!candidates.length) candidates = lirrPhotoPool;
      const pick = candidates[Math.floor(Math.random() * candidates.length)];
      lirrPhotoHistory.push(pick);
      if (lirrPhotoHistory.length > 6) lirrPhotoHistory.shift();
      return pick;
    }
    function applyLirrHeaderPhoto(elOverlay) {
      const photo = pickLirrPhoto();
      if (photo) {
        elOverlay.classList.add("has-photo");
        elOverlay.style.setProperty("--tt-photo", 'url("/lirr-photos/' + encodeURIComponent(photo) + '")');
      } else {
        elOverlay.classList.remove("has-photo");
        elOverlay.style.removeProperty("--tt-photo");
      }
    }
    function tightBoundsAround(stops, centerIdx, livePt) {
      if (!stops.length) return null;
      const idx = centerIdx == null || centerIdx < 0 ? stops.length - 1 : Math.min(centerIdx, stops.length - 1);
      const lo = Math.max(0, idx - 2), hi = Math.min(stops.length - 1, idx + 2);
      const pts = [];
      for (let i = lo; i <= hi; i++) pts.push([stops[i].lat, stops[i].lon]);
      if (livePt) pts.push(livePt);
      return L.latLngBounds(pts);
    }
    function interpolateBounds(a, b, t) {
      const aSW = a.getSouthWest(), aNE = a.getNorthEast();
      const bSW = b.getSouthWest(), bNE = b.getNorthEast();
      return L.latLngBounds(
        [aSW.lat + (bSW.lat - aSW.lat) * t, aSW.lng + (bSW.lng - aSW.lng) * t],
        [aNE.lat + (bNE.lat - aNE.lat) * t, aNE.lng + (bNE.lng - aNE.lng) * t]
      );
    }

    async function loadBoard() {
      try {
        const res = await fetch("/api/lirr-board?station=" + encodeURIComponent(currentStation));
        const data = await res.json();
        // The server now keeps a departed train listed for a few minutes
        // past its own departure (same grace window as the Amtrak/NJT
        // boards), so this only needs to drop rows the server never sent
        // (no depMs at all), not re-filter by time itself.
        const rows = (data.rows || []).filter(r => r.depMs != null);
        currentDepartures = rows;

        const board = document.getElementById("board");
        if (rows.length === 0) {
          board.innerHTML = '<div class="board-empty">No upcoming departures</div>';
        } else {
          board.innerHTML = rows.map(row => {
            const route = row.route || {};
            // Same branch can end at either Manhattan terminal depending on
            // the specific trip, so the branch's own line color doesn't
            // actually say which one a given row is headed to — Penn and
            // GCT rows go flat black instead (blending into the board
            // itself, no bar at all), with the terminal called out by the
            // text color (red/green) alone.
            let bg = route.color || "666666";
            let fg = route.textColor || "ffffff";
            if (row.destName === "Penn Station") { bg = "000000"; fg = "ff3b30"; }
            else if (row.destName === "Grand Central") { bg = "000000"; fg = "34c759"; }
            const departed = row.state === "departed";
            const track = departed ? '<span class="dep-gone">Departed</span>' : (row.track ? esc(row.track) : "");
            // The Jamaica-for-JFK badge is Penn/GCT-specific — those are the
            // two terminals where "can I reach JFK from this train" is a
            // live question riders actually have; standing at Jamaica
            // itself (or anywhere past it) it's moot.
            const badge = (currentStation === "Penn Station" || currentStation === "Grand Central") && row.viaJamaica
              ? '<span class="board-badge" title="Stops at Jamaica (JFK AirTrain)">' + BADGE_PLANE_SVG + '</span>'
              : "";
            return '<div class="dep' + (departed ? ' departed' : '') + '" data-trip-id="' + esc(row.tripId) + '">' +
              '<div class="dep-bar" style="background:#' + bg + '; color:#' + fg + ';">' +
              '<div class="dep-time">' + formatTime(row.depMs) + '</div>' +
              '<div class="dep-dest"><span class="dep-dest-name">' + esc(row.destName) + '</span>' + badge + '</div>' +
              '<div class="dep-track">' + track + '</div>' +
              '</div>' +
              '</div>';
          }).join("");
        }

        // If the detail sheet is open for a trip still on the board, refresh
        // it in place (delay/track can change while the rider is looking).
        if (openTripId) {
          const row = currentDepartures.find(r => r.tripId === openTripId);
          if (row) renderDetail(row); else closeDetail();
        }
      } catch (e) {
        document.getElementById("board").innerHTML = '<div class="board-empty">Error loading departures</div>';
      }
    }

    function openDetail(tripId) {
      const row = currentDepartures.find(r => r.tripId === tripId);
      if (!row) return;
      openTripId = tripId;
      mapJustOpened = true;
      tightBoundsCache = null;
      userAdjustedView = false;
      document.getElementById("detailOverlay").classList.add("show");
      renderDetail(row);
    }

    // #board's innerHTML gets replaced wholesale every 30s by loadBoard(),
    // so a per-row onclick attribute can vanish mid-tap if that refresh
    // lands between touchstart and touchend — the row the finger is still
    // on isn't the same DOM node anymore, and the tap silently does
    // nothing. Delegating from document instead means the listener itself
    // never gets torn down; it just looks up whatever .dep is at the
    // current click target each time, same fix as the station autocomplete
    // list needed for the same underlying "list gets rebuilt under you"
    // reason.
    document.addEventListener("click", function(e) {
      const row = e.target.closest(".dep");
      if (!row) return;
      const tripId = row.getAttribute("data-trip-id");
      if (tripId) openDetail(tripId);
    });

    function closeDetail() {
      openTripId = null;
      document.getElementById("detailOverlay").classList.remove("show");
      if (detailMapInstance) { detailMapInstance.remove(); detailMapInstance = null; }
    }

    // Normal (unselected) style for a stop's map marker — pulled out so both
    // the initial render and focusStop()'s "reset everything else" pass use
    // the exact same rule for what "not selected" looks like.
    function markerStyleFor(i) {
      const isBoard = i === currentBoardIdx;
      const isEnds = i === 0 || i === currentStops.length - 1;
      return {
        radius: isBoard ? 8 : isEnds ? 7 : 5,
        color: "#fff", weight: 2,
        fillColor: isBoard ? "#4ade80" : currentRouteColor,
        fillOpacity: 1,
      };
    }

    // Tapping a stop — on the map or in the list — highlights it in both
    // places and zooms the map in on it, instead of leaving the two views
    // disconnected from each other.
    function focusStop(i) {
      const s = currentStops[i];
      if (!s) return;
      stopMarkers.forEach((m, j) => { if (m) m.setStyle(markerStyleFor(j)); });
      if (stopMarkers[i]) {
        stopMarkers[i].setStyle({ radius: 10, color: "#facc15", weight: 3, fillColor: "#facc15", fillOpacity: 1 });
        stopMarkers[i].openPopup();
      }
      if (s.lat != null && s.lon != null && detailMapInstance) {
        detailMapInstance.flyTo([s.lat, s.lon], Math.max(detailMapInstance.getZoom(), 13), { duration: 0.5 });
      }
      document.querySelectorAll(".stop-item.selected").forEach(el => el.classList.remove("selected"));
      const rowEl = document.querySelector('.stop-item[data-stop-idx="' + i + '"]');
      if (rowEl) {
        rowEl.classList.add("selected");
        rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    document.getElementById("detailStops").addEventListener("click", function(e) {
      const rowEl = e.target.closest(".stop-item");
      if (!rowEl) return;
      const idx = rowEl.getAttribute("data-stop-idx");
      if (idx != null) focusStop(+idx);
    });

    function statusBadgeHTML(delayMin) {
      if (delayMin == null) return "";
      if (delayMin <= 1) return '<span class="train-status-badge ontime">On time</span>';
      if (delayMin < 15) return '<span class="train-status-badge late">' + delayMin + 'm late</span>';
      return '<span class="train-status-badge verylate">' + delayMin + 'm late</span>';
    }
    function rowStatusBadgeHTML(row) {
      if (row.state === "departed") return '<span class="train-status-badge gone">Departed</span>';
      return statusBadgeHTML(row.delayMs != null ? Math.round(row.delayMs / 60000) : null);
    }

    // The header's own color wedge carries the upcoming stop (same
    // "Next"/"Arrived" wording the Amtrak/NJT detail sheets use) — a live,
    // in-progress read on where the train actually is right now, distinct
    // from "Board here"/"Final stop" in the stop list below, which stay
    // anchored on the boarding station regardless of the train's position.
    // LIRR's interpolated trains carry no mph figure, so there's no speed
    // line here the way Amtrak's wedge has one.
    function wedgeInfoHTML(stations, nextIdx) {
      if (!stations || !stations.length) return "";
      const atIdx = nextIdx === -1 ? stations.length - 1 : nextIdx;
      const tag = nextIdx === -1 ? "Arrived" : "Next";
      return '<div class="detail-wedge-next-tag">' + tag + '</div>' +
        '<div class="detail-wedge-next">' + esc(stations[atIdx].name) + '</div>';
    }

    function renderDetail(row) {
      const route = row.route || {};
      document.getElementById("detailTitle").textContent =
        formatTime(row.depMs) + " to " + row.destName + (route.name ? " \\u2014 " + route.name : "");
      document.getElementById("detailSub").innerHTML = "LIRR " + rowStatusBadgeHTML(row);
      document.getElementById("detailPosition").innerHTML =
        "Headed to <b>" + esc(row.destName) + "</b>" + (row.track ? " &middot; Track " + esc(row.track) : "");

      const stops = row.stops || [];
      // stops is now the WHOLE trip (true origin through true terminus), so
      // the boarding station is wherever its own stopId shows up, not
      // necessarily index 0 — everything before it is earlier on this same
      // run and gets dimmed rather than treated as "not boarding here".
      const boardIdx = stops.findIndex(s => s.stopId === row.boardStopId);
      // Separate from boardIdx — the first stop not yet actually reached,
      // same "next" the other boards' detail sheets compute, feeding just
      // the header wedge above.
      const now = Date.now();
      let nextIdx = -1;
      for (let ni = 0; ni < stops.length; ni++) {
        const ref = stops[ni].arrMs != null ? stops[ni].arrMs : stops[ni].depMs;
        if (ref == null || now < ref) { nextIdx = ni; break; }
      }
      document.getElementById("detailWedgeInfo").innerHTML = wedgeInfoHTML(stops, nextIdx);
      currentStops = stops;
      currentBoardIdx = boardIdx;
      currentRouteColor = "#" + (route.color || "888888");
      const detailOverlayEl = document.getElementById("detailOverlay");
      detailOverlayEl.style.setProperty("--tt-accent", currentRouteColor);
      detailOverlayEl.style.setProperty("--tt-head-fg", "#" + (route.textColor || "ffffff"));
      // A live board refresh re-renders whichever sheet is already open
      // through this same function, so the photo is only (re)picked on a
      // genuinely fresh tap — mapJustOpened is already exactly that
      // signal, set in openDetail and still true the first time this runs.
      if (mapJustOpened) applyLirrHeaderPhoto(detailOverlayEl);
      stopMarkers = [];
      document.getElementById("detailStops").innerHTML = stops.map((s, i) => {
        const isBoard = i === boardIdx;
        const isDest = i === stops.length - 1;
        const isBeforeBoard = boardIdx !== -1 && i < boardIdx;
        const cls = (isBoard ? " next" : "") + (isDest ? " dest" : "") + (isBeforeBoard ? " past" : "");
        const tag = isBoard ? "Board here" : isDest ? "Final stop" : "";
        const timesHTML = [
          s.arrMs != null ? '<span class="stt-label">Arr</span> <span class="stt-time">' + formatTime(s.arrMs) + '</span>' : "",
          s.depMs != null ? '<span class="stt-label">Dep</span> <span class="stt-time">' + formatTime(s.depMs) + '</span>' : "",
        ].filter(Boolean).join(" &nbsp;&middot;&nbsp; ");
        return '<div class="stop-item' + cls + '" data-stop-idx="' + i + '">' +
          '<div class="stop-row-top">' +
            '<span class="stop-name">' + esc(s.name) + '</span>' +
            (tag ? '<span class="stop-status' + (isBoard ? ' next' : '') + '">' + tag + '</span>' : '') +
          '</div>' +
          '<div class="stop-times">' + (timesHTML || "&mdash;") + '</div>' +
          '</div>';
      }).join("");

      const savedDetailMapView = captureDetailMapView();
      if (detailMapInstance) { detailMapInstance.remove(); detailMapInstance = null; }
      detailMapInstance = L.map("detailMap", { zoomControl: false, attributionControl: false });
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18 }).addTo(detailMapInstance);

      const hasVehicle = row.vehicle && row.vehicle.lat != null && row.vehicle.lon != null;
      const livePt = hasVehicle ? [row.vehicle.lat, row.vehicle.lon] : null;
      const pts = stops.filter(s => s.lat != null && s.lon != null).map(s => [s.lat, s.lon]);
      // No live GPS for this trip right now (common off-peak) — the
      // boarding station is still the one place on this route a rider
      // actually cares about, so it stands in as the zoom's center.
      const tightBounds = pts.length ? tightBoundsAround(pts.map((p, i) => ({ lat: p[0], lon: p[1] })), boardIdx, livePt) : null;
      const wideBounds = pts.length ? L.latLngBounds(pts) : null;
      if (pts.length) {
        L.polyline(pts, { color: currentRouteColor, weight: 4 }).addTo(detailMapInstance);
        stops.forEach((s, i) => {
          if (s.lat == null || s.lon == null) return;
          const marker = L.circleMarker([s.lat, s.lon], markerStyleFor(i))
            .bindPopup(esc(s.name) + (i === boardIdx ? " (boarding)" : ""))
            .addTo(detailMapInstance);
          marker.on("click", () => focusStop(i));
          stopMarkers[i] = marker;
        });
        watchDetailMapUserInteraction();
        if (savedDetailMapView) {
          detailMapInstance.setView(savedDetailMapView.center, savedDetailMapView.zoom, { animate: false });
        } else if (tightBoundsCache) {
          detailMapInstance.fitBounds(tightBoundsCache, { padding: [32, 32] });
        } else {
          detailMapInstance.fitBounds(wideBounds, { padding: [24, 24] });
        }
      } else if (savedDetailMapView) {
        detailMapInstance.setView(savedDetailMapView.center, savedDetailMapView.zoom, { animate: false });
      } else {
        detailMapInstance.setView([40.75, -73.5], 9);
      }
      // The train's actual live GPS, when the realtime feed has one for this
      // trip — bigger and higher-contrast than the fixed stop dots (a white
      // halo under a bright yellow dot) so it reads as "the one that moves"
      // at a glance, same convention the NEC map uses for its live marker.
      if (hasVehicle) {
        L.circleMarker(livePt, { radius: 13, color: "#fff", weight: 0, fillColor: "#fff", fillOpacity: 1 }).addTo(detailMapInstance);
        L.circleMarker(livePt, { radius: 9, color: "#000", weight: 2.5, fillColor: "#f5c518", fillOpacity: 1 })
          .bindTooltip("Live position", { direction: "top" })
          .addTo(detailMapInstance);
      }
      setTimeout(() => { if (detailMapInstance) detailMapInstance.invalidateSize(); }, 60);

      // Whole route first, then a medium pull-in at 1s, then a tight one at
      // 2s onto the train's own neighborhood — where it then stays put,
      // since tightBoundsCache keeps every later refresh right there
      // instead of recomputing the wide fit. Only on the tap that opened
      // the sheet.
      if (mapJustOpened) {
        mapJustOpened = false;
        if (tightBounds && wideBounds) {
          const mapAtOpen = detailMapInstance;
          const mediumBounds = interpolateBounds(wideBounds, tightBounds, 0.5);
          setTimeout(() => {
            if (detailMapInstance === mapAtOpen) {
              detailMapInstance.flyToBounds(mediumBounds, { padding: [32, 32], duration: 1 });
            }
          }, 1000);
          setTimeout(() => {
            if (detailMapInstance === mapAtOpen) {
              detailMapInstance.flyToBounds(tightBounds, { padding: [32, 32], duration: 1 });
              tightBoundsCache = tightBounds;
            }
          }, 2000);
        }
      }
    }

    loadStations().then(() => {
      selectStation("Penn Station");
      setInterval(loadBoard, 30000);
    });
  </script>
</body>
</html>`;

const travelPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>Travel</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
  --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66;
  --green: #22c55e; --red: #ef4444; --yellow: #f5c518; --blue: #5ac8fa;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 32px; }
.tp-topbar { display: flex; align-items: center; gap: 10px; padding: 4px 2px 16px; }
.tp-back {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; align-items: center; justify-content: center; font-size: 16px; text-decoration: none;
}
.tp-back:active { background: var(--panel); }
.tp-brand { font-size: 12px; font-weight: 800; letter-spacing: 2px; color: var(--text2); text-transform: uppercase; }

.flights-section { margin-top: 16px; scroll-margin-top: 10px; }
.flights-hdr { display: flex; align-items: center; gap: 8px; padding: 0 4px 8px; }
/* the section owns the blue the Search button uses, so that colour reads as
   this feature's rather than as one stray accent */
.flights-title { font-size: 12px; letter-spacing: 2px; font-weight: 800; text-transform: uppercase; color: #5ac8fa; }
.flights-sub { font-size: 10px; color: var(--text3); }
.fl-keybtn {
  margin-left: auto; flex-shrink: 0;
  width: 24px; height: 24px; border-radius: 7px;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text3);
  display: flex; align-items: center; justify-content: center;
}
.fl-keybtn.set { color: var(--text2); }
.fl-keybtn.needed { color: var(--yellow); border-color: rgba(245,197,24,0.4); }
.fl-keybtn:active { background: var(--panel); }

.fl-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 12px 13px; }
.fl-field { margin-bottom: 9px; }
.fl-label { font-size: 9px; letter-spacing: 1.4px; font-weight: 800; text-transform: uppercase; color: var(--text3); margin-bottom: 4px; }
.fl-input {
  width: 100%; background: var(--panel2); border: 1px solid var(--border); border-radius: 9px;
  color: var(--text1); font-size: 15px; font-weight: 700; letter-spacing: 1.2px;
  padding: 9px 11px; text-transform: uppercase;
}
.fl-input::placeholder { color: var(--text3); font-weight: 500; letter-spacing: 0.5px; text-transform: none; }
.fl-input:focus { outline: none; border-color: rgba(90,200,250,0.55); background: rgba(90,200,250,0.06); }
.fl-chips { display: flex; gap: 5px; margin-top: 6px; flex-wrap: wrap; }
.fl-chip {
  font-size: 10.5px; font-weight: 800; letter-spacing: 0.8px;
  padding: 4px 10px; border-radius: 20px;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text2);
}
.fl-chip.on { background: var(--text1); color: #000; border-color: var(--text1); }

.fl-row2 { display: flex; gap: 9px; align-items: flex-end; }
.fl-row2 > .fl-field { flex: 1; margin-bottom: 0; }
/* the native picker sits invisibly on top of the styled label so iOS opens
   its own date wheel on tap while the page keeps the relative wording */
.fl-date-wrap { position: relative; }
.fl-date-display {
  background: var(--panel2); border: 1px solid var(--border); border-radius: 9px;
  color: var(--text1); font-size: 15px; font-weight: 700; padding: 9px 11px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.fl-date-wrap input[type="date"] {
  position: absolute; inset: 0; width: 100%; height: 100%;
  opacity: 0; border: 0; padding: 0; margin: 0;
}
.fl-go {
  width: 100%; margin-top: 11px; padding: 11px; border-radius: 10px;
  border: 1px solid rgba(90,200,250,0.5); background: rgba(90,200,250,0.14); color: #5ac8fa;
  font-size: 12.5px; font-weight: 800; letter-spacing: 1.6px; text-transform: uppercase;
}
.fl-go:active { background: rgba(90,200,250,0.24); }
.fl-go:disabled { opacity: 0.5; }
.fl-key { display: none; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border); }
.fl-key.on { display: block; }
.fl-key-row { display: flex; gap: 7px; }
.fl-key-row input {
  flex: 1; min-width: 0; background: var(--panel2); border: 1px solid var(--border); border-radius: 9px;
  color: var(--text1); font-size: 13px; padding: 8px 10px; letter-spacing: 1px;
}
.fl-key-row input:focus { outline: none; border-color: rgba(90,200,250,0.55); }
.fl-key-row button {
  padding: 8px 14px; border-radius: 9px; font-size: 11px; font-weight: 800; letter-spacing: 1px;
  border: 1px solid rgba(90,200,250,0.5); background: rgba(90,200,250,0.14); color: #5ac8fa;
}
.fl-key-note { font-size: 9.5px; color: var(--text3); margin-top: 6px; line-height: 1.45; }
.fl-msg { font-size: 11.5px; color: var(--text3); margin-top: 9px; text-align: center; font-style: italic; }
.fl-msg.err { color: var(--red); font-style: normal; }
.fl-raw-btn { display: block; margin: 6px auto 0; background: none; border: none;
  font-size: 10px; color: var(--text3); text-decoration: underline; padding: 4px; }
.fl-raw-btn:active { color: var(--text2); }

.fl-results { display: flex; flex-direction: column; gap: 7px; margin-top: 9px; }

.fl-sorts { display: flex; gap: 6px; margin-bottom: 8px; }
.fl-sort { flex: 1; padding: 8px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: var(--text2); font-size: 13px; font-weight: 600; cursor: pointer; transition: all 0.2s; }
.fl-sort:hover { border-color: var(--blue); color: var(--blue); }
.fl-sort.active { background: var(--blue); border-color: var(--blue); color: #fff; }

/* the two headline fares, one per cabin, above the split lists */
.fl-tiles { display: flex; gap: 8px; }
.fl-tile {
  flex: 1; min-width: 0; text-align: left;
  background: var(--panel); border: 1px solid var(--border); border-radius: 13px; padding: 10px 12px;
}
.fl-tile .lbl { font-size: 8.5px; letter-spacing: 1.2px; font-weight: 900; text-transform: uppercase; color: var(--text3); }
.fl-tile .amt { font-size: 22px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; letter-spacing: -0.4px; margin-top: 1px; }
.fl-tile .sub { font-size: 9.5px; color: var(--text3); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-tile.first-cabin { border-color: rgba(192,132,252,0.3); background: linear-gradient(180deg, rgba(192,132,252,0.05), rgba(0,0,0,0)); }
.fl-tile.first-cabin .lbl { color: #c084fc; }
.fl-tile:disabled { opacity: 0.4; }
.fl-tile:not(:disabled):active { border-color: rgba(90,200,250,0.6); }

.fl-group { font-size: 9.5px; letter-spacing: 1.8px; font-weight: 900; text-transform: uppercase;
  color: var(--text3); padding: 8px 4px 0; }
.fl-group.first-cabin { color: #c084fc; }

/* where a tile lands you */
.fl-item.flash { animation: flItemFlash 1.8s ease-out; }
@keyframes flItemFlash {
  0%, 22% { border-color: rgba(90,200,250,0.85); background-color: rgba(90,200,250,0.13); }
  100% { border-color: var(--border); background-color: transparent; }
}
.fl-item { position: relative; background: var(--panel); border: 1px solid var(--border); border-radius: 13px; padding: 10px 12px; }
.fl-item.first-cabin { border-color: rgba(192,132,252,0.32); background: linear-gradient(180deg, rgba(192,132,252,0.055), rgba(0,0,0,0)); }
.fl-top { display: flex; align-items: center; gap: 9px; }
.fl-logo { width: 26px; height: 26px; border-radius: 7px; background: #fff; object-fit: contain; flex-shrink: 0; padding: 2px; }
.fl-carrier { flex: 1; min-width: 0; }
.fl-carrier .nm { font-size: 12.5px; font-weight: 700; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fl-carrier .fn { font-size: 9.5px; color: var(--text3); letter-spacing: 0.4px; }
.fl-price { text-align: right; flex-shrink: 0; }
.fl-price .amt { font-size: 19px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; letter-spacing: -0.3px; }
.fl-price .cab { font-size: 8.5px; font-weight: 900; letter-spacing: 1.2px; text-transform: uppercase; color: var(--text3); }
.fl-item.first-cabin .fl-price .cab { color: #c084fc; }

.fl-times { display: flex; align-items: center; gap: 8px; margin-top: 9px; }
.fl-end { text-align: center; }
.fl-end .t { font-size: 15px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; }
.fl-end .a { font-size: 9.5px; font-weight: 800; letter-spacing: 1px; color: var(--text3); }
.fl-end .t sup { font-size: 8.5px; color: var(--yellow); font-weight: 800; }
.fl-path { flex: 1; text-align: center; position: relative; }
.fl-path .bar { height: 1px; background: linear-gradient(90deg, rgba(255,255,255,0.05), rgba(255,255,255,0.28), rgba(255,255,255,0.05)); margin: 7px 0 5px; position: relative; }
.fl-path .bar::after { content: ""; position: absolute; right: -1px; top: -2px; width: 5px; height: 5px; border-radius: 50%; background: rgba(255,255,255,0.4); }
.fl-path .dur { font-size: 9.5px; color: var(--text3); font-variant-numeric: tabular-nums; }
.fl-path .via { font-size: 10px; color: var(--text2); font-weight: 700; }
.fl-path .via.direct { color: var(--green); }

.fl-meta { font-size: 10px; color: var(--text3); margin-top: 7px; line-height: 1.45; }
.fl-meta b { color: var(--text2); font-weight: 700; }
.fl-flags { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 8px; }
.fl-flag { font-size: 8.5px; font-weight: 900; letter-spacing: 0.9px; padding: 3px 7px; border-radius: 5px; text-transform: uppercase; }
.fl-flag.cheap { background: var(--green); color: #042a12; }
.fl-flag.wide { background: rgba(90,200,250,0.15); color: #5ac8fa; }
.fl-flag.longlay { background: rgba(245,197,24,0.15); color: var(--yellow); }
/* "good to know" flags, from Google's own per-flight notes */
.fl-flag.gtk { background: rgba(148,163,184,0.16); color: #94a3b8; }
.fl-flag.gtk.delay { background: rgba(239,68,68,0.15); color: #ef4444; }

.fl-pricegraph { margin-bottom: 10px; }
.fl-pg-hdr { display: flex; align-items: baseline; justify-content: space-between; padding: 2px 2px 6px; }
.fl-pg-title { font-size: 10px; letter-spacing: 1px; font-weight: 800; text-transform: uppercase; color: var(--text3); }
.fl-pg-expand { font-size: 10px; font-weight: 800; color: #5ac8fa; background: none; border: none; padding: 4px; }
.fl-pg-expand:disabled { color: var(--text3); }
.fl-pg-wrap { position: relative; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 8px 6px 4px; }
.fl-pg-wrap canvas { display: block; width: 100%; height: 108px; }
.fl-pg-msg { font-size: 10.5px; color: var(--text3); padding: 10px; text-align: center; }

/* tap to pick an itinerary for the compare/export bar below */
.fl-pick { width: 21px; height: 21px; border-radius: 50%; flex-shrink: 0; padding: 0;
  border: 1.5px solid var(--border); background: transparent;
  display: flex; align-items: center; justify-content: center; }
.fl-pick svg { width: 12px; height: 12px; color: #5ac8fa; opacity: 0; }
.fl-item.picked { border-color: rgba(90,200,250,0.5); }
.fl-item.picked .fl-pick { background: rgba(90,200,250,0.2); border-color: #5ac8fa; }
.fl-item.picked .fl-pick svg { opacity: 1; }

.fl-selectbar { display: flex; align-items: center; gap: 7px; padding: 2px 2px 10px; }
.fl-selectbar .cnt { font-size: 11px; font-weight: 800; color: #5ac8fa; letter-spacing: 0.3px; margin-right: auto; }
.fl-sb-btn { font-size: 10.5px; font-weight: 800; letter-spacing: 0.3px; padding: 7px 11px; border-radius: 8px;
  border: 1px solid rgba(90,200,250,0.5); background: rgba(90,200,250,0.14); color: #5ac8fa; }
.fl-sb-btn:active { background: rgba(90,200,250,0.24); }
.fl-sb-btn.ghost { border-color: var(--border); background: transparent; color: var(--text2); }

/* ── hotels ──
   Its own accent rather than the flights blue, so the two travel panels read
   as siblings instead of one long section. The key itself is shared. */
.hotels-section { margin-top: 18px; scroll-margin-top: 10px; }
.hotels-title { font-size: 12px; letter-spacing: 2px; font-weight: 800; text-transform: uppercase; color: #2dd4bf; }
/* a place name, not an airport code — so no uppercasing or letter-spacing */
.ht-where { text-transform: none; letter-spacing: 0.2px; font-size: 14.5px; }
.ht-where::placeholder { letter-spacing: 0.2px; }
.hotels-section .fl-input:focus { border-color: rgba(45,212,191,0.55); background: rgba(45,212,191,0.06); }
.hotels-section .fl-chip.on { background: #2dd4bf; color: #04231f; border-color: #2dd4bf; }
/* the date row zeroes its own bottom margin, so this label needs the gap */
.ht-guests { margin-top: 11px; margin-bottom: 0; }
.ht-guests .fl-chips { margin-top: 0; }
.ht-go { border-color: rgba(45,212,191,0.5); background: rgba(45,212,191,0.14); color: #2dd4bf; }
.ht-go:active { background: rgba(45,212,191,0.24); }
.hotels-section .fl-sort:hover { border-color: #2dd4bf; color: #2dd4bf; }
.hotels-section .fl-sort.active { background: #2dd4bf; border-color: #2dd4bf; color: #04231f; }

.ht-item { background: var(--panel); border: 1px solid var(--border); border-radius: 13px; padding: 10px 12px; }
.ht-item.flash { animation: flItemFlash 1.8s ease-out; }
.ht-top { display: flex; align-items: flex-start; gap: 10px; }
.ht-thumb { width: 54px; height: 54px; border-radius: 9px; object-fit: cover; flex-shrink: 0; background: var(--panel2); }
.ht-thumb.ph { display: flex; align-items: center; justify-content: center; font-size: 17px; color: var(--text3); }
.ht-id { flex: 1; min-width: 0; }
.ht-id .nm { font-size: 13px; font-weight: 700; color: var(--text1); line-height: 1.3; }
.ht-id .cls { font-size: 9.5px; color: var(--text3); letter-spacing: 0.4px; margin-top: 2px; }
.ht-stars { color: var(--yellow); letter-spacing: 1px; }
.ht-rate { display: flex; align-items: baseline; gap: 5px; margin-top: 3px; }
.ht-rate .sc { font-size: 12px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; }
.ht-rate .rv { font-size: 9.5px; color: var(--text3); }
.ht-price { text-align: right; flex-shrink: 0; }
.ht-price .amt { font-size: 19px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; letter-spacing: -0.3px; }
.ht-price .per { font-size: 8.5px; font-weight: 900; letter-spacing: 1.2px; text-transform: uppercase; color: var(--text3); }
.ht-price .tot { font-size: 9.5px; color: var(--text2); margin-top: 3px; font-variant-numeric: tabular-nums; }
.ht-amen { font-size: 10px; color: var(--text3); margin-top: 8px; line-height: 1.45; }
.fl-flag.rated { background: rgba(45,212,191,0.15); color: #2dd4bf; }
.fl-flag.deal { background: rgba(249,115,22,0.16); color: var(--orange); }
/* amenity badges, each its own hue so the row reads by colour at a glance */
.fl-flag.b-paw    { background: rgba(245,197,24,0.16);  color: var(--yellow); padding: 3px 8px; }
.fl-flag.b-pool   { background: rgba(56,189,248,0.16);  color: #38bdf8; }
.fl-flag.b-spa    { background: rgba(244,114,182,0.16); color: #f472b6; }
.fl-flag.b-bar    { background: rgba(167,139,250,0.16); color: #a78bfa; }
.fl-flag.b-turn   { background: rgba(148,163,184,0.18); color: #94a3b8; }
.fl-flag.b-dine   { background: rgba(163,230,53,0.15);  color: #a3e635; }
.fl-flag.b-casino { background: rgba(232,121,249,0.16); color: #e879f9; }
.fl-flag.b-shuttle { background: rgba(251,191,36,0.16); color: #fbbf24; padding: 3px 8px; }
.fl-flag.b-drink   { background: rgba(251,113,133,0.16); color: #fb7185; padding: 3px 8px; }
.fl-flag.b-laundry { background: rgba(34,211,238,0.16); color: #22d3ee; padding: 3px 8px; }
.fl-flag.b-biz     { background: rgba(96,165,250,0.16); color: #60a5fa; }
.paw-svg { width: 13px; height: 13px; display: block; }
.fl-tile.ht-tile.best { border-color: rgba(45,212,191,0.32); background: linear-gradient(180deg, rgba(45,212,191,0.055), rgba(0,0,0,0)); }
.fl-tile.ht-tile.best .lbl { color: #2dd4bf; }
.ht-item.tappable { cursor: pointer; }
.ht-item.tappable:active { background: var(--panel2); }

/* ── the detail sheet ── */
.ht-sheet { position: fixed; inset: 0; z-index: 60; display: none; }
.ht-sheet.on { display: block; }
.ht-scrim { position: absolute; inset: 0; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
.ht-panel {
  position: absolute; left: 0; right: 0; bottom: 0; top: 24px;
  background: var(--bg); border-top: 1px solid var(--border);
  border-radius: 18px 18px 0 0; overflow: hidden;
  animation: htUp 0.24s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes htUp { from { transform: translateY(26px); opacity: 0; } to { transform: none; opacity: 1; } }
.ht-grip { width: 34px; height: 4px; border-radius: 3px; background: var(--border); margin: 8px auto 0; }
.ht-close {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  width: 30px; height: 30px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text2);
  font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.ht-close:active { background: var(--panel); color: var(--text1); }
.ht-body {
  position: absolute; inset: 20px 0 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: 4px 13px calc(26px + env(safe-area-inset-bottom));
}
.ht-load { text-align: center; color: var(--text3); font-size: 12px; font-style: italic; padding: 40px 0; }
.ht-load.err { color: var(--red); font-style: normal; }

/* gallery: a snapping filmstrip rather than a grid, so one photo reads big */
.ht-gal { display: flex; gap: 7px; overflow-x: auto; scroll-snap-type: x mandatory; margin: 0 -13px; padding: 0 13px 2px; }
.ht-gal::-webkit-scrollbar { display: none; }
.ht-gal img { width: 82%; height: 190px; flex: 0 0 auto; object-fit: cover; border-radius: 12px; scroll-snap-align: center; background: var(--panel2); }
.ht-count { font-size: 9.5px; color: var(--text3); text-align: right; margin-top: 4px; letter-spacing: 0.5px; }

.ht-d-name { font-size: 19px; font-weight: 800; color: var(--text1); line-height: 1.25; margin-top: 10px; letter-spacing: -0.2px; }
.ht-d-sub { font-size: 10.5px; color: var(--text3); margin-top: 3px; }
.ht-d-rate { display: flex; align-items: baseline; gap: 6px; margin-top: 6px; }
.ht-d-rate .big { font-size: 17px; font-weight: 800; color: var(--text1); }
.ht-d-rate .of { font-size: 10px; color: var(--text3); }

.ht-sec { margin-top: 18px; }
.ht-sec-h { font-size: 9.5px; letter-spacing: 1.5px; font-weight: 800; text-transform: uppercase; color: #2dd4bf; margin-bottom: 8px; }
.ht-kv { display: flex; gap: 10px; font-size: 11.5px; color: var(--text2); padding: 6px 0; border-bottom: 1px solid var(--border); line-height: 1.45; }
.ht-kv:last-child { border-bottom: 0; }
.ht-kv .k { flex: 0 0 84px; color: var(--text3); font-weight: 700; }
.ht-kv .v { flex: 1; min-width: 0; }
/* place names need the room a field label does not */
.ht-kv.ht-near .k { flex: 1 1 auto; color: var(--text1); font-weight: 600; }
.ht-kv.ht-near .v { flex: 0 0 auto; text-align: right; color: var(--text3); }

.ht-map { width: 100%; height: 190px; border: 1px solid var(--border); border-radius: 12px; background: var(--panel2); display: block; }
.ht-coord { font-size: 9.5px; color: var(--text3); margin-top: 5px; font-variant-numeric: tabular-nums; }

.ht-src { display: flex; align-items: center; gap: 9px; padding: 8px 0; border-bottom: 1px solid var(--border); }
.ht-src:last-child { border-bottom: 0; }
.ht-src img { width: 20px; height: 20px; border-radius: 5px; background: #fff; object-fit: contain; padding: 1px; flex-shrink: 0; }
.ht-src .nm { flex: 1; min-width: 0; font-size: 12px; color: var(--text1); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ht-src .off { font-size: 8px; font-weight: 900; letter-spacing: 0.8px; color: #2dd4bf; text-transform: uppercase; }
.ht-src .pr { font-size: 13px; font-weight: 800; color: var(--text1); font-variant-numeric: tabular-nums; flex-shrink: 0; }
.ht-src .pr small { display: block; font-size: 9px; font-weight: 600; color: var(--text3); text-align: right; }

.ht-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 5px; }
.ht-bar .st { font-size: 10px; color: var(--text3); width: 26px; flex-shrink: 0; font-variant-numeric: tabular-nums; }
.ht-bar .track { flex: 1; height: 6px; border-radius: 3px; background: var(--panel2); overflow: hidden; }
.ht-bar .fill { height: 100%; background: var(--yellow); border-radius: 3px; }
.ht-bar .ct { font-size: 9.5px; color: var(--text3); width: 44px; text-align: right; flex-shrink: 0; font-variant-numeric: tabular-nums; }

.ht-topic { padding: 7px 0; border-bottom: 1px solid var(--border); }
.ht-topic:last-child { border-bottom: 0; }
.ht-topic .th { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
.ht-topic .nm { font-size: 11.5px; font-weight: 700; color: var(--text1); }
.ht-topic .mn { font-size: 9.5px; color: var(--text3); }
.ht-split { display: flex; height: 5px; border-radius: 3px; overflow: hidden; margin-top: 5px; background: var(--panel2); }
.ht-split i { display: block; height: 100%; }
.ht-split .pos { background: var(--green); }
.ht-split .neu { background: var(--text3); }
.ht-split .neg { background: var(--red); }

.ht-chiplist { display: flex; flex-wrap: wrap; gap: 5px; }
.ht-chiplist span { font-size: 10.5px; padding: 5px 9px; border-radius: 7px; background: var(--panel2); border: 1px solid var(--border); color: var(--text2); }
.ht-chiplist.no span { color: var(--text3); text-decoration: line-through; opacity: 0.75; }
.ht-desc { font-size: 12px; color: var(--text2); line-height: 1.55; }
</style>
</head>
<body>
<div id="app">
  <div class="tp-topbar">
    <a class="tp-back" href="/" aria-label="Back to BTC ticker">&larr;</a>
    <span class="tp-brand">Travel</span>
  </div>

  <div class="flights-section" id="flights">
    <div class="flights-hdr">
      <span class="flights-title">Flights</span>
      <span class="flights-sub">one way &middot; economy + first</span>
      <button class="fl-keybtn" id="flKeyBtn" aria-label="SerpApi key">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round"><circle cx="7" cy="12" r="3.5"></circle><path d="M10.5 12H21M17 12v3.5M20.5 12v2.5"></path></svg>
      </button>
    </div>

    <div class="fl-card">
      <div class="fl-field">
        <div class="fl-label">From</div>
        <input class="fl-input" id="flFrom" placeholder="tap a shortcut or type a code" autocomplete="off"
               autocapitalize="characters" spellcheck="false" inputmode="text">
        <div class="fl-chips" id="flFromChips"></div>
      </div>

      <div class="fl-field">
        <div class="fl-label">To</div>
        <input class="fl-input" id="flTo" placeholder="tap a shortcut or type a code" autocomplete="off"
               autocapitalize="characters" spellcheck="false" inputmode="text">
        <div class="fl-chips" id="flToChips"></div>
      </div>

      <div class="fl-field">
        <div class="fl-label">Depart</div>
        <div class="fl-date-wrap">
          <div class="fl-date-display" id="flDateDisplay">&mdash;</div>
          <input type="date" id="flDate">
        </div>
      </div>

      <button class="fl-go" id="flGo">Search</button>
      <div class="fl-msg" id="flMsg"></div>
      <button class="fl-raw-btn" id="flRawBtn" type="button">View raw SerpApi response</button>

      <div class="fl-key" id="flKeyBox">
        <div class="fl-label">SerpApi key</div>
        <div class="fl-key-row">
          <input type="password" id="flKeyInput" placeholder="paste key" autocomplete="off"
                 autocapitalize="off" spellcheck="false">
          <button id="flKeySave">Save</button>
        </div>
        <div class="fl-key-note">Stored on this device only, never on the server. Sent as a
          header with each search so it stays out of request logs.</div>
      </div>

    </div>

    <div class="fl-pricegraph" id="flPriceGraph"></div>
    <div class="fl-results" id="flResults"></div>
  </div>

  <div class="hotels-section" id="hotels">
    <div class="flights-hdr">
      <span class="hotels-title">Hotels</span>
    </div>

    <div class="fl-card">
      <div class="fl-field">
        <div class="fl-label">Where</div>
        <input class="fl-input ht-where" id="htWhere" placeholder="city, area or hotel"
               autocomplete="off" autocapitalize="words" spellcheck="false">
        <div class="fl-chips" id="htWhereChips"></div>
      </div>

      <div class="fl-row2">
        <div class="fl-field">
          <div class="fl-label">Check in</div>
          <div class="fl-date-wrap">
            <div class="fl-date-display" id="htInDisplay">&mdash;</div>
            <input type="date" id="htIn">
          </div>
        </div>
        <div class="fl-field">
          <div class="fl-label">Check out</div>
          <div class="fl-date-wrap">
            <div class="fl-date-display" id="htOutDisplay">&mdash;</div>
            <input type="date" id="htOut">
          </div>
        </div>
      </div>

      <div class="fl-field ht-guests">
        <div class="fl-label">Brand</div>
        <div class="fl-chips" id="htBrandChips"></div>
      </div>

      <button class="fl-go ht-go" id="htGo">Search</button>
      <div class="fl-msg" id="htMsg"></div>
    </div>

    <div class="fl-results" id="htResults"></div>
  </div>

  <div class="ht-sheet" id="htSheet" role="dialog" aria-modal="true" aria-label="Hotel details">
    <div class="ht-scrim" id="htScrim"></div>
    <div class="ht-panel">
      <div class="ht-grip"></div>
      <button class="ht-close" id="htClose" aria-label="Close">&times;</button>
      <div class="ht-body" id="htBody"></div>
    </div>
  </div>

</div>
<script>
(function () {
  // ---------- flight search ----------

  // "codes" is what actually gets searched; "display" is what the field
  // shows once a chip fills it in — a city name reads better than a raw
  // comma list, especially once a chip covers three or four airports.
  var AIRPORTS = [
    { label: "LGA", codes: "LGA", display: "LAGUARDIA" },
    { label: "NYC", codes: "LGA,JFK,EWR", display: "NEW YORK CITY" },
    { label: "GSO", codes: "GSO", display: "GREENSBORO" },
    { label: "RDU", codes: "RDU", display: "RALEIGH-DURHAM" },
    { label: "OC", codes: "GSO,RDU", display: "OAK CIRCLE" },
    { label: "PHL", codes: "PHL", display: "PHILADELPHIA" },
    { label: "WAS", codes: "DCA,IAD,BWI", display: "WASHINGTON" },
    { label: "!!!", codes: "SAN,LAX,BNA,STL,MIA,FLL,PBI,MCO,ORD,DAL,ILM,CHS,CAE,LAS,SEA,PDX,OAK,SFO,DEN,BOS",
      display: "ANYWHERE" }
  ];
  var WD_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var WD_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"\u0027]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "\u0027": "&#39;" }[c];
    });
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function toYMD(d) { return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()); }

  // Before noon the useful default is today; after noon it is tomorrow,
  // because by then most of today has already gone.
  function defaultDepartDate() {
    var now = new Date();
    var d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    if (now.getHours() >= 12) d.setDate(d.getDate() + 1);
    return toYMD(d);
  }

  // Today / Tomorrow / a weekday name while that is still unambiguous, and a
  // real date once it is not.
  // Always the real calendar date, unlike dayLabel()'s "Today"/"Tomorrow" —
  // a PDF is a saved record, so it should say what date it's actually for
  // regardless of when it's opened again later.
  function absoluteDateLabel(ymd) {
    var p = String(ymd).split("-");
    if (p.length !== 3) return ymd;
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    return d.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  }

  function dayLabel(ymd) {
    var p = String(ymd).split("-");
    if (p.length !== 3) return ymd;
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var diff = Math.round((d - today) / 86400000);
    if (diff === 0) return "Today";
    if (diff === 1) return "Tomorrow";
    if (diff >= 2 && diff <= 5) return WD_FULL[d.getDay()];
    return WD_SHORT[d.getDay()] + " " + pad2(d.getMonth() + 1) + "/" + pad2(d.getDate());
  }

  var elFrom = document.getElementById("flFrom");
  var elTo = document.getElementById("flTo");
  var elDate = document.getElementById("flDate");
  var elDateDisplay = document.getElementById("flDateDisplay");
  var elGo = document.getElementById("flGo");
  var elMsg = document.getElementById("flMsg");
  var elResults = document.getElementById("flResults");
  var flightsEnabled = true;
  var hotelsEnabled = true;

  // One key serves both panels, so one probe settles both. Looked up by id
  // rather than through a variable because the hotel block is defined further
  // down and this runs during the first probe.
  function setSerpEnabled(enabled) {
    flightsEnabled = enabled;
    hotelsEnabled = enabled;
    var f = document.getElementById("flGo"), h = document.getElementById("htGo");
    if (f) f.disabled = !enabled;
    if (h) h.disabled = !enabled;
  }

  function normCodes(v) {
    // \\s, not \s: this whole script lives in a template literal, and an
    // unrecognised escape there collapses to the bare letter — /\s+/ would
    // reach the browser as /s+/ and start deleting the letter s.
    return String(v || "").toUpperCase().replace(/\\s+/g, "").replace(/,+/g, ",").replace(/^,|,$/g, "");
  }

  // A chip swaps the field's displayed text for a city name, but the actual
  // search still needs the real codes — stashed on the input itself rather
  // than parsed back out of that display text. Typing directly clears it,
  // so manual entry still works exactly as a raw code list, same as before.
  function codesFor(input) {
    return input.dataset.codes || normCodes(input.value);
  }
  function renderChips(host, input) {
    host.innerHTML = AIRPORTS.map(function (a) {
      var on = codesFor(input) === a.codes ? " on" : "";
      return '<button class="fl-chip' + on + '" data-codes="' + a.codes + '" data-display="' +
        esc(a.display) + '">' + a.label + "</button>";
    }).join("");
  }
  function refreshChips() {
    renderChips(document.getElementById("flFromChips"), elFrom);
    renderChips(document.getElementById("flToChips"), elTo);
  }
  function wireChips(hostId, input) {
    document.getElementById(hostId).addEventListener("click", function (e) {
      var btn = e.target.closest(".fl-chip");
      if (!btn) return;
      input.value = btn.getAttribute("data-display");
      input.dataset.codes = btn.getAttribute("data-codes");
      refreshChips();
      saveFlightPrefs();
    });
  }
  wireChips("flFromChips", elFrom);
  wireChips("flToChips", elTo);
  elFrom.addEventListener("input", function () { delete elFrom.dataset.codes; refreshChips(); });
  elTo.addEventListener("input", function () { delete elTo.dataset.codes; refreshChips(); });

  function syncDate() { elDateDisplay.textContent = dayLabel(elDate.value); }
  elDate.addEventListener("change", function () { syncDate(); saveFlightPrefs(); });

  function saveFlightPrefs() {
    try {
      localStorage.setItem("flightPrefs", JSON.stringify({
        from: elFrom.value, fromCodes: codesFor(elFrom),
        to: elTo.value, toCodes: codesFor(elTo),
      }));
    } catch (e) {}
  }
  function loadFlightPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem("flightPrefs") || "{}");
      if (p.from) elFrom.value = p.from;
      if (p.fromCodes) elFrom.dataset.codes = p.fromCodes;
      if (p.to) elTo.value = p.to;
      if (p.toCodes) elTo.dataset.codes = p.toCodes;
    } catch (e) {}
  }

  elDate.value = defaultDepartDate();
  elDate.min = toYMD(new Date());
  loadFlightPrefs();
  syncDate();
  refreshChips();

  var CHECK_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M9 16.2l-3.5-3.5L4 14.2l5 5 11-11-1.5-1.5z"/></svg>';
  // keyed by the itinerary's stable r.key (assigned once, not by sort order,
  // so a selection survives switching between the price and arrival sorts)
  var selected = {};
  var compareMode = false;

  function flagHTML(r) {
    var out = [];
    // just "Lowest" — the row is already badged Economy or First beside the
    // price, so naming the cabin again in the flag says it twice
    if (r.cheapest) out.push('<span class="fl-flag cheap">Lowest</span>');
    if (r.widebody) out.push('<span class="fl-flag wide">Widebody</span>');
    if (r.longLayover) out.push('<span class="fl-flag longlay">Long layover</span>');
    var g = r.goodToKnow || {};
    if (g.liveTv) out.push('<span class="fl-flag gtk">Live TV</span>');
    if (g.wifi === "free") out.push('<span class="fl-flag gtk">Free Wi-Fi</span>');
    else if (g.wifi === "paid") out.push('<span class="fl-flag gtk">Wi-Fi (fee)</span>');
    if (g.power) out.push('<span class="fl-flag gtk">Power/USB</span>');
    if (g.carryOn === "included") out.push('<span class="fl-flag gtk">Carry-on included</span>');
    else if (g.carryOn === "fee") out.push('<span class="fl-flag gtk">Carry-on fee</span>');
    if (g.legroom) out.push('<span class="fl-flag gtk">Legroom ' + esc(g.legroom) + '</span>');
    if (g.oftenDelayed) out.push('<span class="fl-flag gtk delay">Often delayed</span>');
    return out.length ? '<div class="fl-flags">' + out.join("") + "</div>" : "";
  }

  function itineraryHTML(r) {
    var viaTxt = r.nonstop
      ? '<div class="via direct">Nonstop</div>'
      : '<div class="via">via ' + esc(r.layovers.map(function (l) { return l.id || l.name; }).join(", ")) + "</div>";

    var meta = [];
    if (!r.nonstop && r.layovers.length) {
      meta.push(r.layovers.map(function (l) {
        return esc(l.durationLabel || "?") + " in " + esc(l.id || l.name) + (l.overnight ? " (overnight)" : "");
      }).join(" &middot; "));
    }
    if (r.aircraft.length) {
      meta.push(r.aircraft.map(function (a) { return "<b>" + esc(a) + "</b>"; }).join(" &middot; "));
    }

    return '<div class="fl-item' + (r.cabin === "first" ? " first-cabin" : "") +
      (selected[r.key] ? " picked" : "") + '" id="' + r.domId + '">' +
      '<div class="fl-top">' +
        '<button class="fl-pick" data-key="' + esc(r.key) + '" aria-label="Select this flight to compare" ' +
          'aria-pressed="' + (selected[r.key] ? "true" : "false") + '">' + CHECK_SVG + "</button>" +
        (r.logo ? '<img class="fl-logo" src="' + esc(r.logo) + '" alt="" loading="lazy">' : '<div class="fl-logo"></div>') +
        '<div class="fl-carrier">' +
          '<div class="nm">' + esc(r.airlines.join(" / ")) + "</div>" +
          '<div class="fn">' + esc(r.flightNumbers.join(" \u00b7 ")) + "</div>" +
        "</div>" +
        '<div class="fl-price">' +
          '<div class="amt">' + (r.price != null ? "$" + r.price.toLocaleString("en-US") : "\u2013") + "</div>" +
          '<div class="cab">' + (r.cabin === "first" ? "First" : "Economy") + "</div>" +
        "</div>" +
      "</div>" +
      '<div class="fl-times">' +
        '<div class="fl-end"><div class="t">' + esc(r.depTime) + '</div><div class="a">' + esc(r.depAirport) + "</div></div>" +
        '<div class="fl-path">' + viaTxt + '<div class="bar"></div><div class="dur">' + esc(r.totalDurationLabel || "") + "</div></div>" +
        '<div class="fl-end"><div class="t">' + esc(r.arrTime) + (r.dayOffset ? "<sup>+1</sup>" : "") +
          '</div><div class="a">' + esc(r.arrAirport) + "</div></div>" +
      "</div>" +
      (meta.length ? '<div class="fl-meta">' + meta.join(" &middot; ") + "</div>" : "") +
      flagHTML(r) +
      "</div>";
  }

  // ---- the key, held per device ----
  // Kept in localStorage rather than on the server: this box runs under
  // launchd, which never sees a shell export, and a key sitting in one
  // browser is not on a public-facing machine at all.
  function flightKey() {
    try { return localStorage.getItem("serpapiKey") || ""; } catch (e) { return ""; }
  }
  function flightHeaders() {
    var k = flightKey();
    return k ? { "X-Serpapi-Key": k } : {};
  }
  // The key lives behind the key button in the section header rather than as
  // a standing line of link text — it is a once-a-year action and does not
  // deserve to be the loudest thing in the panel.
  function showKeyBox(needed) {
    var btn = document.getElementById("flKeyBtn");
    if (needed) document.getElementById("flKeyBox").classList.add("on");
    else document.getElementById("flKeyBox").classList.remove("on");
    btn.classList.toggle("needed", needed);
    btn.classList.toggle("set", !needed && !!flightKey());
  }
  document.getElementById("flKeyBtn").addEventListener("click", function () {
    var box = document.getElementById("flKeyBox");
    if (box.classList.toggle("on")) document.getElementById("flKeyInput").focus();
  });
  document.getElementById("flKeySave").addEventListener("click", function () {
    var v = document.getElementById("flKeyInput").value.trim();
    if (!v) return;
    try { localStorage.setItem("serpapiKey", v); } catch (e) {}
    document.getElementById("flKeyInput").value = "";
    setSerpEnabled(true);
    showKeyBox(false);
    setFlightMsg("Key saved on this device");
    setHotelMsg("");
    probeFlights();
  });

  // Two headline fares above the results, one per cabin, each a shortcut to
  // the itinerary it names. Below them the cabins are listed separately —
  // mixing them in one price-sorted column buried every first-class option
  // under the entire economy list.
  function tileHTML(label, r, cabinCls) {
    if (!r) {
      return '<button class="fl-tile ' + cabinCls + '" disabled>' +
        '<div class="lbl">' + label + '</div><div class="amt">\u2013</div>' +
        '<div class="sub">none found</div></button>';
    }
    var sub = [r.airlines.join(" / "), r.nonstop ? "nonstop" : r.stops + " stop" + (r.stops > 1 ? "s" : ""), r.depTime]
      .filter(Boolean).join(" \u00b7 ");
    return '<button class="fl-tile ' + cabinCls + '" data-target="' + r.domId + '">' +
      '<div class="lbl">' + label + '</div>' +
      '<div class="amt">$' + r.price.toLocaleString("en-US") + '</div>' +
      '<div class="sub">' + esc(sub) + '</div></button>';
  }

  var sortBy = "price"; // "price" or "arrival"
  var results = [];

  function renderResults(list) {
    var isNew = list !== results;
    if (isNew) {
      results = list.slice();
      // assigned once, from the incoming order, before anything gets
      // sorted — this is what lets a pick survive a re-sort
      for (var k = 0; k < results.length; k++) results[k].key = "fl-" + k;
      sortBy = "price"; // reset to price when new results come in
      selected = {};
      compareMode = false;
    }
    results.sort(compareResults);
    for (var i = 0; i < results.length; i++) results[i].domId = "fl-it-" + i;

    var selectedKeys = Object.keys(selected);
    // nothing left picked is not a valid state to stay compared against
    if (compareMode && !selectedKeys.length) compareMode = false;
    var shown = compareMode ? results.filter(function (r) { return selected[r.key]; }) : results;

    var econ = shown.filter(function (r) { return r.cabin !== "first"; });
    var first = shown.filter(function (r) { return r.cabin === "first"; });
    var cheapE = econ.filter(function (r) { return r.cheapest; })[0] || econ[0];
    var cheapF = first.filter(function (r) { return r.cheapest; })[0] || first[0];

    var html = "";
    if (selectedKeys.length) {
      html += '<div class="fl-selectbar">' +
        '<span class="cnt">' + selectedKeys.length + " selected</span>" +
        '<button class="fl-sb-btn" data-act="compare">' + (compareMode ? "Show all" : "Compare") + "</button>" +
        '<button class="fl-sb-btn" data-act="export">Export PDF</button>' +
        '<button class="fl-sb-btn ghost" data-act="clear">Clear</button>' +
        "</div>";
    }
    html += '<div class="fl-sorts">' +
      '<button data-sort="price" class="fl-sort' + (sortBy === "price" ? " active" : "") + '">Price</button>' +
      '<button data-sort="arrival" class="fl-sort' + (sortBy === "arrival" ? " active" : "") + '">Earliest arrival</button>' +
      '</div>' +
      '<div class="fl-tiles">' +
      tileHTML("Lowest coach", cheapE, "") +
      tileHTML("Lowest first", cheapF, "first-cabin") +
      "</div>";
    if (econ.length) html += '<div class="fl-group">Economy</div>' + econ.map(itineraryHTML).join("");
    if (first.length) html += '<div class="fl-group first-cabin">First</div>' + first.map(itineraryHTML).join("");
    elResults.innerHTML = html;
  }

  // arrTime is a 24-hour label like "14:30" — already real minutes-since-
  // midnight once split, no AM/PM to fold in.
  function minutesOfDay(label) {
    if (!label) return Infinity;
    var hm = label.split(":");
    return parseInt(hm[0], 10) * 60 + parseInt(hm[1], 10);
  }

  function compareResults(a, b) {
    if (sortBy === "price") {
      return a.price - b.price;
    } else if (sortBy === "arrival") {
      var aTime = minutesOfDay(a.arrTime) + (a.dayOffset ? 1440 : 0);
      var bTime = minutesOfDay(b.arrTime) + (b.dayOffset ? 1440 : 0);
      return aTime - bTime;
    }
    return 0;
  }

  elResults.addEventListener("click", function (e) {
    var sortBtn = e.target.closest("[data-sort]");
    if (sortBtn) {
      sortBy = sortBtn.getAttribute("data-sort");
      renderResults(results);
      return;
    }
    var pick = e.target.closest(".fl-pick");
    if (pick) {
      var key = pick.getAttribute("data-key");
      if (selected[key]) delete selected[key]; else selected[key] = true;
      renderResults(results);
      return;
    }
    var sbBtn = e.target.closest(".fl-sb-btn");
    if (sbBtn) {
      var act = sbBtn.getAttribute("data-act");
      if (act === "compare") compareMode = !compareMode;
      else if (act === "clear") { selected = {}; compareMode = false; }
      else if (act === "export") exportSelectedFlights();
      renderResults(results);
      return;
    }
    var tile = e.target.closest(".fl-tile[data-target]");
    if (!tile) return;
    var row = document.getElementById(tile.getAttribute("data-target"));
    if (!row) return;
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.remove("flash");
    void row.offsetWidth; // restart the animation on a repeat tap
    row.classList.add("flash");
  });

  // Draws to a hidden canvas rather than fetching to a data URL directly —
  // jsPDF's addImage wants either a data URL or an already-decoded image,
  // and a plain fetch of a cross-origin logo can't be handed to it as-is.
  // Resolves to null (not a rejection) on any failure — a CORS-blocked host,
  // a 404, whatever — so one bad logo never sinks the whole export; that
  // itinerary's row just prints without one, same as it always did.
  function loadLogoData(url) {
    return new Promise(function (resolve) {
      if (!url) { resolve(null); return; }
      var img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = function () {
        try {
          var c = document.createElement("canvas");
          c.width = img.naturalWidth || 1;
          c.height = img.naturalHeight || 1;
          c.getContext("2d").drawImage(img, 0, 0);
          resolve({ dataUrl: c.toDataURL("image/png"), w: img.naturalWidth, h: img.naturalHeight });
        } catch (e) { resolve(null); } // canvas tainted by a CORS-blocked host
      };
      img.onerror = function () { resolve(null); };
      img.src = url;
    });
  }

  // Client-side, off the same data already on screen — no round trip for
  // the flight data itself, though the logos still need one fetch each.
  async function exportSelectedFlights() {
    var picked = results.filter(function (r) { return selected[r.key]; });
    if (!picked.length || !window.jspdf) return;
    picked.sort(compareResults);

    var uniqueLogoUrls = [];
    picked.forEach(function (r) { if (r.logo && uniqueLogoUrls.indexOf(r.logo) === -1) uniqueLogoUrls.push(r.logo); });
    var loadedLogos = await Promise.all(uniqueLogoUrls.map(loadLogoData));
    var logoByUrl = {};
    uniqueLogoUrls.forEach(function (u, i) { logoByUrl[u] = loadedLogos[i]; });

    var from = codesFor(elFrom) || "?", to = codesFor(elTo) || "?";
    // The field's visible text is already the city name once a shortcut chip
    // has filled it in ("NEW YORK CITY") — codesFor() unwraps that back to
    // raw airport codes for the actual search/filename, so the title uses
    // the field value instead and only falls back to codes if typed by hand.
    var fromCity = (elFrom.value || from).toUpperCase();
    var toCity = (elTo.value || to).toUpperCase();

    var doc = new window.jspdf.jsPDF({ unit: "pt", format: "letter" });
    var PAGE_W = doc.internal.pageSize.getWidth();
    var MARGIN = 40;
    var NAVY = [16, 24, 48];
    var ACCENT = [90, 200, 250]; // the flights section's own accent blue
    var ROW_TINT = [246, 247, 249];

    doc.setProperties({
      title: fromCity + " to " + toCity + " — Flight Options",
      subject: "Flight search results",
      author: "hiner.nyc",
    });

    // A real ">" glyph reads fine on screen, but a solid vector triangle
    // looks like a deliberate arrow rather than typed-out punctuation, and
    // sidesteps the standard PDF fonts' character-set limits entirely since
    // nothing about it is text. Scales with the surrounding font size; returns
    // the width it took up so the caller knows where to resume the line.
    function drawArrowGlyph(x, baselineY, fontSize, color) {
      var w = fontSize * 0.5, h = fontSize * 0.6;
      var cy = baselineY - fontSize * 0.32;
      doc.setFillColor(color[0], color[1], color[2]);
      doc.triangle(x, cy - h / 2, x, cy + h / 2, x + w, cy, "F");
      return w;
    }

    // Redrawn on every page so a run that spans pages still reads as one
    // document rather than a title page followed by bare continuation sheets.
    function drawHeader() {
      doc.setFillColor(NAVY[0], NAVY[1], NAVY[2]);
      doc.rect(0, 0, PAGE_W, 72, "F");
      doc.setFillColor(ACCENT[0], ACCENT[1], ACCENT[2]);
      doc.rect(0, 72, PAGE_W, 3, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.setTextColor(ACCENT[0], ACCENT[1], ACCENT[2]);
      doc.text("AVAILABLE FLIGHTS", MARGIN, 26);
      doc.setFont("helvetica", "bold"); doc.setFontSize(20); doc.setTextColor(255, 255, 255);
      var fromW = doc.getTextWidth(fromCity);
      doc.text(fromCity, MARGIN, 50);
      var arrowX = MARGIN + fromW + 12;
      var arrowW = drawArrowGlyph(arrowX, 50, 20, [255, 255, 255]);
      doc.text(toCity, arrowX + arrowW + 12, 50);
      doc.setFont("helvetica", "normal"); doc.setFontSize(9.5); doc.setTextColor(200, 208, 225);
      doc.text(absoluteDateLabel(elDate.value), MARGIN, 63);
    }

    // Same notes shown as flags on screen (legroom, Wi-Fi, in-seat power,
    // Live TV, carry-on, delay risk) — emissions deliberately left out, same
    // as on screen. Drawn as actual badge chips in a second column rather
    // than crammed into one line of text on the left, which used to leave
    // most of the row's width sitting empty next to a short flight-detail
    // column.
    function goodToKnowChips(r) {
      var g = r.goodToKnow || {};
      var out = [];
      if (g.legroom) out.push("Legroom " + g.legroom);
      if (g.wifi === "free") out.push("Free Wi-Fi");
      else if (g.wifi === "paid") out.push("Wi-Fi (fee)");
      if (g.power) out.push("Power/USB");
      if (g.liveTv) out.push("Live TV");
      if (g.carryOn === "included") out.push("Carry-on included");
      else if (g.carryOn === "fee") out.push("Carry-on fee");
      if (g.oftenDelayed) out.push("Often delayed");
      return out;
    }
    function chipColor(label) {
      return label === "Often delayed" ? { bg: [252, 226, 226], fg: [180, 40, 40] } : { bg: [232, 236, 242], fg: [90, 105, 125] };
    }
    // Measures each label at the chip font before any drawing happens, so
    // the wrapped row count is known up front — needed to size the block
    // (and decide on a page break) before a single chip is actually placed.
    function layoutChips(labels, maxWidth) {
      doc.setFont("helvetica", "bold"); doc.setFontSize(7.5);
      var gap = 5, rows = [], cur = [], curW = 0;
      labels.forEach(function (label) {
        var w = doc.getTextWidth(label) + 12;
        if (cur.length && curW + gap + w > maxWidth) { rows.push(cur); cur = []; curW = 0; }
        cur.push({ label: label, w: w });
        curW += (cur.length > 1 ? gap : 0) + w;
      });
      if (cur.length) rows.push(cur);
      return rows;
    }
    function drawChipRows(rows, x, y) {
      var gap = 5, rowH = 15;
      rows.forEach(function (row) {
        var cx = x;
        row.forEach(function (item) {
          var c = chipColor(item.label);
          doc.setFillColor(c.bg[0], c.bg[1], c.bg[2]);
          doc.roundedRect(cx, y - 9, item.w, 13, 3, 3, "F");
          doc.setFont("helvetica", "bold"); doc.setFontSize(7.5); doc.setTextColor(c.fg[0], c.fg[1], c.fg[2]);
          doc.text(item.label, cx + 6, y - 0.5);
          cx += item.w + gap;
        });
        y += rowH;
      });
    }

    drawHeader();
    var y = 96;
    // The airline logo gets its own fixed-size box in the left margin of
    // every row — big enough to actually read as a logo, not the small
    // inline icon this used to be — so LOGO_GUTTER is reserved before the
    // flight-details text starts, on every row whether or not that row's
    // logo loaded, so the text column still lines up row to row.
    var LOGO_BOX = 32, LOGO_MAX_W = 44, LOGO_GUTTER = LOGO_MAX_W + 14;
    var TEXT_X = MARGIN + LOGO_GUTTER;
    var COL_SPLIT = TEXT_X + 205; // left: flight details; right: good-to-know chips

    picked.forEach(function (r, idx) {
      var chips = goodToKnowChips(r);
      var chipRows = layoutChips(chips, PAGE_W - MARGIN - COL_SPLIT);
      var leftLines = 1 + // airline/duration/stops, always present
        (r.flightNumbers.length ? 1 : 0) +
        (!r.nonstop && r.layovers.length ? 1 : 0) +
        (r.aircraft.length ? 1 : 0);
      var contentH = Math.max(leftLines * 14, chipRows.length * 15, LOGO_BOX);
      var blockHeight = 16 + contentH + 16;
      if (y + blockHeight > 740) { doc.addPage(); drawHeader(); y = 96; }

      var blockTop = y - 14;
      if (idx % 2 === 0) {
        doc.setFillColor(ROW_TINT[0], ROW_TINT[1], ROW_TINT[2]);
        doc.rect(MARGIN - 10, blockTop, PAGE_W - 2 * (MARGIN - 10), blockHeight, "F");
      }

      // Airline logo, vertically centered against the row's full height —
      // drawn before the text so a missing/failed logo just leaves that
      // row's gutter blank rather than shifting anything.
      var logo = r.logo && logoByUrl[r.logo];
      if (logo) {
        // Scaled to fit inside the LOGO_MAX_W x LOGO_BOX box on whichever
        // axis is tighter, so a wide wordmark-style logo and a tall/square
        // one both keep their real proportions instead of one axis getting
        // stretched to fill the box.
        var naturalW = logo.w || LOGO_BOX, naturalH = logo.h || LOGO_BOX;
        var logoScale = Math.min(LOGO_MAX_W / naturalW, LOGO_BOX / naturalH);
        var logoW = naturalW * logoScale, logoH = naturalH * logoScale;
        var logoX = MARGIN + (LOGO_MAX_W - logoW) / 2;
        var logoY = blockTop + (blockHeight - logoH) / 2;
        try { doc.addImage(logo.dataUrl, "PNG", logoX, logoY, logoW, logoH); } catch (e) {}
      }

      // Headline is the route itself — departure airport/time, arrival
      // airport/time — not the airline, which is demoted to the line below.
      doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.setTextColor(20, 20, 20);
      var headLead = (idx + 1) + ".  " + r.depAirport + " " + r.depTime;
      doc.text(headLead, TEXT_X, y);
      var headArrowX = TEXT_X + doc.getTextWidth(headLead) + 8;
      var headArrowW = drawArrowGlyph(headArrowX, y, 12, [20, 20, 20]);
      doc.text(r.arrAirport + " " + r.arrTime + (r.dayOffset ? " (+1 day)" : ""), headArrowX + headArrowW + 8, y);

      // cabin badge, right-aligned
      var cabinLabel = r.cabin === "first" ? "FIRST" : "ECONOMY";
      var badgeColor = r.cabin === "first" ? [192, 132, 252] : [90, 200, 250];
      doc.setFont("helvetica", "bold"); doc.setFontSize(7.5);
      var badgeW = doc.getTextWidth(cabinLabel) + 12;
      doc.setFillColor(badgeColor[0], badgeColor[1], badgeColor[2]);
      doc.roundedRect(PAGE_W - MARGIN - badgeW, y - 10, badgeW, 14, 3, 3, "F");
      doc.setTextColor(255, 255, 255);
      doc.text(cabinLabel, PAGE_W - MARGIN - badgeW + 6, y - 0.5);

      // price, right-aligned, left of the badge
      var priceText = "$" + (r.price != null ? r.price.toLocaleString("en-US") : "–");
      doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.setTextColor(20, 20, 20);
      doc.text(priceText, PAGE_W - MARGIN - badgeW - 10 - doc.getTextWidth(priceText), y);

      var colTop = y + 16;
      drawChipRows(chipRows, COL_SPLIT, colTop);

      y = colTop;
      doc.setFont("helvetica", "normal"); doc.setFontSize(10); doc.setTextColor(70, 70, 70);
      doc.text(r.airlines.join(" / ") + "   ·   " + (r.totalDurationLabel || "") + "   ·   " +
        (r.nonstop ? "Nonstop" : r.stops + " stop" + (r.stops > 1 ? "s" : "")), TEXT_X, y);
      y += 14;

      if (r.flightNumbers.length) { doc.text("Flight " + r.flightNumbers.join(", "), TEXT_X, y); y += 14; }
      if (!r.nonstop && r.layovers.length) {
        doc.text("Layover: " + r.layovers.map(function (l) {
          return (l.durationLabel || "?") + " in " + (l.id || l.name) + (l.overnight ? " (overnight)" : "");
        }).join("; "), TEXT_X, y);
        y += 14;
      }
      if (r.aircraft.length) { doc.text("Aircraft: " + r.aircraft.join(", "), TEXT_X, y); y += 14; }

      y = colTop + contentH + 16;
    });

    // Footer (with page numbers, which need the final page count) is stamped
    // in one pass over every page after all content is laid out.
    var pageCount = doc.internal.getNumberOfPages();
    for (var p = 1; p <= pageCount; p++) {
      doc.setPage(p);
      doc.setDrawColor(220, 220, 220);
      doc.line(MARGIN, 760, PAGE_W - MARGIN, 760);
      doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.setTextColor(140, 140, 140);
      doc.text("hiner.nyc", MARGIN, 774);
      var pageLabel = "Page " + p + " of " + pageCount;
      doc.text(pageLabel, PAGE_W - MARGIN - doc.getTextWidth(pageLabel), 774);
    }

    doc.save("flights-" + from + "-" + to + "-" + elDate.value + ".pdf");
  }

  function setFlightMsg(text, isErr) {
    elMsg.textContent = text || "";
    elMsg.className = "fl-msg" + (isErr ? " err" : "");
  }

  // ---- price-by-date graph ----
  // Fires automatically after every search (\u00b13 days, the "always shown, no
  // tap needed" range) with an "expand" button that widens it to \u00b17 \u2014 each
  // date is its own SerpApi search under the hood (see flightPriceGraph()
  // server-side), so this is real extra API cost on every search, spent by
  // request rather than hidden behind a click.
  var elPriceGraph = document.getElementById("flPriceGraph");
  var priceGraph = { points: [], days: 3, from: null, to: null, date: null, loading: false };

  function loadPriceGraph(from, to, date, days) {
    priceGraph.from = from; priceGraph.to = to; priceGraph.date = date; priceGraph.days = days;
    priceGraph.loading = true;
    renderPriceGraph();
    fetch("/api/flight-price-graph?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) +
          "&date=" + encodeURIComponent(date) + "&days=" + days, { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        priceGraph.loading = false;
        priceGraph.points = (d.enabled !== false && d.points) ? d.points : [];
        renderPriceGraph();
      })
      .catch(function () { priceGraph.loading = false; priceGraph.points = []; renderPriceGraph(); });
  }

  function renderPriceGraph() {
    if (priceGraph.loading && !priceGraph.points.length) {
      elPriceGraph.innerHTML = '<div class="fl-pg-wrap"><div class="fl-pg-msg">Loading price graph\u2026</div></div>';
      return;
    }
    if (!priceGraph.points.length) { elPriceGraph.innerHTML = ""; return; }
    var canExpand = priceGraph.days < 7;
    elPriceGraph.innerHTML =
      '<div class="fl-pg-hdr"><span class="fl-pg-title">Price by date</span>' +
      '<button class="fl-pg-expand" id="flPgExpand"' + (canExpand ? "" : " disabled") + '>' +
      (canExpand ? "Show \u00b17 days" : "\u00b17 days shown") + "</button></div>" +
      '<div class="fl-pg-wrap"><canvas id="flPgCanvas"></canvas></div>';
    if (canExpand) {
      document.getElementById("flPgExpand").addEventListener("click", function () {
        loadPriceGraph(priceGraph.from, priceGraph.to, priceGraph.date, 7);
      });
    }
    drawPriceGraph();
  }

  var NEON_YELLOW = "#eaff00";

  function drawPriceGraph() {
    var canvas = document.getElementById("flPgCanvas");
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var rect = canvas.getBoundingClientRect();
    var w = rect.width, h = rect.height;
    if (!w || !h) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var points = priceGraph.points;
    var prices = points.map(function (p) { return p.price; }).filter(function (p) { return p != null; });
    if (!prices.length) return;
    var maxP = Math.max.apply(null, prices), minP = Math.min.apply(null, prices);
    var plotTop = 14, plotBottom = h - 16; // room for price labels above, date labels below
    var n = points.length;
    var stepX = n > 1 ? w / (n - 1) : 0;
    var priceY = function (price) {
      var frac = maxP > minP ? (price - minP) / (maxP - minP) : 0.5;
      return plotBottom - frac * (plotBottom - plotTop);
    };

    // The line breaks across any gap (a date Google Flights wouldn't quote \u2014
    // in the past, out of range, no service that day) rather than
    // interpolating through a price that was never actually returned.
    ctx.strokeStyle = NEON_YELLOW;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.shadowColor = NEON_YELLOW;
    ctx.shadowBlur = 6;
    var drawing = false;
    points.forEach(function (p, i) {
      var x = i * stepX;
      if (p.price == null) { drawing = false; return; }
      var y = priceY(p.price);
      if (!drawing) { ctx.beginPath(); ctx.moveTo(x, y); drawing = true; }
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.shadowBlur = 0;

    points.forEach(function (p, i) {
      var x = i * stepX;
      var isCenter = p.date === priceGraph.date;

      if (p.price == null) {
        ctx.strokeStyle = "rgba(255,255,255,0.15)";
        ctx.setLineDash([2, 2]);
        ctx.strokeRect(x - 1, plotBottom - 3, 2, 3);
        ctx.setLineDash([]);
      } else {
        var y = priceY(p.price);
        ctx.fillStyle = NEON_YELLOW;
        ctx.beginPath();
        ctx.arc(x, y, isCenter ? 4 : 2.5, 0, Math.PI * 2);
        ctx.fill();
        if (isCenter) {
          ctx.strokeStyle = "rgba(0,0,0,0.5)";
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        ctx.fillStyle = isCenter ? NEON_YELLOW : "rgba(234,255,0,0.55)";
        ctx.font = (isCenter ? "700 " : "600 ") + "9px -apple-system, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("$" + p.price, x, Math.max(y - 8, 9));
      }

      var d = new Date(p.date + "T00:00:00");
      ctx.fillStyle = isCenter ? NEON_YELLOW : "rgba(255,255,255,0.4)";
      ctx.font = (isCenter ? "700 " : "500 ") + "8.5px -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText((d.getMonth() + 1) + "/" + d.getDate(), x, h - 3);
    });
  }
  window.addEventListener("resize", function () {
    if (document.getElementById("flPgCanvas")) drawPriceGraph();
  });

  function searchFlights() {
    if (!flightsEnabled) return;
    var from = codesFor(elFrom), to = codesFor(elTo);
    if (!from || !to) { setFlightMsg("Pick a departure and an arrival", true); return; }
    elGo.disabled = true;
    setFlightMsg("Searching economy and first\u2026");
    elResults.innerHTML = "";
    priceGraph.points = [];
    elPriceGraph.innerHTML = "";
    fetch("/api/flights?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) +
          "&date=" + encodeURIComponent(elDate.value), { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.enabled === false) { flightsEnabled = false; showKeyBox(true); setFlightMsg("Add a SerpApi key to search", true); return; }
        if (d.error && (!d.itineraries || !d.itineraries.length)) { setFlightMsg(d.error, true); return; }
        var list = d.itineraries || [];
        if (!list.length) { setFlightMsg("No flights found for that route and date", true); return; }
        renderResults(list);
        loadPriceGraph(from, to, elDate.value, 3);
        setFlightMsg(list.length + " itineraries \u00b7 " + from + " \u2192 " + to + " \u00b7 " + dayLabel(d.date) +
          (d.partialError ? " \u00b7 one cabin unavailable" : ""));
      })
      .catch(function (e) { setFlightMsg("Search failed: " + e.message, true); })
      .then(function () { elGo.disabled = false; });
  }
  elGo.addEventListener("click", searchFlights);

  // Opens SerpApi's untouched response in a new tab — the same search
  // that's already cached server-side (searchFlights shares FLIGHT_CACHE_MS
  // with the normal path), so this costs nothing extra as long as it's
  // clicked soon after a real search, and only costs a real one otherwise.
  document.getElementById("flRawBtn").addEventListener("click", function () {
    var from = codesFor(elFrom), to = codesFor(elTo);
    if (!from || !to) { setFlightMsg("Pick a departure and an arrival first", true); return; }
    fetch("/api/flights?from=" + encodeURIComponent(from) + "&to=" + encodeURIComponent(to) +
          "&date=" + encodeURIComponent(elDate.value) + "&debug=1", { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var blob = new Blob([JSON.stringify(d.raw || d, null, 2)], { type: "application/json" });
        window.open(URL.createObjectURL(blob), "_blank");
      })
      .catch(function (e) { setFlightMsg("Raw fetch failed: " + e.message, true); });
  });

  // is a key available from either side? cheap probe, no search burned
  function probeFlights() {
    fetch("/api/flights", { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var needsKey = !!(d && d.enabled === false);
        setSerpEnabled(!needsKey);
        showKeyBox(needsKey);
        if (needsKey) {
          setFlightMsg("Add a SerpApi key to search", true);
          setHotelMsg("Add a SerpApi key above to search", true);
        } else {
          if (!elResults.children.length) setFlightMsg("");
          if (!elHtResults.children.length) setHotelMsg("");
        }
      })
      .catch(function () {});
  }

  // ---------- hotels ----------
  // Shares the flights key, the date wording and the card styling; only the
  // accent colour and the result shape differ.

  var HOTEL_SPOTS = [
    { label: "New York", q: "New York, NY" },
    { label: "Philadelphia", q: "Philadelphia, PA" },
    { label: "Las Vegas", q: "Las Vegas, NV" },
    { label: "Miami", q: "Miami, FL" }
  ];
  var HOTEL_BRAND_CHIPS = [
    { v: 0, label: "Any" },
    { v: 1, label: "Top brands" }
  ];

  var elHtWhere = document.getElementById("htWhere");
  var elHtIn = document.getElementById("htIn");
  var elHtOut = document.getElementById("htOut");
  var elHtInDisp = document.getElementById("htInDisplay");
  var elHtOutDisp = document.getElementById("htOutDisplay");
  var elHtGo = document.getElementById("htGo");
  var elHtMsg = document.getElementById("htMsg");
  var elHtResults = document.getElementById("htResults");
  // Every search assumes a solo traveler — no party-size picker.
  var HOTEL_ADULTS = 1;
  var htBrandsOnly = 0;

  function setHotelMsg(text, isErr) {
    elHtMsg.textContent = text || "";
    elHtMsg.className = "fl-msg" + (isErr ? " err" : "");
  }

  function addDays(ymd, n) {
    var p = String(ymd).split("-");
    var d = new Date(+p[0], +p[1] - 1, +p[2]);
    d.setDate(d.getDate() + n);
    return toYMD(d);
  }
  function nightsBetween(a, b) {
    var pa = String(a).split("-"), pb = String(b).split("-");
    if (pa.length !== 3 || pb.length !== 3) return 0;
    var da = new Date(+pa[0], +pa[1] - 1, +pa[2]), db = new Date(+pb[0], +pb[1] - 1, +pb[2]);
    return Math.round((db - da) / 86400000);
  }

  function refreshHotelChips() {
    document.getElementById("htWhereChips").innerHTML = HOTEL_SPOTS.map(function (s) {
      var on = elHtWhere.value.trim().toLowerCase() === s.q.toLowerCase() ? " on" : "";
      return '<button class="fl-chip' + on + '" data-q="' + esc(s.q) + '">' + esc(s.label) + "</button>";
    }).join("");
    document.getElementById("htBrandChips").innerHTML = HOTEL_BRAND_CHIPS.map(function (c) {
      return '<button class="fl-chip' + (c.v === htBrandsOnly ? " on" : "") + '" data-brands="' + c.v + '">' +
        c.label + "</button>";
    }).join("");
  }
  document.getElementById("htWhereChips").addEventListener("click", function (e) {
    var btn = e.target.closest(".fl-chip");
    if (!btn) return;
    elHtWhere.value = btn.getAttribute("data-q");
    refreshHotelChips();
    saveHotelPrefs();
  });
  document.getElementById("htBrandChips").addEventListener("click", function (e) {
    var btn = e.target.closest(".fl-chip");
    if (!btn) return;
    htBrandsOnly = parseInt(btn.getAttribute("data-brands"), 10) || 0;
    refreshHotelChips();
    saveHotelPrefs();
  });
  elHtWhere.addEventListener("input", function () { refreshHotelChips(); });

  // Check-out has to stay after check-in, so moving check-in drags it along
  // rather than leaving an impossible stay on screen.
  function syncHotelDates(fromCheckIn) {
    if (fromCheckIn && nightsBetween(elHtIn.value, elHtOut.value) < 1) {
      elHtOut.value = addDays(elHtIn.value, 1);
    }
    elHtOut.min = addDays(elHtIn.value, 1);
    elHtInDisp.textContent = dayLabel(elHtIn.value);
    elHtOutDisp.textContent = dayLabel(elHtOut.value);
  }
  elHtIn.addEventListener("change", function () { syncHotelDates(true); saveHotelPrefs(); });
  elHtOut.addEventListener("change", function () { syncHotelDates(false); saveHotelPrefs(); });

  function saveHotelPrefs() {
    try {
      localStorage.setItem("hotelPrefs",
        JSON.stringify({ q: elHtWhere.value, brandsOnly: htBrandsOnly }));
    } catch (e) {}
  }
  function loadHotelPrefs() {
    try {
      var p = JSON.parse(localStorage.getItem("hotelPrefs") || "{}");
      if (p.q) elHtWhere.value = p.q;
      if (p.brandsOnly === 1) htBrandsOnly = 1;
    } catch (e) {}
  }

  // Always tonight → tomorrow by default, regardless of time of day — a
  // hotel search for "today" means checking in tonight, not skipping to
  // tomorrow the way the flight date picker does after noon.
  elHtIn.value = toYMD(new Date());
  elHtOut.value = addDays(elHtIn.value, 1);
  elHtIn.min = toYMD(new Date());
  loadHotelPrefs();
  syncHotelDates(false);
  refreshHotelChips();

  function money(n) { return "$" + Number(n).toLocaleString("en-US"); }

  // Drawn rather than emoji glyphs: an emoji carries its own colour and
  // cannot be tinted, and renders differently on every platform.
  var PAW_SVG =
    '<svg class="paw-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<ellipse cx="5.6" cy="11.2" rx="2.5" ry="3.1"/>' +
    '<ellipse cx="10" cy="7.4" rx="2.6" ry="3.4"/>' +
    '<ellipse cx="15.2" cy="7.4" rx="2.6" ry="3.4"/>' +
    '<ellipse cx="19.5" cy="11.2" rx="2.5" ry="3.1"/>' +
    '<path d="M12.5 12.6c3.1 0 5.9 2.6 5.9 5.1 0 1.9-1.6 2.9-3.4 2.9-1.1 0-1.8-.4-2.5-.4s-1.4.4-2.5.4c-1.8 0-3.4-1-3.4-2.9 0-2.5 2.8-5.1 5.9-5.1z"/>' +
    "</svg>";
  var PLANE_SVG =
    '<svg class="paw-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2.5 1.5V22l4-1 4 1v-1.5L13 19v-5.5l8 2.5z"/>' +
    "</svg>";
  var COCKTAIL_SVG =
    '<svg class="paw-svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">' +
    '<path d="M21 5V3H3v2l8 9v5H6v2h12v-2h-5v-5l8-9z"/>' +
    "</svg>";
  // Drawn with a stroke rather than a fill — a hanger's silhouette is a thin
  // wire, and a solid triangle just reads as a warning sign at this size.
  var HANGER_SVG =
    '<svg class="paw-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
    'stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="12" cy="4" r="2" fill="currentColor" stroke="none"/>' +
    '<path d="M12 6.5C12 6.5 3.5 10.5 3.5 15"/>' +
    '<path d="M12 6.5C12 6.5 20.5 10.5 20.5 15"/>' +
    '<path d="M3.5 15L20.5 15"/>' +
    "</svg>";
  var ICON_SVGS = { paw: PAW_SVG, plane: PLANE_SVG, cocktail: COCKTAIL_SVG, hanger: HANGER_SVG };

  function hotelFlagHTML(p) {
    var out = [];
    if (p.cheapest) out.push('<span class="fl-flag cheap">Lowest</span>');
    if (p.topRated) out.push('<span class="fl-flag rated">Top rated</span>');
    if (p.deal) out.push('<span class="fl-flag deal">' + esc(p.deal) + "</span>");
    // the amenities worth seeing without opening the listing
    (p.badges || []).forEach(function (b) {
      out.push('<span class="fl-flag ' + esc(b.cls) + '" title="' + esc(b.title) +
        '" aria-label="' + esc(b.title) + '">' +
        (ICON_SVGS[b.icon] || esc(b.label)) + "</span>");
    });
    return out.length ? '<div class="fl-flags">' + out.join("") + "</div>" : "";
  }

  function propertyHTML(p) {
    var cls = [];
    if (p.stars) cls.push('<span class="ht-stars">' + new Array(p.stars + 1).join("★") + "</span>");
    if (p.kind === "rental") cls.push("Vacation rental");
    if (p.locationRating != null) cls.push("Location " + p.locationRating.toFixed(1));

    var rate = p.rating != null
      ? '<div class="ht-rate"><span class="sc">' + p.rating.toFixed(1) + "</span>" +
        (p.reviews != null ? '<span class="rv">' + p.reviews.toLocaleString("en-US") + " reviews</span>" : "") +
        "</div>"
      : "";

    var price = p.perNight != null
      ? '<div class="amt">' + money(p.perNight) + '</div><div class="per">/night</div>' +
        (p.total != null ? '<div class="tot">' + money(p.total) + " total</div>" : "")
      : '<div class="amt">–</div><div class="per">no rate</div>';

    return '<div class="ht-item' + (p.token ? " tappable" : "") + '" id="' + p.domId + '"' +
        (p.token ? ' data-token="' + esc(p.token) + '" role="button" tabindex="0"' : "") + ">" +
      '<div class="ht-top">' +
        (p.thumb
          ? '<img class="ht-thumb" src="' + esc(p.thumb) + '" alt="" loading="lazy">'
          : '<div class="ht-thumb ph">⌂</div>') +
        '<div class="ht-id">' +
          '<div class="nm">' + esc(p.name) + "</div>" +
          (cls.length ? '<div class="cls">' + cls.join(" &middot; ") + "</div>" : "") +
          rate +
        "</div>" +
        '<div class="ht-price">' + price + "</div>" +
      "</div>" +
      (p.amenities.length ? '<div class="ht-amen">' + esc(p.amenities.slice(0, 4).join(" · ")) + "</div>" : "") +
      hotelFlagHTML(p) +
      "</div>";
  }

  function hotelTileHTML(label, p, extraCls) {
    if (!p) {
      return '<button class="fl-tile ht-tile ' + extraCls + '" disabled>' +
        '<div class="lbl">' + label + '</div><div class="amt">–</div>' +
        '<div class="sub">none found</div></button>';
    }
    var sub = [p.name, p.rating != null ? p.rating.toFixed(1) + "★" : null]
      .filter(Boolean).join(" · ");
    return '<button class="fl-tile ht-tile ' + extraCls + '" data-target="' + p.domId + '">' +
      '<div class="lbl">' + label + '</div>' +
      '<div class="amt">' + (p.perNight != null ? money(p.perNight) : "–") + "</div>" +
      '<div class="sub">' + esc(sub) + "</div></button>";
  }

  var HT_SORTS = [
    { id: "deals", label: "Deals" },
    { id: "price", label: "Price" },
    { id: "rating", label: "Rating" }
  ];
  var htSortBy = "deals"; // deals lead by default
  var htResults = [];

  function byPrice(a, b) {
    return (a.perNight == null ? 1e9 : a.perNight) - (b.perNight == null ? 1e9 : b.perNight);
  }

  function compareHotels(a, b) {
    if (htSortBy === "rating") {
      // unrated properties sort last rather than to the top as 0
      return (b.rating == null ? -1 : b.rating) - (a.rating == null ? -1 : a.rating) || byPrice(a, b);
    }
    if (htSortBy === "deals") {
      // anything Google marks as under its usual price leads, steepest
      // discount first; a deal that does not say how much still beats a
      // full-price room. Everything else falls back to price.
      var ad = a.deal ? 1 : 0, bd = b.deal ? 1 : 0;
      if (ad !== bd) return bd - ad;
      if (ad === 1) {
        var ap = a.dealPct == null ? -1 : a.dealPct, bp = b.dealPct == null ? -1 : b.dealPct;
        if (ap !== bp) return bp - ap;
      }
      return byPrice(a, b);
    }
    return byPrice(a, b);
  }

  function renderHotels(list) {
    if (list !== htResults) {
      htResults = list.slice();
      htSortBy = "deals";
    }
    htResults.sort(compareHotels);
    for (var i = 0; i < htResults.length; i++) htResults[i].domId = "ht-it-" + i;

    var cheapest = htResults.filter(function (p) { return p.cheapest; })[0] || htResults[0];
    var best = htResults.filter(function (p) { return p.topRated; })[0] || null;

    var html = '<div class="fl-sorts">' +
      HT_SORTS.map(function (s) {
        return '<button data-sort="' + s.id + '" class="fl-sort' +
          (htSortBy === s.id ? " active" : "") + '">' + s.label + "</button>";
      }).join("") +
      "</div>" +
      '<div class="fl-tiles">' +
      hotelTileHTML("Lowest nightly", cheapest, "") +
      hotelTileHTML("Top rated", best, "best") +
      "</div>";
    html += htResults.map(propertyHTML).join("");
    elHtResults.innerHTML = html;
  }

  elHtResults.addEventListener("click", function (e) {
    var sortBtn = e.target.closest("[data-sort]");
    if (sortBtn) {
      htSortBy = sortBtn.getAttribute("data-sort");
      renderHotels(htResults);
      return;
    }
    var tile = e.target.closest(".fl-tile[data-target]");
    if (tile) {
      var row = document.getElementById(tile.getAttribute("data-target"));
      if (!row) return;
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      row.classList.remove("flash");
      void row.offsetWidth;
      row.classList.add("flash");
      return;
    }
    var card = e.target.closest(".ht-item[data-token]");
    if (card) openHotel(card.getAttribute("data-token"));
  });
  // the card carries role=button, so the keyboard has to reach it too
  elHtResults.addEventListener("keydown", function (e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    var card = e.target.closest(".ht-item[data-token]");
    if (!card) return;
    e.preventDefault();
    openHotel(card.getAttribute("data-token"));
  });

  // ---- the detail sheet ----

  var elSheet = document.getElementById("htSheet");
  var elSheetBody = document.getElementById("htBody");
  var htDetailSeq = 0; // so a slow response cannot overwrite a newer one

  function closeHotel() {
    elSheet.classList.remove("on");
    document.body.style.overflow = "";
    htDetailSeq++;
  }
  document.getElementById("htClose").addEventListener("click", closeHotel);
  document.getElementById("htScrim").addEventListener("click", closeHotel);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && elSheet.classList.contains("on")) closeHotel();
  });

  function openHotel(token) {
    var mine = ++htDetailSeq;
    elSheet.classList.add("on");
    document.body.style.overflow = "hidden";
    elSheetBody.scrollTop = 0;
    elSheetBody.innerHTML = '<div class="ht-load">Loading the full listing…</div>';
    fetch("/api/hotel?token=" + encodeURIComponent(token) +
          "&checkIn=" + encodeURIComponent(elHtIn.value) +
          "&checkOut=" + encodeURIComponent(elHtOut.value) +
          "&adults=" + HOTEL_ADULTS, { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (mine !== htDetailSeq) return; // closed, or another card was tapped
        if (d.error || !d.details) {
          elSheetBody.innerHTML = '<div class="ht-load err">' + esc(d.error || "No details available") + "</div>";
          return;
        }
        elSheetBody.innerHTML = detailHTML(d.details);
      })
      .catch(function (err) {
        if (mine !== htDetailSeq) return;
        elSheetBody.innerHTML = '<div class="ht-load err">Could not load: ' + esc(err.message) + "</div>";
      });
  }

  function section(title, inner) {
    if (!inner) return "";
    return '<div class="ht-sec"><div class="ht-sec-h">' + title + "</div>" + inner + "</div>";
  }
  function kv(k, v) {
    if (!v) return "";
    return '<div class="ht-kv"><div class="k">' + k + '</div><div class="v">' + esc(v) + "</div></div>";
  }

  // OpenStreetMap's embed needs no key of its own — the SerpApi key is the
  // only credential this page asks anyone for.
  function mapHTML(d) {
    if (d.lat == null || d.lon == null) return "";
    var dx = 0.005, dy = 0.004;
    var bbox = [d.lon - dx, d.lat - dy, d.lon + dx, d.lat + dy].join(",");
    var src = "https://www.openstreetmap.org/export/embed.html?bbox=" + encodeURIComponent(bbox) +
      "&layer=mapnik&marker=" + encodeURIComponent(d.lat + "," + d.lon);
    return '<iframe class="ht-map" src="' + esc(src) + '" loading="lazy" title="Map"></iframe>' +
      '<div class="ht-coord">' + d.lat.toFixed(5) + ", " + d.lon.toFixed(5) + "</div>";
  }

  function detailHTML(d) {
    var out = "";

    if (d.images.length) {
      out += '<div class="ht-gal">' + d.images.map(function (src) {
        return '<img src="' + esc(src) + '" alt="" loading="lazy">';
      }).join("") + "</div>" +
      '<div class="ht-count">' + d.images.length + (d.images.length === 1 ? " photo" : " photos") + "</div>";
    }

    var sub = [];
    if (d.stars) sub.push('<span class="ht-stars">' + new Array(d.stars + 1).join("★") + "</span>");
    if (d.kind === "rental") sub.push("Vacation rental");
    if (d.eco) sub.push("Eco certified");
    out += '<div class="ht-d-name">' + esc(d.name || "This stay") + "</div>";
    if (sub.length) out += '<div class="ht-d-sub">' + sub.join(" &middot; ") + "</div>";
    if (d.rating != null) {
      out += '<div class="ht-d-rate"><span class="big">' + d.rating.toFixed(1) + "</span>" +
        '<span class="of">out of 5' + (d.reviews != null ? " · " + d.reviews.toLocaleString("en-US") + " reviews" : "") +
        "</span></div>";
    }

    // what the stay costs
    var priceRows = "";
    if (d.perNight != null) priceRows += kv("Per night", money(d.perNight));
    if (d.total != null) priceRows += kv("Stay total", money(d.total));
    if (d.typicalLow != null && d.typicalHigh != null) {
      priceRows += kv("Usual range", money(d.typicalLow) + " – " + money(d.typicalHigh));
    }
    out += section("Rates", priceRows);

    // the same room at each site that sells it
    if (d.prices.length) {
      out += section("Where it is listed", d.prices.map(function (p) {
        return '<div class="ht-src">' +
          (p.logo ? '<img src="' + esc(p.logo) + '" alt="" loading="lazy">' : "") +
          '<div class="nm">' + esc(p.source) + (p.official ? ' <span class="off">Official</span>' : "") + "</div>" +
          '<div class="pr">' + (p.perNight != null ? money(p.perNight) : "–") +
          (p.total != null ? "<small>" + money(p.total) + " total</small>" : "") +
          "</div></div>";
      }).join(""));
    }

    out += section("Where it is",
      kv("Address", d.address) + kv("Phone", d.phone) +
      kv("Check in", d.checkInTime) + kv("Check out", d.checkOutTime) +
      (d.locationRating != null ? kv("Location", d.locationRating.toFixed(1) + " out of 5") : ""));

    out += section("On the map", mapHTML(d));

    if (d.histogram.length) {
      out += section("How it is rated", d.histogram.map(function (r) {
        return '<div class="ht-bar"><div class="st">' + r.stars + "★</div>" +
          '<div class="track"><div class="fill" style="width:' + (r.share * 100).toFixed(1) + '%"></div></div>' +
          '<div class="ct">' + r.count.toLocaleString("en-US") + "</div></div>";
      }).join(""));
    }

    if (d.reviewTopics.length) {
      out += section("What reviewers mention", d.reviewTopics.map(function (t) {
        var tot = t.positive + t.negative + t.neutral;
        var pct = function (n) { return tot ? (n / tot * 100).toFixed(1) + "%" : "0%"; };
        return '<div class="ht-topic"><div class="th">' +
          '<span class="nm">' + esc(t.name) + "</span>" +
          '<span class="mn">' + t.mentioned.toLocaleString("en-US") + " mentions</span></div>" +
          (tot ? '<div class="ht-split">' +
            '<i class="pos" style="width:' + pct(t.positive) + '"></i>' +
            '<i class="neu" style="width:' + pct(t.neutral) + '"></i>' +
            '<i class="neg" style="width:' + pct(t.negative) + '"></i></div>' : "") +
          "</div>";
      }).join(""));
    }

    if (d.amenities.length) {
      out += section("Amenities", '<div class="ht-chiplist">' +
        d.amenities.map(function (a) { return "<span>" + esc(a) + "</span>"; }).join("") + "</div>");
    }
    if (d.excluded.length) {
      out += section("Not available", '<div class="ht-chiplist no">' +
        d.excluded.map(function (a) { return "<span>" + esc(a) + "</span>"; }).join("") + "</div>");
    }

    if (d.nearby.length) {
      out += section("Nearby", d.nearby.map(function (n) {
        return '<div class="ht-kv ht-near"><div class="k">' + esc(n.name) + "</div>" +
          '<div class="v">' + esc(n.transport.join(" · ") || "—") + "</div></div>";
      }).join(""));
    }

    if (d.description) {
      out += section("About", '<div class="ht-desc">' + esc(d.description) + "</div>");
    }
    return out;
  }

  function searchHotels() {
    if (!hotelsEnabled) return;
    var q = elHtWhere.value.trim().replace(/\\s+/g, " ");
    if (!q) { setHotelMsg("Say where you want to stay", true); return; }
    var nights = nightsBetween(elHtIn.value, elHtOut.value);
    if (nights < 1) { setHotelMsg("Check-out has to be after check-in", true); return; }
    elHtGo.disabled = true;
    setHotelMsg("Searching stays…");
    elHtResults.innerHTML = "";
    fetch("/api/hotels?q=" + encodeURIComponent(q) +
          "&checkIn=" + encodeURIComponent(elHtIn.value) +
          "&checkOut=" + encodeURIComponent(elHtOut.value) +
          "&adults=" + HOTEL_ADULTS +
          "&brandsOnly=" + htBrandsOnly, { headers: flightHeaders() })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.enabled === false) {
          setSerpEnabled(false);
          showKeyBox(true);
          setHotelMsg("Add a SerpApi key above to search", true);
          return;
        }
        var list = d.properties || [];
        if (!list.length) {
          if (d.brandsOnly && d.total) {
            setHotelMsg("None of the " + d.total + " found are one of the top brands", true);
          } else if (d.error) {
            setHotelMsg(d.error, true);
          } else {
            setHotelMsg("No stays found for those dates", true);
          }
          return;
        }
        renderHotels(list);
        var brandNote = d.brandsOnly && d.total > list.length
          ? " · top brands only (" + (d.total - list.length) + " hidden)" : "";
        setHotelMsg(list.length + (list.length === 1 ? " stay · " : " stays · ") + q + " · " +
          dayLabel(d.checkIn) + " → " + dayLabel(d.checkOut) + " · " + d.nights +
          (d.nights === 1 ? " night" : " nights") + brandNote);
      })
      .catch(function (e) { setHotelMsg("Search failed: " + e.message, true); })
      .then(function () { elHtGo.disabled = false; });
  }
  elHtGo.addEventListener("click", searchHotels);

  probeFlights();

})();
</script>
</body>
</html>`;

// A TV-rundown builder: a fixed sequence of story slots (A, a topic
// callout unique to the top story, an "other topic" filler, A2, then
// B/C/D each with a name and an optional TELL), matching the layout and
// exact bold/italic/all-caps formatting of the reference rundown the
// user supplied. Every field left blank is simply omitted from the
// exported document rather than printed empty — that's what makes the
// "optional, grayed out until typed into" fields behave like optional
// fields at all. Entirely client-side: autosaves to localStorage (this
// dashboard has exactly one owner, same as the Kalshi credentials, so
// there's no reason for a server round trip here) and exports a real
// .docx built in-browser with JSZip, matching the reference's Arial/bold/
// italic/13pt runs and paragraph spacing exactly.
const rundownPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>Rundown Builder</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"></script>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
  --text1: #ffffff; --text2: #9a9aa2; --text3: #86868f; --yellow: #f5c518; --green: #22c55e;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 40px; }

.rd-topbar { display: flex; align-items: center; gap: 10px; padding: 4px 2px 4px; }
.rd-back {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; align-items: center; justify-content: center; font-size: 16px; text-decoration: none;
}
.rd-back:active { background: var(--panel); }
.rd-brand { font-size: 12px; font-weight: 800; letter-spacing: 2px; color: var(--text2); text-transform: uppercase; }
.rd-save { margin-left: auto; font-size: 10.5px; color: var(--text3); font-variant-numeric: tabular-nums; }
.rd-save.ok { color: var(--green); }

.rd-actions { display: flex; gap: 8px; padding: 10px 2px 16px; }
.rd-btn {
  flex: 1; padding: 10px; border-radius: 9px; border: 1px solid var(--border);
  background: var(--panel2); color: var(--text1); font-size: 13px; font-weight: 800; letter-spacing: 0.3px;
}
.rd-btn:active { background: var(--panel); }
.rd-btn.primary { background: rgba(34,197,94,0.16); border-color: rgba(34,197,94,0.5); color: var(--green); }
.rd-btn.danger { background: rgba(239,68,68,0.12); border-color: rgba(239,68,68,0.4); color: #ef4444; flex: 0 0 auto; padding: 10px 14px; }

.rd-section { margin-bottom: 6px; }
.rd-section-hdr { font-size: 10.5px; font-weight: 800; letter-spacing: 1.6px; text-transform: uppercase; color: var(--yellow); padding: 14px 2px 8px; }
.rd-field { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 9px 11px; margin-bottom: 8px; transition: opacity 0.2s ease, border-color 0.2s ease; }
.rd-field.gray { opacity: 0.7; border-style: dashed; }
.rd-field.gray.active { opacity: 1; border-style: solid; }
.rd-label { font-size: 9.5px; font-weight: 800; letter-spacing: 1.2px; text-transform: uppercase; color: var(--text3); margin-bottom: 5px; }
.rd-input {
  width: 100%; background: transparent; border: none; color: var(--text1);
  font-family: Arial, Helvetica, sans-serif; font-weight: 700; font-size: 15px;
  resize: none; overflow: hidden; min-height: 22px; line-height: 1.35;
}
.rd-input.italic { font-style: italic; }
.rd-input::placeholder { color: var(--text3); font-weight: 600; font-style: normal; text-transform: none; }
.rd-input:focus { outline: none; }

.rd-foot { text-align: center; color: var(--text3); font-size: 10.5px; padding: 18px 4px 0; line-height: 1.5; }
</style>
</head>
<body>
<div id="app">
  <div class="rd-topbar">
    <a class="rd-back" href="/" aria-label="Back to BTC ticker">&larr;</a>
    <span class="rd-brand">Rundown Builder</span>
    <span class="rd-save" id="rdSave">&mdash;</span>
  </div>

  <div class="rd-actions">
    <button class="rd-btn primary" id="rdExport">Export .DOCX</button>
    <button class="rd-btn danger" id="rdClear" title="Clear everything">Clear</button>
  </div>

  <div class="rd-section" id="rdFields"></div>

  <div class="rd-foot">Autosaves to this device every few seconds &middot; nothing is sent to a server</div>
</div>

<script>
(function () {
  "use strict";

  // Each entry is one line of the rundown, in export order. "label" is
  // what's shown above the box in this UI; "prefix" is the static text
  // the export prepends (never typed by the user); "gray" self-gates the
  // field's box between dim/"optional" and fully active based on whether
  // it has content; "noGapAfter" suppresses the blank spacer paragraph
  // that otherwise follows every field in the exported document — used
  // only between the topic callout and its name, which sit tight against
  // each other in the reference with no gap, unlike every other pair.
  var FIELDS = [
    { id: "a",         label: "Lead Story",              prefix: "A: ",            italic: false, gray: false },
    { id: "aName",     label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "topic",     label: "More on this?",           prefix: "",               italic: true,  gray: true, wrap: "asterisk", noGapAfter: true },
    { id: "topicName", label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "aExtra",    label: "Extra Story (optional)",  prefix: "",               italic: false, gray: true },
    { id: "aExtraName",label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: true },
    { id: "a2",        label: "Secondary Story",         prefix: "A2: ",           italic: false, gray: true },
    { id: "a2Name",    label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "a2Tell",    label: "Tell (optional)",         prefix: "TELL: ",         italic: false, gray: true },
    { id: "otherTopic",label: "Other topic (optional)",  prefix: "OTHER TOPIC: ",  italic: false, gray: true },
    { id: "b",         label: "B",                       prefix: "B: ",            italic: false, gray: false },
    { id: "bName",     label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "bExtra",    label: "Extra Story (optional)",  prefix: "",               italic: false, gray: true },
    { id: "bExtraName",label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: true },
    { id: "bTell",     label: "Tell (optional)",         prefix: "TELL: ",         italic: false, gray: true },
    { id: "c",         label: "C",                       prefix: "C: ",            italic: false, gray: false },
    { id: "cName",     label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "cExtra",    label: "Extra Story (optional)",  prefix: "",               italic: false, gray: true },
    { id: "cExtraName",label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: true },
    { id: "cTell",     label: "Tell (optional)",         prefix: "TELL: ",         italic: false, gray: true },
    { id: "d",         label: "D",                       prefix: "D: ",            italic: false, gray: false },
    { id: "dName",     label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: false },
    { id: "dExtra",    label: "Extra Story (optional)",  prefix: "",               italic: false, gray: true },
    { id: "dExtraName",label: "Reporter or Guest",       prefix: "> ",             italic: true,  gray: true },
    { id: "dTell",     label: "Tell (optional)",         prefix: "TELL: ",         italic: false, gray: true },
  ];
  // Purely cosmetic section headers dropped in above certain fields.
  var SECTION_BEFORE = { a: "Top Story", a2: "A2", b: "Story B", c: "Story C", d: "Story D" };

  var STORE_KEY = "rundownDraft";

  var host = document.getElementById("rdFields");
  host.innerHTML = FIELDS.map(function (f) {
    var section = SECTION_BEFORE[f.id] ? '<div class="rd-section-hdr">' + SECTION_BEFORE[f.id] + "</div>" : "";
    return section +
      '<div class="rd-field' + (f.gray ? " gray" : "") + '" id="wrap-' + f.id + '">' +
        '<div class="rd-label"><span>' + f.label + "</span></div>" +
        '<textarea class="rd-input' + (f.italic ? " italic" : "") + '" id="f-' + f.id + '" rows="1" ' +
          'placeholder="' + (f.gray ? "Type to activate\\u2026" : "Type here\\u2026") + '"></textarea>' +
      "</div>";
  }).join("");

  function autosize(el) {
    el.style.height = "auto";
    el.style.height = el.scrollHeight + "px";
  }

  // Forces real uppercase characters into the field as you type (not just
  // a CSS text-transform) so what's on screen is exactly what ends up in
  // the exported document. Cursor position is preserved across the
  // rewrite, since naively reassigning .value snaps it to the end.
  function uppercaseInPlace(el) {
    var start = el.selectionStart, end = el.selectionEnd;
    var upper = el.value.toUpperCase();
    if (upper !== el.value) {
      el.value = upper;
      try { el.setSelectionRange(start, end); } catch (e) {}
    }
  }

  var fields = {};
  FIELDS.forEach(function (f) {
    var el = document.getElementById("f-" + f.id);
    fields[f.id] = el;
    el.addEventListener("input", function () {
      uppercaseInPlace(el);
      autosize(el);
      if (f.gray) {
        document.getElementById("wrap-" + f.id).classList.toggle("active", el.value.trim().length > 0);
      }
      scheduleSave();
    });
  });

  // ---------- autosave ----------
  // Debounced on every keystroke, plus an unconditional save every few
  // seconds as a backstop \\u2014 either one alone would be fine, but together
  // neither a burst of typing nor a long idle stretch can lose anything.

  var saveTimer = null;
  var saveEl = document.getElementById("rdSave");

  function currentDraft() {
    var out = {};
    FIELDS.forEach(function (f) { out[f.id] = fields[f.id].value; });
    return out;
  }

  function doSave() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(currentDraft()));
      var t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      saveEl.textContent = "Saved " + t;
      saveEl.classList.add("ok");
    } catch (e) {
      saveEl.textContent = "Save failed";
      saveEl.classList.remove("ok");
    }
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(doSave, 600);
  }

  setInterval(doSave, 4000);

  function loadDraft() {
    var raw;
    try { raw = localStorage.getItem(STORE_KEY); } catch (e) { return; }
    if (!raw) return;
    var saved;
    try { saved = JSON.parse(raw); } catch (e) { return; }
    FIELDS.forEach(function (f) {
      if (typeof saved[f.id] !== "string") return;
      fields[f.id].value = saved[f.id];
      autosize(fields[f.id]);
      if (f.gray) document.getElementById("wrap-" + f.id).classList.toggle("active", saved[f.id].trim().length > 0);
    });
  }
  loadDraft();

  document.getElementById("rdClear").addEventListener("click", function () {
    if (!window.confirm("Clear the whole rundown? This can't be undone.")) return;
    FIELDS.forEach(function (f) {
      fields[f.id].value = "";
      autosize(fields[f.id]);
      if (f.gray) document.getElementById("wrap-" + f.id).classList.remove("active");
    });
    doSave();
  });

  // ---------- .docx export ----------
  // A hand-built, minimal-but-valid OOXML package (via JSZip) rather than
  // a docx-writing library \\u2014 the whole document is a handful of fixed
  // paragraph styles, so there's nothing a library would buy here that
  // isn't simpler to just write directly, and it keeps this page's only
  // dependency to JSZip itself.

  function xmlEsc(s) {
    return String(s || "").replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; });
  }

  function paragraphXml(text, italic) {
    var rPr = '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:b/><w:bCs/>' +
      (italic ? "<w:i/><w:iCs/>" : "") + '<w:sz w:val="26"/><w:szCs w:val="26"/>';
    return "<w:p><w:pPr><w:rPr>" + rPr + "</w:rPr></w:pPr>" +
      "<w:r><w:rPr>" + rPr + '</w:rPr><w:t xml:space="preserve">' + xmlEsc(text) + "</w:t></w:r></w:p>";
  }
  var BLANK_P = "<w:p/>";

  function buildDocumentXml() {
    var body = "";
    FIELDS.forEach(function (f) {
      var raw = fields[f.id].value.trim();
      if (!raw) return;
      var text = f.wrap === "asterisk" ? "*" + raw + "*" : f.prefix + raw;
      body += paragraphXml(text, f.italic);
      if (!f.noGapAfter) body += BLANK_P;
    });
    if (!body) body = paragraphXml("", false);
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      "<w:body>" + body +
      '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>' +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
      "</w:sectPr></w:body></w:document>";
  }

  var CONTENT_TYPES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    "</Types>";

  var ROOT_RELS_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    "</Relationships>";

  var DOC_RELS_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  var STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:docDefaults><w:rPrDefault><w:rPr>' +
    '<w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="26"/><w:szCs w:val="26"/>' +
    "</w:rPr></w:rPrDefault></w:docDefaults>" +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
    "</w:styles>";

  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  document.getElementById("rdExport").addEventListener("click", function () {
    if (!window.JSZip) { window.alert("Export library failed to load \\u2014 check your connection and reload."); return; }
    var zip = new JSZip();
    zip.file("[Content_Types].xml", CONTENT_TYPES_XML);
    zip.folder("_rels").file(".rels", ROOT_RELS_XML);
    var word = zip.folder("word");
    word.file("document.xml", buildDocumentXml());
    word.file("styles.xml", STYLES_XML);
    word.folder("_rels").file("document.xml.rels", DOC_RELS_XML);

    zip.generateAsync({
      type: "blob",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }).then(function (blob) {
      var d = new Date();
      var name = "rundown-" + d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + ".docx";
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    });
  });
})();
</script>
</body>
</html>`;

const settingsPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>Settings</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000;
  --panel: #0b0b0d;
  --panel2: #131317;
  --border: #232329;
  --text1: #ffffff;
  --text2: #9a9aa2;
  --text3: #5c5c66;
  --green: #22c55e;
  --red: #ef4444;
  --yellow: #f5c518;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 640px; margin: 0 auto; padding: 14px 14px 40px; }
.st-head { display: flex; align-items: center; gap: 10px; padding: 2px 2px 24px; }
.st-back { color: var(--text2); text-decoration: none; font-size: 20px; line-height: 1; padding: 4px; }
.st-title { font-size: 17px; font-weight: 800; letter-spacing: 0.3px; }
.st-card {
  background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
  padding: 16px; margin-bottom: 16px;
}
.st-card-title { font-size: 13px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.6px; color: var(--text2); margin-bottom: 4px; }
.st-card-desc { font-size: 12.5px; color: var(--text3); line-height: 1.45; margin-bottom: 14px; }
.st-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 0; border-top: 1px solid var(--border); }
.st-row:first-of-type { border-top: none; padding-top: 0; }
.st-row-label { font-size: 14px; font-weight: 700; }
.st-row-sub { font-size: 11.5px; color: var(--text3); margin-top: 2px; }
.st-switch { position: relative; width: 44px; height: 26px; flex-shrink: 0; }
.st-switch input { position: relative; z-index: 1; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.st-switch-track {
  position: absolute; inset: 0; background: var(--panel2); border: 1px solid var(--border);
  border-radius: 999px; transition: background 0.15s ease; pointer-events: none;
}
.st-switch-thumb {
  position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%;
  background: var(--text2); transition: transform 0.15s ease, background 0.15s ease;
}
.st-switch input:checked ~ .st-switch-track { background: rgba(34,197,94,0.35); border-color: var(--green); }
.st-switch input:checked ~ .st-switch-track .st-switch-thumb { transform: translateX(18px); background: var(--green); }
.st-pill { font-size: 10.5px; font-weight: 800; padding: 3px 9px; border-radius: 999px; text-transform: uppercase; letter-spacing: 0.4px; }
.st-pill.on { background: rgba(34,197,94,0.18); color: var(--green); }
.st-pill.off { background: rgba(255,255,255,0.08); color: var(--text3); }
.st-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 2px; }
.st-btn {
  background: var(--panel2); color: var(--text1); border: 1px solid var(--border);
  border-radius: 8px; padding: 7px 12px; font-size: 12px; font-weight: 700;
  font-family: inherit; cursor: pointer;
}
.st-btn:active { filter: brightness(0.85); }
.st-btn.danger { color: var(--red); }
.st-log-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
.st-log-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text2); }
#stLog {
  background: var(--panel2); border: 1px solid var(--border); border-radius: 10px;
  padding: 10px; height: 46vh; overflow-y: auto; overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px; line-height: 1.6; white-space: pre; color: var(--text2);
}
#stLog .stlog-line:last-child { color: var(--text1); }
.st-status { font-size: 11.5px; color: var(--text3); margin-top: 8px; }
</style>
</head>
<body>
<div id="app">
  <div class="st-head">
    <a class="st-back" href="/" title="Back">&larr;</a>
    <div class="st-title">Settings</div>
  </div>

  <div class="st-card">
    <div class="st-card-title">Amtrak Board</div>
    <div class="st-card-desc">
      Amtrak's own feed has been acting up, so the board can be switched over to a
      representative mix of fake departures/arrivals (Acela, Regional, Keystone, Empire, and a
      few long-distance trains, spread across a typical day) instead of live data. Affects
      <code>/trains</code> and <code>/amtrak-board</code> only — the NEC live map still shows
      real trains. Takes effect immediately, no restart, and stays on until switched off here.
    </div>
    <div class="st-row">
      <div>
        <div class="st-row-label">Serve fake Amtrak board data</div>
        <div class="st-row-sub" id="stFakeSub">&mdash;</div>
      </div>
      <label class="st-switch">
        <input type="checkbox" id="stFakeToggle">
        <span class="st-switch-track"><span class="st-switch-thumb"></span></span>
      </label>
    </div>
  </div>

  <div class="st-card">
    <div class="st-card-title">Activity Log</div>
    <div class="st-card-desc">
      Every real request this server has handled, newest at the bottom &mdash; the same lines
      written to <code>activity.log</code> next to <code>server.js</code>.
    </div>
    <div class="st-row">
      <div>
        <div class="st-row-label">Logging enabled</div>
        <div class="st-row-sub">Pausing stops new lines from being written at all, not just hides them here.</div>
      </div>
      <label class="st-switch">
        <input type="checkbox" id="stLogToggle">
        <span class="st-switch-track"><span class="st-switch-thumb"></span></span>
      </label>
    </div>
    <div class="st-log-head" style="margin-top: 14px;">
      <div class="st-log-check">
        <input type="checkbox" id="stAutoRefresh" checked>
        <label for="stAutoRefresh">Auto-refresh</label>
      </div>
      <div class="st-actions">
        <button class="st-btn" id="stRefreshBtn">Refresh</button>
        <button class="st-btn danger" id="stClearBtn">Clear log</button>
      </div>
    </div>
    <div id="stLog">Loading&hellip;</div>
    <div class="st-status" id="stLogStatus">&mdash;</div>
  </div>
</div>

<script>
(function () {
  var fakeToggle = document.getElementById("stFakeToggle");
  var fakeSub = document.getElementById("stFakeSub");
  var logToggle = document.getElementById("stLogToggle");
  var logEl = document.getElementById("stLog");
  var logStatus = document.getElementById("stLogStatus");
  var autoRefreshEl = document.getElementById("stAutoRefresh");

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function applySettings(s) {
    fakeToggle.checked = !!s.fakeAmtrakBoard;
    fakeSub.textContent = s.fakeAmtrakBoard
      ? "On \\u2014 /trains and /amtrak-board are showing fake data right now."
      : "Off \\u2014 boards are showing Amtrak's real feed.";
    logToggle.checked = !!s.activityLoggingEnabled;
  }
  function loadSettings() {
    fetch("/api/settings").then(function (r) { return r.json(); }).then(applySettings).catch(function () {});
  }
  function postSetting(key, value) {
    var payload = {};
    payload[key] = value;
    fetch("/api/settings", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    }).then(function (r) { return r.json(); }).then(applySettings).catch(function () {});
  }
  fakeToggle.addEventListener("change", function () { postSetting("fakeAmtrakBoard", fakeToggle.checked); });
  logToggle.addEventListener("change", function () { postSetting("activityLoggingEnabled", logToggle.checked); });
  loadSettings();

  var logTimer = null;
  function loadLog() {
    fetch("/api/activity-log?lines=500").then(function (r) { return r.json(); }).then(function (d) {
      var lines = d.lines || [];
      var wasAtBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 12;
      logEl.innerHTML = lines.length
        ? lines.map(function (l) { return '<div class="stlog-line">' + esc(l) + "</div>"; }).join("")
        : '<div class="stlog-line">No activity logged yet.</div>';
      if (wasAtBottom) logEl.scrollTop = logEl.scrollHeight;
      logStatus.textContent = "Showing last " + lines.length + " line" + (lines.length === 1 ? "" : "s") + " \\u2014 updated " + new Date().toLocaleTimeString();
    }).catch(function () {
      logStatus.textContent = "Could not load the activity log.";
    });
  }
  function scheduleAutoRefresh() {
    if (logTimer) clearInterval(logTimer);
    logTimer = autoRefreshEl.checked ? setInterval(loadLog, 4000) : null;
  }
  document.getElementById("stRefreshBtn").addEventListener("click", loadLog);
  document.getElementById("stClearBtn").addEventListener("click", function () {
    if (!confirm("Clear the activity log? This can't be undone.")) return;
    fetch("/api/activity-log/clear", { method: "POST" }).then(loadLog);
  });
  autoRefreshEl.addEventListener("change", scheduleAutoRefresh);
  loadLog();
  scheduleAutoRefresh();
})();
</script>
</body>
</html>`;

// One tile per little-airport app, each its own separate Node process/
// Cloudflare hostname — this page is just a picker, no live data of its
// own, so it's a static page with no client-side JS at all.
const LILPORTS = [
  { code: "lga", name: "LaGuardia", city: "New York", img: "lilports-lga.jpg", href: "https://lga.hiner.nyc/" },
  { code: "jfk", name: "JFK", city: "New York", img: "lilports-jfk.jpg", href: "https://jfk.hiner.nyc/" },
  { code: "gso", name: "Piedmont Triad", city: "Greensboro", img: "lilports-gso.jpg", href: "https://gso.hiner.nyc/" },
];
const lilportsPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>LILPORTS</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root { --bg: #000000; --panel: #0b0b0d; --border: #232329; --text1: #ffffff; --text2: #9a9aa2; }
html, body { background: var(--bg); color: var(--text1); height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 640px; margin: 0 auto; padding: 14px 14px 40px; }
.lp-head { display: flex; align-items: center; gap: 10px; padding: 2px 2px 20px; }
.lp-back { color: var(--text2); text-decoration: none; font-size: 20px; line-height: 1; padding: 4px; }
.lp-title { font-size: 20px; font-weight: 800; letter-spacing: 0.5px; }
.lp-sub { font-size: 12.5px; color: var(--text2); padding: 0 2px 20px; line-height: 1.5; }
.lp-grid { display: flex; flex-direction: column; gap: 14px; }
.lp-tile {
  position: relative; display: block; border-radius: 16px; overflow: hidden;
  border: 1px solid var(--border); aspect-ratio: 16 / 9; text-decoration: none;
  background: var(--panel) center / cover no-repeat;
}
.lp-tile:active { filter: brightness(0.85); }
.lp-tile-label {
  position: absolute; left: 0; right: 0; bottom: 0; padding: 14px 16px;
  background: linear-gradient(0deg, rgba(0,0,0,0.85), rgba(0,0,0,0));
}
.lp-tile-name { font-size: 17px; font-weight: 800; color: var(--text1); }
.lp-tile-city { font-size: 12px; color: var(--text2); margin-top: 1px; }
</style>
</head>
<body>
<div id="app">
  <div class="lp-head">
    <a class="lp-back" href="/" aria-label="Back">&larr;</a>
    <div class="lp-title">LILPORTS</div>
  </div>
  <div class="lp-sub">Tiny, live paintings of real airports. Tap one.</div>
  <div class="lp-grid">
    ${LILPORTS.map((p) => `
    <a class="lp-tile" href="${p.href}" style="background-image:url('/${p.img}')">
      <div class="lp-tile-label">
        <div class="lp-tile-name">${p.name}</div>
        <div class="lp-tile-city">${p.city}</div>
      </div>
    </a>`).join("")}
  </div>
</div>
</body>
</html>`;

const transcribePage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>Video Transcription</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
:root {
  --bg: #000000; --panel: #0b0b0d; --panel2: #131317; --border: #232329;
  --text1: #ffffff; --text2: #9a9aa2; --text3: #5c5c66; --yellow: #f5c518; --green: #22c55e; --red: #ef4444;
}
html, body { background: var(--bg); color: var(--text1); height: 100%; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}
#app { max-width: 480px; margin: 0 auto; padding: 14px 14px 40px; }

.tr-topbar { display: flex; align-items: center; gap: 10px; padding: 4px 2px 4px; }
.tr-back {
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; align-items: center; justify-content: center; font-size: 16px; text-decoration: none;
}
.tr-back:active { background: var(--panel); }
.tr-brand { font-size: 12px; font-weight: 800; letter-spacing: 2px; color: var(--text2); text-transform: uppercase; }

.tr-form { display: flex; gap: 8px; padding: 16px 2px 4px; }
.tr-input {
  flex: 1; background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
  padding: 11px 12px; color: var(--text1); font-size: 14px;
}
.tr-input::placeholder { color: var(--text3); }
.tr-input:focus { outline: none; border-color: var(--text2); }
.tr-go {
  flex: 0 0 auto; padding: 0 16px; border-radius: 10px; border: 1px solid rgba(34,197,94,0.5);
  background: rgba(34,197,94,0.16); color: var(--green); font-size: 13px; font-weight: 800;
}
.tr-go:active { background: rgba(34,197,94,0.28); }
.tr-go:disabled { opacity: 0.5; }

.tr-status {
  display: none; align-items: center; gap: 9px; margin: 14px 2px 0; padding: 11px 13px;
  background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
  font-size: 12.5px; color: var(--text2);
}
.tr-status.show { display: flex; }
.tr-status.error { border-color: rgba(239,68,68,0.4); color: var(--red); }
.tr-spin {
  width: 13px; height: 13px; border-radius: 50%; flex-shrink: 0;
  border: 2px solid var(--border); border-top-color: var(--yellow); animation: tr-spin 0.8s linear infinite;
}
.tr-status.error .tr-spin { display: none; }
@keyframes tr-spin { to { transform: rotate(360deg); } }

.tr-result { display: none; margin-top: 16px; }
.tr-result.show { display: block; }
.tr-title { font-size: 15px; font-weight: 800; padding: 0 2px 10px; line-height: 1.35; }
.tr-text {
  width: 100%; min-height: 240px; background: var(--panel); border: 1px solid var(--border);
  border-radius: 12px; padding: 12px 13px; color: var(--text1); font-size: 14px; line-height: 1.5;
  resize: vertical;
}
.tr-actions { display: flex; gap: 8px; padding-top: 10px; }
.tr-btn {
  flex: 1; padding: 10px; border-radius: 9px; border: 1px solid var(--border);
  background: var(--panel2); color: var(--text1); font-size: 12.5px; font-weight: 800;
  text-align: center; text-decoration: none; display: block;
}
.tr-btn:active { background: var(--panel); }
.tr-btn.copied { border-color: rgba(34,197,94,0.5); color: var(--green); }

.tr-divider { height: 1px; background: var(--border); margin: 30px 2px 0; }
.tr-section-title { font-size: 11px; font-weight: 800; color: var(--text2); letter-spacing: 1.2px; text-transform: uppercase; padding: 20px 2px 0; }

.tr-foot { text-align: center; color: var(--text3); font-size: 10.5px; padding: 22px 4px 0; line-height: 1.5; }
</style>
</head>
<body>
<div id="app">
  <div class="tr-topbar">
    <a class="tr-back" href="/" aria-label="Back to BTC ticker">&larr;</a>
    <span class="tr-brand">Video Transcription</span>
  </div>

  <div class="tr-form">
    <input class="tr-input" id="trUrl" type="url" inputmode="url" placeholder="Paste a video link&hellip;" autocapitalize="off" autocorrect="off">
    <button class="tr-go" id="trGo">Transcribe</button>
  </div>

  <div class="tr-status" id="trStatus"><span class="tr-spin"></span><span id="trStatusText">&mdash;</span></div>

  <div class="tr-result" id="trResult">
    <div class="tr-title" id="trTitle"></div>
    <textarea class="tr-text" id="trText" readonly></textarea>
    <div class="tr-actions">
      <button class="tr-btn" id="trCopy">Copy Text</button>
      <button class="tr-btn" id="trDownload">Download .txt</button>
    </div>
  </div>

  <div class="tr-divider"></div>
  <div class="tr-section-title">Download Audio (MP3)</div>
  <div class="tr-form">
    <input class="tr-input" id="dlUrl" type="url" inputmode="url" placeholder="Paste a YouTube link&hellip;" autocapitalize="off" autocorrect="off">
    <button class="tr-go" id="dlGo">Get MP3</button>
  </div>

  <div class="tr-status" id="dlStatus"><span class="tr-spin"></span><span id="dlStatusText">&mdash;</span></div>

  <div class="tr-result" id="dlResult">
    <div class="tr-title" id="dlTitle"></div>
    <div class="tr-actions">
      <a class="tr-btn" id="dlLink" href="#">Download MP3</a>
    </div>
  </div>

  <div class="tr-divider"></div>
  <div class="tr-section-title">Download Video (Highest Quality)</div>
  <div class="tr-form">
    <input class="tr-input" id="vdUrl" type="url" inputmode="url" placeholder="Paste a video link&hellip;" autocapitalize="off" autocorrect="off">
    <button class="tr-go" id="vdGo">Get Video</button>
  </div>

  <div class="tr-status" id="vdStatus"><span class="tr-spin"></span><span id="vdStatusText">&mdash;</span></div>

  <div class="tr-result" id="vdResult">
    <div class="tr-title" id="vdTitle"></div>
    <div class="tr-actions">
      <a class="tr-btn" id="vdLink" href="#">Download Video</a>
    </div>
  </div>

  <div class="tr-foot">Runs entirely on this server with a local Whisper model &middot; no video data leaves it</div>
</div>

<script>
(function () {
  "use strict";
  var STORE_KEY = "transcribeJobId";
  var urlEl = document.getElementById("trUrl");
  var goEl = document.getElementById("trGo");
  var statusEl = document.getElementById("trStatus");
  var statusTextEl = document.getElementById("trStatusText");
  var resultEl = document.getElementById("trResult");
  var titleEl = document.getElementById("trTitle");
  var textEl = document.getElementById("trText");
  var pollTimer = null;

  function setBusy(busy) {
    goEl.disabled = busy;
    urlEl.disabled = busy;
  }

  function showStatus(text, isError) {
    statusEl.classList.add("show");
    statusEl.classList.toggle("error", !!isError);
    statusTextEl.textContent = text;
  }

  function hideStatus() {
    statusEl.classList.remove("show");
  }

  function poll(id) {
    clearTimeout(pollTimer);
    fetch("/api/transcribe-status?id=" + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (job) {
        if (job.error && !job.status) {
          localStorage.removeItem(STORE_KEY);
          setBusy(false);
          hideStatus();
          return;
        }
        if (job.status === "error") {
          showStatus(job.error || "Transcription failed", true);
          setBusy(false);
          localStorage.removeItem(STORE_KEY);
          return;
        }
        if (job.status === "done") {
          hideStatus();
          setBusy(false);
          titleEl.textContent = job.title || "";
          textEl.value = job.text || "";
          resultEl.classList.add("show");
          localStorage.removeItem(STORE_KEY);
          return;
        }
        showStatus(job.phase || "Working\\u2026", false);
        pollTimer = setTimeout(function () { poll(id); }, 1500);
      })
      .catch(function () {
        pollTimer = setTimeout(function () { poll(id); }, 3000);
      });
  }

  function start(videoUrl) {
    resultEl.classList.remove("show");
    setBusy(true);
    showStatus("Starting\\u2026", false);
    fetch("/api/transcribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: videoUrl }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        if (!res.ok) {
          showStatus(res.body.error || "Could not start transcription", true);
          setBusy(false);
          return;
        }
        localStorage.setItem(STORE_KEY, res.body.id);
        poll(res.body.id);
      })
      .catch(function () {
        showStatus("Could not reach the server", true);
        setBusy(false);
      });
  }

  goEl.addEventListener("click", function () {
    var v = urlEl.value.trim();
    if (!v) return;
    start(v);
  });
  urlEl.addEventListener("keydown", function (e) {
    if (e.key === "Enter") goEl.click();
  });

  document.getElementById("trCopy").addEventListener("click", function () {
    var btn = this;
    navigator.clipboard.writeText(textEl.value).then(function () {
      btn.classList.add("copied");
      btn.textContent = "Copied!";
      setTimeout(function () { btn.classList.remove("copied"); btn.textContent = "Copy Text"; }, 1500);
    });
  });

  document.getElementById("trDownload").addEventListener("click", function () {
    var blob = new Blob([textEl.value], { type: "text/plain" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    var name = (titleEl.textContent || "transcript").replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 60) || "transcript";
    a.href = url;
    a.download = name + ".txt";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  var resumeId = localStorage.getItem(STORE_KEY);
  if (resumeId) {
    setBusy(true);
    showStatus("Resuming\\u2026", false);
    poll(resumeId);
  }
})();

(function () {
  "use strict";
  var STORE_KEY = "audioDlJobId";
  var urlEl = document.getElementById("dlUrl");
  var goEl = document.getElementById("dlGo");
  var statusEl = document.getElementById("dlStatus");
  var statusTextEl = document.getElementById("dlStatusText");
  var resultEl = document.getElementById("dlResult");
  var titleEl = document.getElementById("dlTitle");
  var linkEl = document.getElementById("dlLink");
  var pollTimer = null;

  function setBusy(busy) {
    goEl.disabled = busy;
    urlEl.disabled = busy;
  }

  function showStatus(text, isError) {
    statusEl.classList.add("show");
    statusEl.classList.toggle("error", !!isError);
    statusTextEl.textContent = text;
  }

  function hideStatus() {
    statusEl.classList.remove("show");
  }

  function poll(id) {
    clearTimeout(pollTimer);
    fetch("/api/download-audio-status?id=" + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (job) {
        if (job.error && !job.status) {
          localStorage.removeItem(STORE_KEY);
          setBusy(false);
          hideStatus();
          return;
        }
        if (job.status === "error") {
          showStatus(job.error || "Download failed", true);
          setBusy(false);
          localStorage.removeItem(STORE_KEY);
          return;
        }
        if (job.status === "done") {
          hideStatus();
          setBusy(false);
          titleEl.textContent = job.title || "";
          linkEl.href = "/api/download-audio-file?id=" + encodeURIComponent(id);
          resultEl.classList.add("show");
          localStorage.removeItem(STORE_KEY);
          return;
        }
        showStatus(job.phase || "Working\\u2026", false);
        pollTimer = setTimeout(function () { poll(id); }, 1500);
      })
      .catch(function () {
        pollTimer = setTimeout(function () { poll(id); }, 3000);
      });
  }

  function start(videoUrl) {
    resultEl.classList.remove("show");
    setBusy(true);
    showStatus("Starting\\u2026", false);
    fetch("/api/download-audio", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: videoUrl }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        if (!res.ok) {
          showStatus(res.body.error || "Could not start download", true);
          setBusy(false);
          return;
        }
        localStorage.setItem(STORE_KEY, res.body.id);
        poll(res.body.id);
      })
      .catch(function () {
        showStatus("Could not reach the server", true);
        setBusy(false);
      });
  }

  goEl.addEventListener("click", function () {
    var v = urlEl.value.trim();
    if (!v) return;
    start(v);
  });
  urlEl.addEventListener("keydown", function (e) {
    if (e.key === "Enter") goEl.click();
  });

  var resumeId = localStorage.getItem(STORE_KEY);
  if (resumeId) {
    setBusy(true);
    showStatus("Resuming\\u2026", false);
    poll(resumeId);
  }
})();

(function () {
  "use strict";
  var STORE_KEY = "videoDlJobId";
  var urlEl = document.getElementById("vdUrl");
  var goEl = document.getElementById("vdGo");
  var statusEl = document.getElementById("vdStatus");
  var statusTextEl = document.getElementById("vdStatusText");
  var resultEl = document.getElementById("vdResult");
  var titleEl = document.getElementById("vdTitle");
  var linkEl = document.getElementById("vdLink");
  var pollTimer = null;

  function setBusy(busy) {
    goEl.disabled = busy;
    urlEl.disabled = busy;
  }

  function showStatus(text, isError) {
    statusEl.classList.add("show");
    statusEl.classList.toggle("error", !!isError);
    statusTextEl.textContent = text;
  }

  function hideStatus() {
    statusEl.classList.remove("show");
  }

  function poll(id) {
    clearTimeout(pollTimer);
    fetch("/api/download-video-status?id=" + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (job) {
        if (job.error && !job.status) {
          localStorage.removeItem(STORE_KEY);
          setBusy(false);
          hideStatus();
          return;
        }
        if (job.status === "error") {
          showStatus(job.error || "Download failed", true);
          setBusy(false);
          localStorage.removeItem(STORE_KEY);
          return;
        }
        if (job.status === "done") {
          hideStatus();
          setBusy(false);
          titleEl.textContent = job.title || "";
          linkEl.href = "/api/download-video-file?id=" + encodeURIComponent(id);
          resultEl.classList.add("show");
          localStorage.removeItem(STORE_KEY);
          return;
        }
        showStatus(job.phase || "Working\\u2026", false);
        pollTimer = setTimeout(function () { poll(id); }, 1500);
      })
      .catch(function () {
        pollTimer = setTimeout(function () { poll(id); }, 3000);
      });
  }

  function start(videoUrl) {
    resultEl.classList.remove("show");
    setBusy(true);
    showStatus("Starting\\u2026", false);
    fetch("/api/download-video", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: videoUrl }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, body: j }; }); })
      .then(function (res) {
        if (!res.ok) {
          showStatus(res.body.error || "Could not start download", true);
          setBusy(false);
          return;
        }
        localStorage.setItem(STORE_KEY, res.body.id);
        poll(res.body.id);
      })
      .catch(function () {
        showStatus("Could not reach the server", true);
        setBusy(false);
      });
  }

  goEl.addEventListener("click", function () {
    var v = urlEl.value.trim();
    if (!v) return;
    start(v);
  });
  urlEl.addEventListener("keydown", function (e) {
    if (e.key === "Enter") goEl.click();
  });

  var resumeId = localStorage.getItem(STORE_KEY);
  if (resumeId) {
    setBusy(true);
    showStatus("Resuming\\u2026", false);
    poll(resumeId);
  }
})();
</script>
</body>
</html>`;

const htmlPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<meta name="theme-color" content="#000000">
<title>BTC/USD — Live</title>
<style>
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

:root {
  --bg: #000000;
  --panel: #0b0b0d;
  --panel2: #131317;
  --border: #232329;
  --text1: #ffffff;
  --text2: #9a9aa2;
  --text3: #5c5c66;
  --green: #22c55e;
  --green-dim: rgba(34,197,94,0.14);
  --red: #ef4444;
  --red-dim: rgba(239,68,68,0.14);
  --yellow: #f5c518;
  --yellow-dim: rgba(245,197,24,0.14);
  --orange: #f97316;
}

html, body {
  background: var(--bg);
  color: var(--text1);
  height: 100%;
}
body {
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
  -webkit-font-smoothing: antialiased;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  min-height: 100%;
}

#app {
  max-width: 480px;
  margin: 0 auto;
  padding: 8px 10px 22px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

/* ── brand row ── */
.brand-row { display: flex; align-items: center; justify-content: center; gap: 7px; padding: 0 2px; }
.brand-text { font-size: 10.5px; letter-spacing: 2px; color: var(--text3); font-weight: 800; text-transform: uppercase; }
.brand-sep { color: var(--text3); font-size: 11px; }
.status-word { font-size: 10.5px; letter-spacing: 2px; font-weight: 800; text-transform: uppercase; color: var(--green); margin-left: 1px; }
.status-word.delay { color: var(--yellow); }
.status-word.down { color: var(--red); }
/* The health light. Green = BRTI printing in real time, yellow = the feed
   has gone quiet (DELAY), red = no feed at all (OFFLINE).
   Each state is a lit bead rather than a flat disc: the radial gradient puts
   a near-white specular highlight up and to the left and darkens toward the
   lower rim, which is what reads as depth at this size. background-color
   stays set underneath as the flat fallback. */
.status-dot { width: 7px; height: 7px; border-radius: 50%; background-color: var(--text3); flex-shrink: 0; }
.status-dot.live {
  background-color: #2fe36a;
  background-image: radial-gradient(circle at 32% 26%, #e4fff0 0%, #7bf7ab 26%, #2fe36a 55%, #0f9c45 100%);
  animation: pulseGreen 1.25s ease-out infinite;
}
.status-dot.delay {
  background-color: var(--yellow);
  background-image: radial-gradient(circle at 32% 26%, #fffadf 0%, #ffe98c 26%, #f5c518 55%, #9a7a08 100%);
  animation: pulseYellow 1.25s ease-out infinite;
}
.status-dot.down {
  background-color: var(--red);
  background-image: radial-gradient(circle at 32% 26%, #ffe6e6 0%, #ff9d9d 26%, #ef4444 55%, #8f1a1a 100%);
  animation: pulseRed 1s ease-out infinite;
}
@keyframes pulse {
  0%   { box-shadow: 0 0 0 0 rgba(34,197,94,0.45); }
  70%  { box-shadow: 0 0 0 6px rgba(34,197,94,0); }
  100% { box-shadow: 0 0 0 0 rgba(34,197,94,0); }
}
/* Pulse strength sits between where it started (a bare 7px ring, easy to
   miss) and where it went (a 9px ring plus a hard glow at scale 1.18, which
   drew the eye off the price): a soft halo, a 5px ring, and a scale of 1.08. */
@keyframes pulseGreen {
  0%   { box-shadow: 0 0 3px 0.5px rgba(47,227,106,0.7), 0 0 0 0 rgba(47,227,106,0.5); transform: scale(1); }
  70%  { box-shadow: 0 0 5px 1px rgba(47,227,106,0.35), 0 0 0 5px rgba(47,227,106,0); transform: scale(1.08); }
  100% { box-shadow: 0 0 3px 0.5px rgba(47,227,106,0.7), 0 0 0 0 rgba(47,227,106,0); transform: scale(1); }
}
@keyframes pulseYellow {
  0%   { box-shadow: 0 0 3px 0.5px rgba(245,197,24,0.7), 0 0 0 0 rgba(245,197,24,0.5); transform: scale(1); }
  70%  { box-shadow: 0 0 5px 1px rgba(245,197,24,0.35), 0 0 0 5px rgba(245,197,24,0); transform: scale(1.08); }
  100% { box-shadow: 0 0 3px 0.5px rgba(245,197,24,0.7), 0 0 0 0 rgba(245,197,24,0); transform: scale(1); }
}
@keyframes pulseRed {
  0%   { box-shadow: 0 0 3px 0.5px rgba(239,68,68,0.75), 0 0 0 0 rgba(239,68,68,0.55); transform: scale(1); }
  70%  { box-shadow: 0 0 5px 1px rgba(239,68,68,0.4), 0 0 0 5px rgba(239,68,68,0); transform: scale(1.1); }
  100% { box-shadow: 0 0 3px 0.5px rgba(239,68,68,0.75), 0 0 0 0 rgba(239,68,68,0); transform: scale(1); }
}

/* ── big price ── */
.price-flash-wrap { width: 100vw; padding: 8px 0; margin: -8px calc(50% - 50vw) 0; background-color: transparent; }

/* Full-screen camera flash on a big move.
   At rest this element carries NO background color: iOS Safari tints its
   status bar / toolbar by sampling the page, and a lingering colored
   (even fully transparent) overlay leaves that chrome stuck green or red
   long after the flash. The color is set only for the duration of the
   animation and cleared on animationend. */
/* Deliberately inset from the top and bottom of the viewport: iOS Safari
   tints its status bar / toolbar from the pixels the page paints at those
   edges, sampling while the flash is live, so any color there sticks to
   the chrome. Leaving 9% strips untouched keeps the sampled regions the
   page's own black; the remaining 82% is still an unmissable flash. */
.screen-flash { position: fixed; left: 0; right: 0; top: 9%; bottom: 9%; pointer-events: none; z-index: 9999; opacity: 0; background: none; }
.screen-flash.go { animation: screenFlash 0.45s ease-out; }
@keyframes screenFlash {
  0%   { opacity: 0; }
  12%  { opacity: 0.85; }
  100% { opacity: 0; }
}
.price-big { font-size: clamp(46px, 15.5vw, 64px); font-weight: 800; letter-spacing: -1.5px; line-height: 1; text-align: center; color: var(--text1); font-variant-numeric: tabular-nums; transition: font-size 0.35s ease; }
/* During the settlement minute the live BRTI print steps aside: it shrinks to
   half size and the 60-second average takes over as the headline number. */
.price-big.half { font-size: clamp(23px, 7.75vw, 32px); letter-spacing: -0.5px; color: var(--text2); }
.price-big-tag { display: none; font-size: 9px; letter-spacing: 2px; font-weight: 800; color: var(--text3); text-transform: uppercase; text-align: center; margin-top: 3px; }
.price-big.half + .price-big-tag { display: block; }

/* ── settlement-minute 60s average ── */
.minute-avg {
  width: 100vw;
  margin: 4px calc(50% - 50vw) 0;
  padding: 11px 0 10px;
  text-align: center;
  background: var(--yellow);
  display: none;
}
.minute-avg.on { display: block; }
.minute-avg-label { font-size: 11px; letter-spacing: 2.5px; font-weight: 900; text-transform: uppercase; color: rgba(0,0,0,0.72); }
.minute-avg-price { font-size: clamp(46px, 15.5vw, 64px); font-weight: 800; letter-spacing: -1.5px; line-height: 1.05; color: #000; font-variant-numeric: tabular-nums; }
.minute-avg-sub { font-size: 10.5px; font-weight: 700; color: rgba(0,0,0,0.62); font-variant-numeric: tabular-nums; }
.minute-avg.locked .minute-avg-label::after { content: " · final"; }

/* ── settlement-minute capture list ── */
.capture-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 12px 14px; }
.capture-hdr { display: flex; align-items: center; gap: 8px; margin-bottom: 7px; }
.capture-title { font-size: 11px; letter-spacing: 1.5px; color: var(--text3); font-weight: 800; text-transform: uppercase; }
.capture-when { flex: 1; font-size: 10px; color: var(--text3); font-variant-numeric: tabular-nums; }
.capture-export {
  border: 1px solid rgba(255,255,255,0.22); background: rgba(255,255,255,0.09); color: #d6dae1;
  font-size: 10.5px; font-weight: 800; letter-spacing: 0.8px; padding: 4px 12px; border-radius: 6px;
}
.capture-export:disabled { opacity: 0.4; }
.capture-list { max-height: 132px; overflow-y: auto; -webkit-overflow-scrolling: touch; font-variant-numeric: tabular-nums; }
.capture-row { display: flex; align-items: center; gap: 8px; padding: 2.5px 2px; font-size: 12px; border-bottom: 1px solid rgba(255,255,255,0.03); }
.capture-row:last-child { border-bottom: none; }
.capture-sec { width: 62px; flex-shrink: 0; color: var(--text3); }
.capture-idx { width: 34px; flex-shrink: 0; color: var(--text3); font-size: 10.5px; }
.capture-px { flex: 1; text-align: right; font-weight: 700; color: var(--text1); }
.capture-empty { font-size: 11.5px; color: var(--text3); font-style: italic; }

/* ── hero row: delta + countdown ── */
.hero-row { display: flex; align-items: center; justify-content: space-between; padding: 4px 4px 0; }
.price-delta { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 20px; font-size: 13px; font-weight: 700; }
.price-delta.up   { background: var(--green-dim); color: var(--green); }
.price-delta.down { background: var(--red-dim); color: var(--red); }
.price-delta.flat { background: rgba(255,255,255,0.06); color: var(--text2); }
.countdown { font-size: 30px; font-weight: 800; font-variant-numeric: tabular-nums; letter-spacing: -0.5px; padding: 1px 8px; border-radius: 8px; transition: color 0.9s ease-out, background-color 0.9s ease-out; }
/* last ten minutes: invert to black on solid red */
.countdown.urgent { background: var(--red); color: #000; }
.countdown.flashing { animation: countdownFlash 1s step-start infinite; }
@keyframes countdownFlash { 50% { opacity: 0.15; } }

/* ── range buttons ── */
.range-row-sm { display: flex; flex-wrap: wrap; gap: 6px; row-gap: 6px; justify-content: center; }
.range-btn-sm {
  background: var(--panel2);
  border: 1px solid var(--border);
  color: var(--text2);
  font-size: 11px;
  font-weight: 800;
  padding: 4px 11px;
  border-radius: 20px;
  min-width: 28px;
}
.range-btn-sm.active { background: var(--text1); color: #000; border-color: var(--text1); }

/* ── chart ── */
.chart-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 8px 8px 5px; }
.chart-hdr { display: flex; justify-content: space-between; align-items: baseline; padding: 0 4px 4px; font-size: 10px; color: var(--text3); }
.chart-hdr .hi { color: var(--green); font-weight: 700; }
.chart-hdr .lo { color: var(--red); font-weight: 700; }
canvas#chart { width: 100%; height: 158px; display: block; }
.chart-axis { display: flex; justify-content: space-between; padding: 3px 4px 0; font-size: 9.5px; color: var(--text3); }

/* ── trend chips card ── */
.outlook-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 10px 13px; }
.stat-chips { display: flex; gap: 6px; flex-wrap: wrap; }

/* ── momentum (replaces the old probability gauge) ── */
.momentum { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; }
.momentum .m-icons { font-size: 16px; line-height: 1; letter-spacing: 1px; }
.momentum .m-label { font-size: 12.5px; font-weight: 800; color: var(--text2); }
.momentum.up .m-label { color: var(--green); }
.momentum.down .m-label { color: var(--red); }
.momentum.flat .m-label { color: var(--text3); font-weight: 700; }
.momentum-bar { flex: 1; height: 5px; border-radius: 3px; background: rgba(255,255,255,0.06); overflow: hidden; max-width: 90px; }
.momentum-bar > i { display: block; height: 100%; border-radius: 3px; transition: width 0.6s ease; background: var(--text3); }
.momentum.up .momentum-bar > i { background: var(--green); }
.momentum.down .momentum-bar > i { background: var(--red); }
.momentum.tier3 .m-icons { animation: momentumPulse 1s ease-in-out infinite; }
@keyframes momentumPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.65; transform: scale(1.15); } }

/* ── fixed 60-second live pulse chart ── */
.pulse-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 8px 10px 6px; }
.pulse-hdr { display: flex; align-items: center; gap: 6px; font-size: 9.5px; font-weight: 800; letter-spacing: 1px; text-transform: uppercase; color: var(--text3); padding: 0 2px 4px; }
.pulse-hdr .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); animation: pulseDot 1.6s ease-in-out infinite; }
@keyframes pulseDot { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
canvas#chart2m { width: 100%; height: 64px; display: block; }
.chip { font-size: 10px; font-weight: 700; padding: 4px 9px; border-radius: 20px; background: rgba(255,255,255,0.05); color: var(--text2); }
.chip.green { color: var(--green); background: var(--green-dim); }
.chip.red { color: var(--red); background: var(--red-dim); }
.chip.yellow { color: var(--yellow); background: var(--yellow-dim); }
.trend-warmup { font-size: 13px; color: var(--text2); padding: 4px 0; }

/* ── kalshi vs model ── */
.kalshi-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 9px 12px; }
.kalshi-hdr { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 6px; }
.kalshi-title { font-size: 11px; letter-spacing: 1.5px; color: var(--text3); font-weight: 800; text-transform: uppercase; }
.kalshi-close { font-size: 10px; color: var(--text3); }
.kalshi-compare { display: flex; align-items: stretch; gap: 8px; }
.kalshi-cell { flex: 1; background: var(--panel2); border: 1px solid var(--border); border-radius: 10px; padding: 5px 9px; text-align: center; }
.kalshi-cell .lbl { font-size: 9px; letter-spacing: 1px; color: var(--text3); font-weight: 700; text-transform: uppercase; }
.kalshi-cell .val { font-size: 17px; font-weight: 800; margin-top: 1px; font-variant-numeric: tabular-nums; color: var(--text1); }
.kalshi-cell.edge .val.up { color: var(--green); }
.kalshi-cell.edge .val.down { color: var(--red); }
.kalshi-cell.edge .val.flat { color: var(--yellow); }
.kalshi-detail { font-size: 10px; color: var(--text2); margin-top: 6px; text-align: center; }
.kalshi-detail b { color: var(--text1); }
.kalshi-off { font-size: 11.5px; color: var(--text3); font-style: italic; margin-top: 2px; }

/* ── my kalshi portfolio ── */
.portfolio-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 9px 12px; }
.port-row { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-bottom: 1px solid rgba(255,255,255,0.04); font-variant-numeric: tabular-nums; }
.port-row:last-of-type { border-bottom: none; }
.port-side { font-size: 10px; font-weight: 800; letter-spacing: 0.5px; padding: 2px 7px; border-radius: 5px; flex-shrink: 0; }
.port-side.yes { background: var(--green-dim); color: var(--green); }
.port-side.no { background: var(--red-dim); color: var(--red); }
.port-desc { flex: 1; font-size: 12.5px; color: var(--text1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.port-val { font-size: 14px; font-weight: 800; color: var(--text1); text-align: right; }
.port-val span { display: block; font-size: 10px; font-weight: 600; color: var(--text3); }
.port-pnl { font-size: 12.5px; font-weight: 800; text-align: right; min-width: 62px; }
.port-pnl.up { color: var(--green); }
.port-pnl.down { color: var(--red); }
.port-pnl.flat { color: var(--text3); }
.port-actions { display: flex; flex-direction: column; gap: 3px; flex-shrink: 0; margin-left: 7px; }
.port-sell, .port-buy {
  padding: 3px 9px; border-radius: 6px; min-width: 54px; text-align: center;
  font-size: 10.5px; font-weight: 800; letter-spacing: 0.3px;
}
.port-sell { border: 1px solid rgba(245,197,24,0.5); background: rgba(245,197,24,0.12); color: var(--yellow); }
.port-sell.confirm { background: var(--red); border-color: var(--red); color: #fff; }
.port-buy { border: 1px solid rgba(34,197,94,0.5); background: rgba(34,197,94,0.12); color: var(--green); }
.port-buy.confirm { background: var(--green); border-color: var(--green); color: #fff; }
.port-sell:disabled, .port-buy:disabled { opacity: 0.45; }
.port-sell-msg { font-size: 11px; margin-top: 6px; text-align: right; }
.port-sell-msg.ok { color: var(--green); }
.port-sell-msg.err { color: var(--red); }
.port-empty { font-size: 11.5px; color: var(--text3); font-style: italic; }
.port-empty.err { color: var(--yellow); font-style: normal; }
.port-total { display: flex; justify-content: space-between; align-items: center; margin-top: 4px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); font-size: 12px; font-weight: 700; color: var(--text2); }
.port-total span { font-size: 15px; font-weight: 800; font-variant-numeric: tabular-nums; }
.port-total.up span { color: var(--green); }
.port-total.down span { color: var(--red); }
.port-total.flat span { color: var(--text3); }
/* a decided position: won rows carry a green field, lost ones step back */
.port-row.won { background: linear-gradient(90deg, rgba(34,197,94,0.18), rgba(34,197,94,0.02)); border-radius: 8px; }
.port-row.lost { opacity: 0.6; }
.port-badge { font-size: 9.5px; font-weight: 900; letter-spacing: 1px; padding: 3px 8px; border-radius: 5px; text-align: center; }
.port-badge.won { background: var(--green); color: #042a12; }
.port-badge.lost { background: var(--red-dim); color: var(--red); }
.port-badge.settling { background: rgba(245,197,24,0.16); color: var(--yellow); }
.port-prov { font-size: 8.5px; color: var(--text3); text-align: center; letter-spacing: 0.3px; }

.kalshi-trade-btn {
  background: var(--panel2); border: 1px solid rgba(34,197,94,0.5); color: var(--green);
  font-size: 10px; font-weight: 800; padding: 3px 9px; border-radius: 6px; letter-spacing: 0.3px;
}
.kalshi-trade-btn:active { background: var(--panel); }

/* ── new-position sheet (same slide-up pattern used elsewhere) ── */
.trade-sheet { position: fixed; inset: 0; z-index: 70; display: none; }
.trade-sheet.on { display: block; }
.trade-scrim { position: absolute; inset: 0; background: rgba(0,0,0,0.72); backdrop-filter: blur(2px); }
.trade-panel {
  position: absolute; left: 0; right: 0; bottom: 0; top: 60px;
  background: var(--bg); border-top: 1px solid var(--border);
  border-radius: 18px 18px 0 0; overflow: hidden; display: flex; flex-direction: column;
  animation: tradeUp 0.24s cubic-bezier(0.2, 0.8, 0.3, 1);
}
@keyframes tradeUp { from { transform: translateY(26px); opacity: 0; } to { transform: none; opacity: 1; } }
.trade-grip { width: 34px; height: 4px; border-radius: 3px; background: var(--border); margin: 8px auto 0; flex-shrink: 0; }
.trade-close {
  position: absolute; top: 8px; right: 10px; z-index: 2;
  width: 30px; height: 30px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text2);
  font-size: 19px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.trade-close:active { background: var(--panel); color: var(--text1); }
.trade-head { padding: 10px 16px 6px; flex-shrink: 0; }
.trade-title { font-size: 17px; font-weight: 800; padding-right: 30px; }
.trade-sub { font-size: 11.5px; color: var(--text2); margin-top: 2px; }
.trade-list { flex: 1; overflow-y: auto; padding: 4px 16px 10px; }
.trade-row { display: grid; grid-template-columns: 1fr auto auto; gap: 6px; align-items: center; padding: 7px 0; border-bottom: 1px solid var(--border); }
.trade-strike { font-size: 13px; font-weight: 700; color: var(--text1); }
.trade-strike .vol { display: block; font-size: 9.5px; color: var(--text3); font-weight: 500; }
.trade-side-btn { min-width: 62px; padding: 6px 8px; border-radius: 7px; font-size: 12px; font-weight: 800; text-align: center; }
.trade-side-btn.yes { border: 1px solid rgba(34,197,94,0.5); background: rgba(34,197,94,0.12); color: var(--green); }
.trade-side-btn.no { border: 1px solid rgba(239,68,68,0.5); background: rgba(239,68,68,0.12); color: var(--red); }
.trade-side-btn.sel { outline: 2px solid #fff; outline-offset: -1px; }
.trade-side-btn:disabled { opacity: 0.35; }
.trade-empty { text-align: center; color: var(--text3); font-size: 12px; font-style: italic; padding: 20px 0; }
.trade-ticket { flex-shrink: 0; padding: 10px 16px calc(12px + env(safe-area-inset-bottom)); border-top: 1px solid var(--border); background: var(--panel); }
.trade-ticket-row { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; margin-bottom: 8px; color: var(--text2); }
.trade-ticket-row b { color: var(--text1); }
.trade-qty-row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
.trade-qty-row input {
  flex: 1; background: var(--panel2); border: 1px solid var(--border); color: var(--text1);
  border-radius: 8px; padding: 8px 10px; font-size: 15px; font-variant-numeric: tabular-nums;
}
.trade-qty-cost { font-size: 12px; color: var(--text2); white-space: nowrap; }
.trade-confirm-btn {
  display: block; width: 100%; padding: 11px; border-radius: 9px;
  font-size: 14px; font-weight: 800; letter-spacing: 0.3px;
  background: rgba(34,197,94,0.16); color: var(--green); border: 1px solid rgba(34,197,94,0.5);
}
.trade-confirm-btn.no-side { background: rgba(239,68,68,0.16); color: var(--red); border-color: rgba(239,68,68,0.5); }
.trade-confirm-btn.confirm { background: var(--green); color: #000; }
.trade-confirm-btn.no-side.confirm { background: var(--red); color: #fff; }
.trade-confirm-btn:disabled { opacity: 0.4; }
.trade-msg { font-size: 11px; margin-top: 8px; text-align: center; color: var(--text3); min-height: 14px; }
.trade-msg.ok { color: var(--green); }
.trade-msg.err { color: var(--red); }

/* the win announcement — lives outside the positions card so the 1/sec
   rebuild of that card can't restart its animation mid-flight */
.win-toast {
  display: none;
  width: 100vw; margin: 0 calc(50% - 50vw); padding: 11px 14px;
  background: linear-gradient(90deg, #16a34a, #22c55e);
  color: #04220f; text-align: center;
}
.win-toast.on { display: block; animation: winIn 0.45s ease-out, winGlow 1.1s ease-in-out 0.45s 4; }
.win-toast .wt-top { font-size: 11px; font-weight: 900; letter-spacing: 2.5px; text-transform: uppercase; opacity: 0.8; }
.win-toast .wt-amt { font-size: 27px; font-weight: 800; line-height: 1.15; font-variant-numeric: tabular-nums; }
.win-toast .wt-sub { font-size: 10.5px; font-weight: 700; opacity: 0.78; font-variant-numeric: tabular-nums; }
@keyframes winIn { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: none; } }
@keyframes winGlow { 0%, 100% { filter: brightness(1); } 50% { filter: brightness(1.22); } }

/* ── live trades ── */
.trades-card { background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 12px 14px; }
.trades-hdr { display: flex; align-items: center; gap: 6px; font-size: 11px; letter-spacing: 1.5px; color: var(--text3); font-weight: 800; text-transform: uppercase; margin-bottom: 8px; }
.trades-hdr .live-chip { width: 6px; height: 6px; border-radius: 50%; background: var(--green); animation: pulse 1.4s infinite; }
.trades-list { display: flex; flex-direction: column-reverse; height: 168px; overflow: hidden; font-variant-numeric: tabular-nums; }
.trade-row { display: flex; align-items: center; gap: 8px; padding: 3.5px 2px; font-size: 12.5px; border-bottom: 1px solid rgba(255,255,255,0.03); animation: slideIn 0.25s ease-out; }
@keyframes slideIn { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
.trade-time { color: var(--text3); width: 60px; flex-shrink: 0; }
.trade-ex { width: 62px; flex-shrink: 0; font-size: 10px; font-weight: 800; letter-spacing: 0.5px; color: var(--text2); text-transform: uppercase; }
.trade-size { color: var(--text2); flex: 1; text-align: left; font-size: 11.5px; }
.trade-price { font-weight: 700; }
.trade-price.up { color: var(--green); }
.trade-price.down { color: var(--red); }
.trade-price.flat { color: var(--text1); }

/* ── flight search ── */
.jump-flights {
  position: absolute; right: 0; top: 50%; transform: translateY(-50%);
  width: 26px; height: 26px; border-radius: 8px;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text2);
  font-size: 13px; line-height: 1; display: flex; align-items: center; justify-content: center;
}
.jump-flights:active { background: var(--panel); color: var(--text1); }
.jump-trains { right: 32px; }
.rundown-btn { right: 64px; }
.transcribe-btn { right: 96px; }
.settings-btn { right: 128px; }
.backup-ticker-btn { right: 160px; }
.lga-btn { right: 192px; }
.stealth-btn { right: 224px; font-size: 14px; }


/* ── passcode ──
   A privacy screen, not access control: it keeps the dashboard off the glass
   when someone else is holding the phone. The data behind it is still served
   by the same open endpoints. */
/* shown at first paint, removed once unlocked — the other way round would
   flash the dashboard before the script ran */
.pin { position: fixed; inset: 0; z-index: 200; background: var(--bg);
  display: flex; align-items: center; justify-content: center; }
.pin.off { display: none; }
.pin-inner { width: 100%; max-width: 300px; padding: 0 20px calc(20px + env(safe-area-inset-bottom)); }
.pin-title { text-align: center; font-size: 13px; letter-spacing: 0.6px; color: var(--text2); margin-bottom: 18px; }
.pin-dots { display: flex; gap: 16px; justify-content: center; margin-bottom: 34px; }
.pin-dots i {
  width: 11px; height: 11px; border-radius: 50%;
  border: 1px solid var(--text3); background: transparent; transition: background 0.12s, border-color 0.12s;
}
.pin-dots i.on { background: var(--text1); border-color: var(--text1); }
.pin.bad .pin-dots { animation: pinShake 0.4s; }
.pin.bad .pin-dots i { border-color: var(--red); background: var(--red); }
@keyframes pinShake {
  0%,100% { transform: none; } 20% { transform: translateX(-9px); }
  40% { transform: translateX(9px); } 60% { transform: translateX(-6px); } 80% { transform: translateX(6px); }
}
.pin-pad { display: grid; grid-template-columns: repeat(3, 1fr); gap: 15px; justify-items: center; }
.pin-key {
  width: 72px; height: 72px; border-radius: 50%;
  border: 1px solid var(--border); background: var(--panel2); color: var(--text1);
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px;
  -webkit-tap-highlight-color: transparent;
}
.pin-key:active { background: var(--panel); }
.pin-key .n { font-size: 27px; font-weight: 400; line-height: 1; }
.pin-key .l { font-size: 9px; font-weight: 700; letter-spacing: 1.6px; color: var(--text3); height: 10px; }
.pin-key.blank { border: 0; background: none; }
.pin-key.act { border: 0; background: none; }
.pin-key.act .n { font-size: 14px; color: var(--text2); font-weight: 600; letter-spacing: 0.4px; }

/* ── stealth ──
   A decoy front page over the whole screen with the real numbers reduced to a
   ticker strip along the bottom, where a page like this would carry one. */
.stealth { position: fixed; inset: 0; z-index: 150; background: #f6f4ef; display: none; }
.stealth.on { display: block; }
.dk {
  position: absolute; inset: 0; overflow-y: auto; -webkit-overflow-scrolling: touch;
  padding: calc(8px + env(safe-area-inset-top)) 16px 74px;
  background: #f6f4ef; color: #14110c;
  font-family: Georgia, "Times New Roman", serif;
}
.dk-rail { display: flex; gap: 14px; overflow-x: auto; font-family: -apple-system, sans-serif;
  font-size: 9.5px; letter-spacing: 0.4px; color: #6b6559; padding-bottom: 7px; border-bottom: 1px solid #d9d3c6; }
.dk-rail > span { white-space: nowrap; flex: 0 0 auto; }
.dk-rail::-webkit-scrollbar { display: none; }
.dk-rail b { color: #14110c; font-weight: 700; }
.dk-rail .up { color: #0a7a35; } .dk-rail .dn { color: #b3261e; }
.dk-mast { text-align: center; font-size: 33px; font-weight: 700; letter-spacing: -0.5px; margin: 13px 0 3px; }
.dk-sub { text-align: center; font-family: -apple-system, sans-serif; font-size: 9px; letter-spacing: 1.6px;
  text-transform: uppercase; color: #6b6559; border-bottom: 2px solid #14110c; padding-bottom: 9px; }
.dk-lead { padding: 15px 0 14px; border-bottom: 1px solid #d9d3c6; }
.dk-photo { width: 100%; height: 176px; border-radius: 2px; margin-bottom: 11px; }
.dk-lead h1 { font-size: 27px; line-height: 1.16; font-weight: 700; letter-spacing: -0.4px; }
.dk-dek { font-size: 14px; line-height: 1.5; color: #4a4438; margin-top: 7px; }
.dk-by { font-family: -apple-system, sans-serif; font-size: 8.5px; letter-spacing: 1.4px;
  text-transform: uppercase; color: #8a8375; margin-top: 9px; }
.dk-sec { font-family: -apple-system, sans-serif; font-size: 9.5px; font-weight: 800; letter-spacing: 2px;
  text-transform: uppercase; color: #b3261e; margin: 19px 0 9px; }
.dk-item { display: flex; gap: 12px; padding: 12px 0; border-bottom: 1px solid #e4dfd3; }
.dk-item .tx { flex: 1; min-width: 0; }
.dk-item h2 { font-size: 16.5px; line-height: 1.25; font-weight: 700; }
.dk-item p { font-size: 12.5px; line-height: 1.45; color: #4a4438; margin-top: 4px; }
.dk-item .th { width: 74px; height: 60px; border-radius: 2px; flex-shrink: 0; }
.dk-quote { border-left: 3px solid #14110c; padding: 3px 0 3px 13px; margin: 17px 0; font-size: 17px; line-height: 1.35; font-style: italic; }
.dk-tbl { width: 100%; border-collapse: collapse; font-family: -apple-system, sans-serif; font-size: 11.5px; }
.dk-tbl th { text-align: left; font-size: 8.5px; letter-spacing: 1.2px; text-transform: uppercase;
  color: #8a8375; border-bottom: 1px solid #14110c; padding: 5px 0; }
.dk-tbl td { padding: 6px 0; border-bottom: 1px solid #e4dfd3; font-variant-numeric: tabular-nums; }
.dk-tbl td.r { text-align: right; }
.dk-tbl .up { color: #0a7a35; } .dk-tbl .dn { color: #b3261e; }
.dk-end { text-align: center; font-family: -apple-system, sans-serif; font-size: 9px; letter-spacing: 1.5px;
  text-transform: uppercase; color: #8a8375; padding: 26px 0 8px; }

.st-hud {
  position: absolute; left: 0; right: 0; bottom: 0; z-index: 2;
  display: flex; align-items: center; gap: 9px;
  padding: 6px 13px calc(6px + env(safe-area-inset-bottom));
  background: #14110c; color: #cfc9bb;
  font-family: -apple-system, sans-serif; font-size: 10px; font-variant-numeric: tabular-nums;
  overflow-x: auto; white-space: nowrap; -webkit-tap-highlight-color: transparent;
  /* iOS answers a long press on text with the selection loupe and a
     pointercancel, which would kill the hold before it ever completed —
     leaving no way out of stealth on an actual phone. */
  -webkit-touch-callout: none; -webkit-user-select: none; user-select: none;
  touch-action: manipulation;
}
.st-hud::-webkit-scrollbar { display: none; }
.st-hud .px { font-weight: 800; color: #fff; font-size: 11px; }
.st-hud .tr { font-weight: 700; }
.st-hud .tr.up { color: #4ade80; } .st-hud .tr.dn { color: #f87171; } .st-hud .tr.fl { color: #8a8375; }
.st-hud .sep { color: #4a4438; }
.st-hud .pos { color: #cfc9bb; }
.st-hud .gain { font-weight: 700; } .st-hud .gain.up { color: #4ade80; } .st-hud .gain.dn { color: #f87171; }
.st-hud .tot { margin-left: auto; padding-left: 10px; font-weight: 800; }
.st-hud .tot.up { color: #4ade80; } .st-hud .tot.dn { color: #f87171; }

/* ── footer ── */
.footer { display: flex; flex-direction: column; gap: 2px; padding: 4px 4px 0; font-size: 10.5px; color: var(--text3); }
.footer-row { display: flex; justify-content: space-between; align-items: baseline; }
.footer-brand { font-weight: 800; letter-spacing: 1.5px; color: var(--text2); }
.footer-note { font-size: 9.5px; color: var(--text3); opacity: 0.75; }
.footer a { color: var(--text3); text-decoration: none; }

</style>
</head>
<body>

<div class="pin" id="pinGate">
  <div class="pin-inner">
    <div class="pin-title">Enter Passcode</div>
    <div class="pin-dots" id="pinDots"><i></i><i></i><i></i><i></i></div>
    <div class="pin-pad" id="pinPad"></div>
  </div>
</div>
<script>
  // synchronous, and before the dashboard markup is parsed: an already
  // unlocked session must never see the keypad flash past
  try { if (sessionStorage.getItem("btcUnlocked") === "1") document.getElementById("pinGate").classList.add("off"); } catch (e) {}
</script>

<div class="stealth" id="stealth">
  <div class="dk" id="decoy"></div>
  <div class="st-hud" id="stHud"></div>
</div>

<div class="screen-flash" id="screenFlash"></div>
<div id="app">

  <div class="brand-row" style="position:relative">
    <span class="brand-text">CF Benchmark BRTI</span>
    <span class="brand-sep">|</span>
    <span class="status-dot" id="statusDot"></span>
    <span class="status-word" id="statusWord">LIVE</span>
    <a class="jump-flights jump-trains" href="/trains" aria-label="Open trains page" title="Trains">&#128646;</a>
    <a class="jump-flights" href="/travel" aria-label="Open travel page" title="Flights &amp; hotels">&#9992;</a>
    <a class="jump-flights rundown-btn" href="/rundown" aria-label="Open rundown builder" title="Rundown">&#128203;</a>
    <a class="jump-flights transcribe-btn" href="/transcribe" aria-label="Open video transcription" title="Transcribe">&#127908;</a>
    <a class="jump-flights settings-btn" href="/settings" aria-label="Open settings" title="Settings">&#9881;&#65039;</a>
    <a class="jump-flights backup-ticker-btn" href="https://claude-bitcoin-price-ticker.hiner-resume.pages.dev/btc-backup-ticker" target="_blank" rel="noopener" aria-label="Open backup price ticker" title="Backup ticker (works even if this server is down)">&#x1F6DF;</a>
    <a class="jump-flights lga-btn" href="/lilports" aria-label="Open LILPORTS" title="LILPORTS">&#x1F6E9;&#65039;</a>
    <button class="jump-flights stealth-btn" id="stealthBtn" aria-label="Stealth mode">&#9680;</button>
  </div>

  <div class="price-flash-wrap" id="priceFlashWrap">
    <div class="price-big" id="bigPrice">—</div>
    <div class="price-big-tag">BRTI Live</div>
  </div>

  <div class="minute-avg" id="minuteAvg">
    <div class="minute-avg-label" id="minuteAvgLabel">60 Second Avg</div>
    <div class="minute-avg-price" id="minuteAvgPrice">—</div>
    <div class="minute-avg-sub" id="minuteAvgSub">&nbsp;</div>
  </div>

  <div class="hero-row">
    <div class="price-delta flat" id="priceDelta">— %</div>
    <div class="countdown" id="countdown">60:00</div>
  </div>

  <div class="outlook-card" id="outlookCard">
    <div id="outlookBody"><div class="trend-warmup">Gathering data for a projection…</div></div>
  </div>

  <div class="pulse-card">
    <div class="pulse-hdr"><span class="dot"></span>Live</div>
    <canvas id="chart2m"></canvas>
  </div>

  <div class="range-row-sm">
    <button class="range-btn-sm" data-range="5m">5m</button>
    <button class="range-btn-sm active" data-range="1h">1h</button>
    <button class="range-btn-sm" data-range="3h">3h</button>
    <button class="range-btn-sm" data-range="6h">6h</button>
    <button class="range-btn-sm" data-range="12h">12h</button>
    <button class="range-btn-sm" data-range="24h">24h</button>
    <button class="range-btn-sm" data-range="3d">3d</button>
    <button class="range-btn-sm" data-range="7d">7d</button>
  </div>

  <div class="chart-card">
    <div class="chart-hdr">
      <span>High <b class="hi" id="rangeHigh">—</b></span>
      <span>Low <b class="lo" id="rangeLow">—</b></span>
    </div>
    <canvas id="chart"></canvas>
    <div class="chart-axis"><span id="axisStart">—</span><span id="axisEnd">now</span></div>
  </div>

  <div class="kalshi-card" id="kalshiCard"></div>

  <div class="win-toast" id="winToast"></div>

  <div class="portfolio-card" id="portfolioCard" style="display:none"></div>

  <div class="trade-sheet" id="tradeSheet" role="dialog" aria-modal="true" aria-label="New Kalshi position">
    <div class="trade-scrim" id="tradeScrim"></div>
    <div class="trade-panel">
      <div class="trade-grip"></div>
      <button class="trade-close" id="tradeClose" aria-label="Close">&times;</button>
      <div class="trade-head">
        <div class="trade-title">New Position</div>
        <div class="trade-sub" id="tradeSub">&mdash;</div>
      </div>
      <div class="trade-list" id="tradeList"><div class="trade-empty">Loading strikes&hellip;</div></div>
      <div class="trade-ticket" id="tradeTicket" style="display:none;">
        <div class="trade-ticket-row"><span id="tradeTicketDesc">&mdash;</span><b id="tradeTicketPrice">&mdash;</b></div>
        <div class="trade-qty-row">
          <input type="number" id="tradeQty" min="1" step="1" inputmode="numeric" placeholder="Contracts">
          <span class="trade-qty-cost" id="tradeQtyCost"></span>
        </div>
        <button class="trade-confirm-btn" id="tradeConfirmBtn" disabled>Pick a side</button>
        <div class="trade-msg" id="tradeMsg"></div>
      </div>
    </div>
  </div>

  <div class="trades-card">
    <div class="trades-hdr"><span class="live-chip"></span>Live Trade Feed</div>
    <div class="trades-list" id="tradesList"></div>
  </div>

  <div class="capture-card">
    <div class="capture-hdr">
      <span class="capture-title">60s Capture</span>
      <span class="capture-when" id="captureWhen">—</span>
      <button class="capture-export" id="captureExport" disabled>EXPORT</button>
    </div>
    <div class="capture-list" id="captureList">
      <div class="capture-empty">Fills each hour from :59:00 to :59:59</div>
    </div>
  </div>


  <div class="footer">
    <div class="footer-row">
      <span class="footer-brand">HINER.NYC</span>
      <span id="lastUpdated">—</span>
    </div>
    <div class="footer-note">No claims made to accuracy or timeliness of market data</div>
  </div>

</div>

<script>
(function () {
  "use strict";

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  var state = {
    range: "1h",
    history: [],
    live: { coinbase: null, bitstamp: null },
    rangeStartAvg: null,
    connCoinbase: false,
    connBitstamp: false,
    high24: null,
    low24: null,
    lastMsgAt: 0,
    lastSnapshotAvg: null,
    brti: null,
    brtiSeenAt: 0, // local arrival time of the newest BRTI print
    trend: null,     // { dir, minutes } — how long the price has run this way
    portfolio: null, // last portfolio payload, for the stealth readout
  };

  var BIG_MOVE_THRESHOLD = 10; // dollars of blended-price change within one snapshot tick (~1s)
  var flashTimeout = null;
  var screenFlashReset = null;
  // iOS Safari tints its status bar / toolbar from the page's edge colors.
  // A full-viewport colored overlay gets sampled, and the tint stays stuck
  // after the flash unless the color is removed and Safari is nudged to
  // re-evaluate (toggling theme-color forces that).
  var themeMeta = document.querySelector('meta[name="theme-color"]');
  function resetChromeTint() {
    var screen = document.getElementById("screenFlash");
    screen.classList.remove("go");
    screen.style.background = "none";
    if (themeMeta) {
      themeMeta.setAttribute("content", "#000001");
      requestAnimationFrame(function () { themeMeta.setAttribute("content", "#000000"); });
    }
  }

  function triggerBigMoveFlash(direction) {
    // Full-screen camera flash at the moment of the move.
    // iOS Safari tints its status bar / toolbar by sampling the pixels the
    // page paints at the very top and bottom of the viewport, and it does
    // that sampling WHILE the flash is on screen — so clearing the color
    // afterwards came too late and the chrome stayed green. Paint the color
    // as a gradient that stays fully transparent in the top and bottom
    // strips: the middle ~86% still reads as a full-screen flash, but the
    // edges Safari samples never stop being the page's black background.
    var screen = document.getElementById("screenFlash");
    screen.style.background = direction === "up" ? "#00c800" : "#ff0000";
    screen.classList.remove("go");
    void screen.offsetWidth; // restart the animation even mid-run
    screen.classList.add("go");
    // clear the color as soon as the flash is done; the timeout is a
    // belt-and-braces path for when animationend never fires (e.g. the tab
    // was backgrounded mid-animation)
    clearTimeout(screenFlashReset);
    screenFlashReset = setTimeout(resetChromeTint, 700);

    // then the held background bar behind the price, as before
    var wrap = document.getElementById("priceFlashWrap");
    if (flashTimeout) clearTimeout(flashTimeout);
    wrap.style.transition = "background-color 0.15s ease-in";
    wrap.style.backgroundColor = direction === "up" ? "rgba(0,200,0,0.6)" : "rgba(255,0,0,0.6)";
    flashTimeout = setTimeout(function () {
      wrap.style.transition = "background-color 0.6s ease-out";
      wrap.style.backgroundColor = "transparent";
      flashTimeout = null;
    }, 10000);
  }

  document.getElementById("screenFlash").addEventListener("animationend", resetChromeTint);
  // if the tab was backgrounded mid-flash the animation never finishes;
  // clear any leftover color the moment it comes back
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) resetChromeTint();
  });

  function checkBigMove(avg) {
    if (avg == null) return;
    if (state.lastSnapshotAvg != null) {
      var delta = avg - state.lastSnapshotAvg;
      if (Math.abs(delta) >= BIG_MOVE_THRESHOLD) triggerBigMoveFlash(delta > 0 ? "up" : "down");
    }
    state.lastSnapshotAvg = avg;
  }

  var fmtUSD = function (n) {
    if (n == null || !isFinite(n)) return "—";
    return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  var fmtUSDShort = function (n) {
    if (n == null || !isFinite(n)) return "—";
    return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  var fmtPct = function (n) {
    if (n == null || !isFinite(n)) return "—";
    var sign = n > 0 ? "+" : "";
    return sign + n.toFixed(2) + "%";
  };
  // ---------- headline price ----------

  // Mirrors the server's staleness weighting. The decay itself is computed
  // server-side and arrives with each snapshot; a trade from an exchange
  // proves that feed is live again, so it resets to full weight here
  // without waiting for the next snapshot.
  function recomputeAverage() {
    var c = state.live.coinbase, b = state.live.bitstamp;
    var wc = c == null ? 0 : (state.wCoinbase != null ? state.wCoinbase : 1);
    var wb = b == null ? 0 : (state.wBitstamp != null ? state.wBitstamp : 1);
    var total = wc + wb;
    if (total > 0) return ((c || 0) * wc + (b || 0) * wb) / total;
    if (c != null) return c;
    if (b != null) return b;
    return null;
  }

  // BRTI — CF Benchmarks' Bitcoin Real Time Index — is the only price that
  // matters here: it is the index Kalshi settles these markets on. Coinbase
  // and Bitstamp still run behind the scenes (they drive the chart history,
  // the big-move flash and the trade feed) but they are no longer shown as
  // prices of their own.
  function headlinePrice() {
    var b = state.brti;
    // Only stand in the blend when BRTI isn't configured at all. With it
    // configured, the header says CF BENCHMARK BRTI — printing a
    // Coinbase/Bitstamp number under that label would be a lie, so show
    // nothing and let the light say DELAY or OFFLINE.
    if (!b || !b.enabled) return recomputeAverage();
    return b.value;
  }

  // How long since the last BRTI print actually reached this browser. Measured
  // against local arrival time rather than the server's own timestamp so a
  // clock difference between the Mac and the phone can't fake a delay — and so
  // a dead socket (no snapshots at all) reads as delayed too.
  var BRTI_DELAY_MS = 4000, BRTI_OFFLINE_MS = 15000;
  function brtiHealth() {
    var b = state.brti;
    if (!b || !b.enabled) {
      // fall back to the exchange feeds, which are what's driving the price
      if (state.connCoinbase && state.connBitstamp) return "live";
      return (state.connCoinbase || state.connBitstamp) ? "delay" : "down";
    }
    if (!b.connected || b.value == null) return "down";
    if (!state.brtiSeenAt) return "down";
    var age = Date.now() - state.brtiSeenAt;
    if (age > BRTI_OFFLINE_MS) return "down";
    if (age > BRTI_DELAY_MS) return "delay";
    return "live";
  }

  function refreshHeaderAndRows() {
    paintHud();
    var px = headlinePrice();
    var deltaEl = document.getElementById("priceDelta");

    // fmtUSD renders null as an em dash: when the benchmark has no price to
    // report, say so. Leaving the last number up while the light goes red
    // reads as a live quote, which is the one thing it isn't.
    document.getElementById("bigPrice").textContent = fmtUSD(px);

    if (state.rangeStartAvg && px != null) {
      var pct = ((px - state.rangeStartAvg) / state.rangeStartAvg) * 100;
      var cls = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
      var arrow = pct > 0 ? "\\u25B2" : pct < 0 ? "\\u25BC" : "\\u2013";
      deltaEl.className = "price-delta " + cls;
      deltaEl.textContent = arrow + " " + fmtPct(pct) + " (" + state.range.toUpperCase() + ")";
    } else if (px == null) {
      deltaEl.className = "price-delta flat";
      deltaEl.textContent = "\\u2013 (" + state.range.toUpperCase() + ")";
    }
  }

  function updateStatus() {
    var dot = document.getElementById("statusDot");
    var word = document.getElementById("statusWord");
    var h = brtiHealth();
    dot.className = "status-dot " + h;
    if (h === "live") { word.className = "status-word"; word.textContent = "LIVE"; }
    else if (h === "delay") { word.className = "status-word delay"; word.textContent = "DELAY"; }
    else { word.className = "status-word down"; word.textContent = "OFFLINE"; }
  }
  // the dot has to be able to go yellow/red on its own — nothing arriving is
  // exactly the condition it reports, so it can't wait for a message to redraw
  setInterval(updateStatus, 1000);

  function tickLastUpdated() {
    if (!state.lastMsgAt) return;
    var secs = Math.round((Date.now() - state.lastMsgAt) / 1000);
    document.getElementById("lastUpdated").textContent = secs <= 1 ? "updated just now" : "updated " + secs + "s ago";
  }
  setInterval(tickLastUpdated, 1000);

  // ---------- countdown to top of hour ----------

  function countdownColor(remainingSec) {
    // The clock's yellow is its own, deliberately hotter than the --yellow
    // used elsewhere on the page (245,197,24 — that one is a marigold). This
    // is a neon: near-full red and green, almost no blue, so it reads
    // electric against black rather than amber.
    var WHITE = [255, 255, 255], YELLOW = [255, 245, 40], ORANGE = [249, 115, 22], RED = [239, 68, 68];
    function lerp(a, b, t) { return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); }); }
    function rgb(c) { return "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")"; }
    // 30:00 white -> neon, and the neon HOLDS all the way to 20:00. The slide
    // then runs 20:00 -> 10:00, through orange at the midpoint, arriving at
    // full red exactly at 10:00 — where the clock inverts to black-on-red.
    if (remainingSec >= 1800) return rgb(WHITE);
    if (remainingSec >= 1200) return rgb(YELLOW);
    if (remainingSec >= 900) return rgb(lerp(YELLOW, ORANGE, (1200 - remainingSec) / 300));
    if (remainingSec >= 600) return rgb(lerp(ORANGE, RED, (900 - remainingSec) / 300));
    return rgb(RED);
  }

  function updateCountdown() {
    var now = new Date();
    var secsPastHour = now.getMinutes() * 60 + now.getSeconds();
    var remaining = 3600 - secsPastHour;
    if (remaining <= 0) remaining += 3600;
    var m = Math.floor(remaining / 60), s = remaining % 60;
    var el = document.getElementById("countdown");
    el.textContent = m + ":" + String(s).padStart(2, "0");
    // Under 10:00 the clock inverts — black numerals on a solid red field —
    // so the color is carried by the background and the text must not also be
    // painted red on top of it.
    var urgent = remaining <= 600;
    el.classList.toggle("urgent", urgent);
    el.style.color = urgent ? "" : countdownColor(remaining);
    el.classList.toggle("flashing", remaining <= 300);
  }
  setInterval(updateCountdown, 1000);
  updateCountdown();

  // ---------- the settlement minute ----------
  // Kalshi settles on "the simple average of the sixty seconds of BRTI before
  // {hour}". So from HH:59:00 to HH:59:59 the page changes shape: the live
  // BRTI print shrinks to half size and the running 60-second average takes
  // over as the headline number on a yellow field. At HH:59:59 the last sample
  // lands, the average freezes exactly where it is, holds for 30 seconds, and
  // then the page goes back to the live price.
  //
  // Every one of those sixty prints is also kept in a scrollable list below
  // the trade feed and stays there until the next hour replaces it.

  var HOLD_MS = 30000;
  var CAPTURE_KEY = "brtiCapture";

  var settle = {
    phase: "idle",   // idle | collecting | frozen
    hourKey: null,   // ISO hour this capture settles into
    hourLabel: null,
    samples: [],     // [{ t: epochMs, px: number }]
    sum: 0,
    lastSec: null,   // epoch-second of the most recent capture, so one per second
    frozenUntil: 0,
    frozenAvg: null,
  };

  var elMinuteAvg = document.getElementById("minuteAvg");
  var elMinuteAvgPrice = document.getElementById("minuteAvgPrice");
  var elMinuteAvgSub = document.getElementById("minuteAvgSub");
  var elBigPrice = document.getElementById("bigPrice");
  var elCaptureList = document.getElementById("captureList");
  var elCaptureWhen = document.getElementById("captureWhen");
  var elCaptureExport = document.getElementById("captureExport");

  function hhmmss(t) {
    return new Date(t).toLocaleTimeString([], { hour12: false });
  }

  function settleShow(on, locked) {
    elMinuteAvg.classList.toggle("on", on);
    elMinuteAvg.classList.toggle("locked", !!locked);
    elBigPrice.classList.toggle("half", on);
  }

  function settleAvg() {
    return settle.samples.length ? settle.sum / settle.samples.length : null;
  }

  function settleStart(now) {
    // the hour this minute settles INTO — :59 belongs to the next hour's close
    var close = new Date(now.getTime());
    close.setMinutes(0, 0, 0);
    close.setHours(close.getHours() + 1);
    settle.phase = "collecting";
    settle.hourKey = close.toISOString();
    settle.hourLabel = close.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    settle.samples = [];
    settle.sum = 0;
    settle.lastSec = null;
    settle.frozenAvg = null;
    renderCapture();
    settleShow(true, false);
  }

  function settleCapture(now, px) {
    if (px == null || !isFinite(px)) return;
    var sec = Math.floor(now.getTime() / 1000);
    if (settle.lastSec === sec) return; // exactly one print per second
    settle.lastSec = sec;
    settle.samples.push({ t: now.getTime(), px: px });
    settle.sum += px;
    appendCaptureRow(settle.samples.length - 1);
    saveCapture();
  }

  function settleFreeze() {
    settle.phase = "frozen";
    settle.frozenAvg = settleAvg();
    settle.frozenUntil = Date.now() + HOLD_MS;
    saveCapture();
  }

  function renderMinuteAvg() {
    var avg = settle.phase === "frozen" ? settle.frozenAvg : settleAvg();
    elMinuteAvgPrice.textContent = fmtUSD(avg);
    var n = settle.samples.length;
    var sub = n + "/60";
    if (settle.hourLabel) sub += " \\u00b7 settles " + settle.hourLabel;
    // CF publishes its own trailing-60s figure; show it alongside ours as a
    // cross-check rather than swapping the headline number mid-minute
    var b = state.brti;
    if (b && b.avg60 != null) sub += " \\u00b7 CF " + fmtUSDShort(b.avg60);
    elMinuteAvgSub.textContent = sub;
  }

  var freezeTimer = null;
  var FREEZE_GRACE_MS = 500; // let the true final print of the window land

  function updateSettleMinute() {
    var now = new Date();
    var min = now.getMinutes();
    var sec = now.getSeconds();

    if (min === 59 && settle.phase === "idle") settleStart(now);

    if (settle.phase === "collecting") {
      if (min === 59) {
        // When BRTI is live, applyBrti() captures on genuine print arrival —
        // event-driven, so it can't alias a stale value or miss an off-beat
        // print. This poll only captures as a fallback when BRTI isn't
        // configured, in which case there's no print event to hook.
        var b = state.brti;
        if (!b || !b.enabled) settleCapture(now, headlinePrice());
        renderMinuteAvg();
        // The wall clock ticking over to :59:59 doesn't mean the 60th real
        // BRTI print has landed yet — it can arrive a beat later, same as
        // any other second in the window. Give it a short grace period
        // before locking the average, instead of freezing on 59 samples.
        if (sec === 59 && !freezeTimer) {
          freezeTimer = setTimeout(function () {
            freezeTimer = null;
            settleFreeze();
            renderMinuteAvg();
            settleShow(true, true);
          }, FREEZE_GRACE_MS);
        }
      } else {
        // the tab was backgrounded or the clock jumped straight past :59:59 —
        // close the window out rather than leaving it collecting forever
        if (freezeTimer) { clearTimeout(freezeTimer); freezeTimer = null; }
        settleFreeze();
        renderMinuteAvg();
        settleShow(true, true);
      }
    } else if (settle.phase === "frozen") {
      if (Date.now() >= settle.frozenUntil) {
        settle.phase = "idle";
        settleShow(false, false);
      }
    }
  }
  setInterval(updateSettleMinute, 250); // sub-second so :59:59 is never missed
  updateSettleMinute();

  // ---------- the captured 60 prints ----------

  function captureRowHTML(i) {
    var s = settle.samples[i];
    return '<div class="capture-row">' +
      '<span class="capture-idx">' + (i + 1) + "</span>" +
      '<span class="capture-sec">' + hhmmss(s.t) + "</span>" +
      '<span class="capture-px">' + fmtUSDShort(s.px) + "</span>" +
      "</div>";
  }

  function appendCaptureRow(i) {
    if (i === 0) elCaptureList.innerHTML = "";
    elCaptureList.insertAdjacentHTML("beforeend", captureRowHTML(i));
    elCaptureList.scrollTop = elCaptureList.scrollHeight;
    elCaptureWhen.textContent = settle.hourLabel ? "settles " + settle.hourLabel : "";
    elCaptureExport.disabled = false;
  }

  function renderCapture() {
    if (!settle.samples.length) {
      elCaptureList.innerHTML = '<div class="capture-empty">Fills each hour from :59:00 to :59:59</div>';
      elCaptureWhen.textContent = settle.hourLabel ? "settles " + settle.hourLabel : "\\u2014";
      elCaptureExport.disabled = true;
      return;
    }
    var html = "";
    for (var i = 0; i < settle.samples.length; i++) html += captureRowHTML(i);
    elCaptureList.innerHTML = html;
    elCaptureList.scrollTop = elCaptureList.scrollHeight;
    elCaptureWhen.textContent = settle.hourLabel ? "settles " + settle.hourLabel : "";
    elCaptureExport.disabled = false;
  }

  // Survive a reload: the list is meant to stay put for the whole hour, and a
  // refresh in the middle of one shouldn't throw the sixty prints away.
  function saveCapture() {
    try {
      localStorage.setItem(CAPTURE_KEY, JSON.stringify({
        hourKey: settle.hourKey,
        hourLabel: settle.hourLabel,
        samples: settle.samples,
      }));
    } catch (e) {}
  }

  function loadCapture() {
    var raw;
    try { raw = localStorage.getItem(CAPTURE_KEY); } catch (e) { return; }
    if (!raw) return;
    var saved;
    try { saved = JSON.parse(raw); } catch (e) { return; }
    if (!saved || !Array.isArray(saved.samples) || !saved.samples.length) return;
    // drop it once its hour is more than an hour behind us — it has been
    // superseded even if this tab was closed when that happened
    var closeMs = Date.parse(saved.hourKey);
    if (isFinite(closeMs) && Date.now() - closeMs > 3600000) {
      try { localStorage.removeItem(CAPTURE_KEY); } catch (e) {}
      return;
    }
    settle.hourKey = saved.hourKey;
    settle.hourLabel = saved.hourLabel;
    settle.samples = saved.samples;
    settle.sum = saved.samples.reduce(function (a, s) { return a + s.px; }, 0);
    renderCapture();
  }
  loadCapture();

  function nycStamp(t) {
    return new Date(t).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false }) + " ET";
  }

  function captureCSV() {
    var now = new Date();
    var finalAvg = settle.samples.length ? settle.sum / settle.samples.length : null;
    // A metadata block ahead of the table — spreadsheet apps tolerate the
    // ragged row lengths fine (extra columns just read blank), and it turns
    // a bare number grid into something that reads as a real report: what
    // this is, when it was pulled, and the one number (the settlement
    // average) that actually mattered, without having to open the file and
    // hunt for the last row.
    var meta = [
      "BTC/USD BRTI \\u2014 60-Second Settlement Capture",
      "Source,CF Benchmarks BRTI (the price Kalshi settles its hourly BTC markets on)",
      "Settlement hour," + (settle.hourLabel || settle.hourKey || ""),
      "Generated (UTC)," + now.toISOString(),
      "Generated (NYC)," + now.toLocaleString("en-US", { timeZone: "America/New_York" }) + " ET",
      "Samples," + settle.samples.length,
      finalAvg != null ? "Settlement average,$" + finalAvg.toFixed(4) : "Settlement average,(incomplete)",
      "",
    ];
    var rows = meta.concat(["second,timestamp_utc,timestamp_nyc,brti_price,running_avg"]);
    var sum = 0;
    for (var i = 0; i < settle.samples.length; i++) {
      var s = settle.samples[i];
      sum += s.px;
      rows.push([
        i + 1,
        new Date(s.t).toISOString(),
        nycStamp(s.t),
        s.px.toFixed(2),
        (sum / (i + 1)).toFixed(4),
      ].join(","));
    }
    // the last row's running_avg IS the 60-second settlement average, so the
    // file needs no separate summary line to carry it
    return rows.join("\\n") + "\\n";
  }

  elCaptureExport.addEventListener("click", function () {
    if (!settle.samples.length) return;
    var blob = new Blob([captureCSV()], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = "brti-60s-" + (settle.hourKey || "capture").replace(/[:.]/g, "-") + ".csv";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });

  // ---------- chart ----------

  var canvas = document.getElementById("chart");
  var ctx = canvas.getContext("2d");

  function resizeCanvas() {
    var dpr = window.devicePixelRatio || 1;
    var rect = canvas.getBoundingClientRect();
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // Y-axis gridlines only ever land on $50 or $100 increments — never a
  // fraction of the visible range, never any other denomination. Thin them
  // out (keeping the same $50/$100 grid, just skipping some) rather than
  // switching denomination when a wide range would otherwise pack in dozens.
  function niceTicks(min, max) {
    var range = max - min;
    if (!isFinite(range) || range <= 0) return [Math.round(min)];
    var step = range / 50 > 6 ? 100 : 50;
    var start = Math.ceil(min / step) * step;
    var ticks = [];
    for (var v = start; v <= max + step * 1e-6; v += step) ticks.push(Math.round(v));
    if (!ticks.length) ticks.push(Math.round((min + max) / 2 / step) * step);
    var maxLabels = 6;
    if (ticks.length > maxLabels) {
      var stride = Math.ceil(ticks.length / maxLabels);
      var thinned = [];
      for (var i = 0; i < ticks.length; i += stride) thinned.push(ticks[i]);
      ticks = thinned;
    }
    return ticks;
  }

  var RANGE_MS = {
    "5m": 300000, "1h": 3600000, "3h": 3 * 3600000, "6h": 6 * 3600000, "12h": 12 * 3600000,
    "24h": 24 * 3600000, "3d": 3 * 24 * 3600000, "7d": 7 * 24 * 3600000,
  };
  // ranges fed by the live websocket feed, second by second, rather than by
  // the 30s poll — both are windows short enough that a 30s-stale chart
  // would visibly lag behind the price ticking by on the header above it
  var LIVE_RANGES = { "5m": true, "1h": true };

  function drawChart() {
    var rect = canvas.getBoundingClientRect();
    var w = rect.width, h = rect.height;
    ctx.clearRect(0, 0, w, h);
    if (!state.history.length) return;

    // The X axis is a FIXED window ending at now — not the span of whatever
    // data happens to be in hand. Normalizing to the data's own span meant
    // that while the buffer was still filling (after any restart, when the
    // server holds less than an hour), every new point on the right stretched
    // the span and shoved the whole existing line leftward, since nothing was
    // old enough to age off yet. Measured: the median gap between plotted
    // points shrank 1.051px -> 0.948px over three minutes, so the left end
    // kept compressing while the right kept growing. With the window pinned,
    // a point's position depends only on its timestamp: old data scrolls off
    // the left at exactly the rate new data arrives on the right, and a
    // partly-filled buffer simply starts partway across instead of being
    // stretched to fit.
    var spanMs = RANGE_MS[state.range] || RANGE_MS["1h"];
    var data = state.history.filter(function (p) { return p.t >= Date.now() - spanMs; });
    if (!data.length) return;
    // tolerate a little clock skew between this browser and the server rather
    // than clipping the newest point off the right edge
    var tLast = Math.max(Date.now(), data[data.length - 1].t);
    var tFirst = tLast - spanMs;

    var highs = data.map(function (p) { return p.high; });
    var lows = data.map(function (p) { return p.low; });
    var vols = data.map(function (p) { return p.vol || 0; });
    var maxV = Math.max.apply(null, vols) || 1;
    var maxP = Math.max.apply(null, highs);
    var minP = Math.min.apply(null, lows);
    if (maxP === minP) { maxP += 1; minP -= 1; }
    var pad = (maxP - minP) * 0.08;
    maxP += pad; minP -= pad;

    document.getElementById("rangeHigh").textContent = fmtUSDShort(Math.max.apply(null, highs));
    document.getElementById("rangeLow").textContent = fmtUSDShort(Math.min.apply(null, lows));

    var volH = h * 0.18;
    var chartH = h - volH - 4;
    var n = data.length;
    var leftPad = 44;
    var plotW = Math.max(w - leftPad, 10);
    // Position points by TIME, not by array index. The points are not
    // evenly spaced in time — server history arrives as ~12s buckets while
    // live points land every second — so index spacing made the newest
    // stretch of data occupy a growing share of the width and visibly
    // squeeze the older data toward the left edge.
    var x = function (i) { return leftPad + ((data[i].t - tFirst) / spanMs) * plotW; };
    var y = function (v) { return chartH - ((v - minP) / (maxP - minP)) * chartH; };

    // volume bars
    ctx.fillStyle = "rgba(255,255,255,0.10)";
    // width from the data's own cadence — with a fixed window, dividing the
    // full plot by the point count would fatten the bars whenever the buffer
    // is only partly filled
    var dataSpan = n > 1 ? data[n - 1].t - data[0].t : spanMs;
    var barW = Math.max((dataSpan / Math.max(n - 1, 1) / spanMs) * plotW - 1, 1);
    for (var i = 0; i < n; i++) {
      var bh = (vols[i] / maxV) * volH;
      ctx.fillRect(x(i) - barW / 2, h - bh, barW, bh);
    }

    // gridlines + left-side price scale — rounded to nice values, not raw fractions
    ctx.strokeStyle = "rgba(255,255,255,0.06)";
    ctx.lineWidth = 1;
    ctx.font = "9px -apple-system, sans-serif";
    ctx.fillStyle = "rgba(255,255,255,0.4)";
    ctx.textBaseline = "middle";
    var priceTicks = niceTicks(minP, maxP);
    for (var t = 0; t < priceTicks.length; t++) {
      var gy = Math.max(0, Math.min(chartH, y(priceTicks[t])));
      ctx.beginPath(); ctx.moveTo(leftPad, gy); ctx.lineTo(w, gy); ctx.stroke();
      ctx.fillText(priceTicks[t].toLocaleString(), 2, Math.min(Math.max(gy, 7), chartH - 4));
    }

    // filled area under avg line
    var grad = ctx.createLinearGradient(0, 0, 0, chartH);
    grad.addColorStop(0, "rgba(245,197,24,0.22)");
    grad.addColorStop(1, "rgba(245,197,24,0.0)");
    ctx.beginPath();
    ctx.moveTo(x(0), y(data[0].avg));
    for (var j = 1; j < n; j++) ctx.lineTo(x(j), y(data[j].avg));
    ctx.lineTo(x(n - 1), chartH);
    ctx.lineTo(x(0), chartH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // avg line
    ctx.beginPath();
    ctx.moveTo(x(0), y(data[0].avg));
    for (var k = 1; k < n; k++) ctx.lineTo(x(k), y(data[k].avg));
    ctx.strokeStyle = "#f5c518";
    ctx.lineWidth = 1.75;
    ctx.lineJoin = "round";
    ctx.stroke();

    // last point marker
    var lastX = x(n - 1), lastY = y(data[n - 1].avg);
    ctx.beginPath();
    ctx.arc(lastX, lastY, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();

    var axisFmt = function (t) {
      var d = new Date(t);
      if (state.range === "3d" || state.range === "7d") {
        return d.toLocaleDateString([], { weekday: "short" }) + " " + d.toLocaleTimeString([], { hour: "numeric" });
      }
      return state.range === "24h" || state.range === "12h"
        ? d.toLocaleTimeString([], { hour: "numeric" })
        : d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    };
    document.getElementById("axisStart").textContent = axisFmt(tFirst);
    document.getElementById("axisEnd").textContent = axisFmt(tLast);
  }

  window.addEventListener("resize", function () { resizeCanvas(); drawChart(); resize2mCanvas(); });
  // the window ends at now, so it has to keep scrolling even when nothing is
  // arriving — otherwise a quiet feed freezes the axis and the line drifts
  // out of step with the clock
  setInterval(drawChart, 1000);

  function setHistory(data) {
    state.history = data;
    if (data.length) state.rangeStartAvg = data[0].avg;
    resizeCanvas();
    drawChart();
    refreshHeaderAndRows();
  }

  function fetchHistory() {
    fetch("/api/history?range=" + state.range)
      .then(function (r) { return r.json(); })
      .then(setHistory)
      .catch(function () {});
  }

  var autoRefreshTimer = null;
  function armAutoRefresh() {
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    if (!LIVE_RANGES[state.range]) autoRefreshTimer = setInterval(fetchHistory, 30000);
  }

  document.querySelectorAll(".range-btn-sm").forEach(function (btn) {
    btn.addEventListener("click", function () {
      document.querySelectorAll(".range-btn-sm").forEach(function (b) { b.classList.remove("active"); });
      btn.classList.add("active");
      state.range = btn.getAttribute("data-range");
      fetchHistory();
      armAutoRefresh();
    });
  });

  function appendLivePoint(avg, vol) {
    push2m(avg); // always-on 60-second pulse chart, independent of the selected range
    if (!LIVE_RANGES[state.range]) return;
    if (avg == null || !isFinite(avg)) return; // benchmark has no price right now
    var now = Date.now();
    // Coalesce into one point per second, matching the server's own tick
    // resolution. This used to push a point per trade — hundreds a minute —
    // which both bloated the series and packed the right-hand side with far
    // more points than the historical buckets on the left.
    var sec = Math.floor(now / 1000) * 1000;
    var last = state.history[state.history.length - 1];
    if (last && last.t >= sec) {
      last.avg = avg;
      last.high = Math.max(last.high, avg);
      last.low = Math.min(last.low, avg);
      last.vol = (last.vol || 0) + (vol || 0);
    } else {
      state.history.push({ t: sec, avg: avg, high: avg, low: avg, vol: vol || 0 });
    }
    var cutoff = now - 60 * 60 * 1000;
    while (state.history.length && state.history[0].t < cutoff) state.history.shift();
    if (state.history.length && state.rangeStartAvg == null) state.rangeStartAvg = state.history[0].avg;
    drawChart();
  }

  // ---------- 60-second pulse chart ----------
  // A fixed, non-interactive window (always "now minus 60 seconds") that
  // exists purely to show the shape of the last minute at a glance.
  // Two things make it read as fluid rather than a stepped price ticker:
  // the window is redrawn every animation frame using the actual clock
  // (not just when a new tick lands), so the line keeps creeping left in
  // real time between ticks; and the newest value eases toward its real
  // target instead of snapping straight to it, so a fresh print glides in
  // rather than jolting the line.
  var chart2mEl = document.getElementById("chart2m");
  var ctx2m = chart2mEl.getContext("2d");
  var live2m = [];
  var live2mDisplay = null;
  var LIVE2M_SPAN_MS = 60000;

  function resize2mCanvas() {
    var dpr = window.devicePixelRatio || 1;
    var rect = chart2mEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    chart2mEl.width = Math.round(rect.width * dpr);
    chart2mEl.height = Math.round(rect.height * dpr);
    ctx2m.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function push2m(avg) {
    if (avg == null || !isFinite(avg)) return;
    var now = Date.now();
    var sec = Math.floor(now / 1000) * 1000;
    var last = live2m[live2m.length - 1];
    if (last && last.t >= sec) last.avg = avg;
    else live2m.push({ t: sec, avg: avg });
    var cutoff = now - LIVE2M_SPAN_MS - 4000;
    while (live2m.length && live2m[0].t < cutoff) live2m.shift();
  }

  function draw2mChart() {
    requestAnimationFrame(draw2mChart);
    var rect = chart2mEl.getBoundingClientRect();
    var w = rect.width, h = rect.height;
    if (!w || !h || live2m.length < 2) return;

    var now = Date.now();
    var tRight = now, tLeft = tRight - LIVE2M_SPAN_MS;

    var target = live2m[live2m.length - 1].avg;
    if (live2mDisplay == null) live2mDisplay = target;
    live2mDisplay += (target - live2mDisplay) * 0.15;

    var pts = live2m.map(function (p) { return { x: p.t, y: p.avg }; });
    pts[pts.length - 1] = { x: pts[pts.length - 1].x, y: live2mDisplay };
    pts.push({ x: now, y: live2mDisplay }); // keeps the line reaching the right edge between ticks

    var vals = pts.map(function (p) { return p.y; });
    var vMin = Math.min.apply(null, vals), vMax = Math.max.apply(null, vals);
    // Auto-fitting the axis to whatever range occurred used to mean a $3
    // wobble and a genuine $50 plunge both stretched to fill the exact same
    // chart height — the shape read as identical drama either way. A floor
    // on the total range means ordinary chop (below it) renders visually
    // flat, the way it should, while anything past the floor still gets to
    // fill more of the chart the larger it actually is.
    var MIN_RANGE = 25; // dollars
    if (vMax - vMin < MIN_RANGE) {
      var mid = (vMax + vMin) / 2;
      vMin = mid - MIN_RANGE / 2;
      vMax = mid + MIN_RANGE / 2;
    }
    var pad = Math.max((vMax - vMin) * 0.15, 0.25);
    vMin -= pad; vMax += pad;

    function X(t) { return ((t - tLeft) / (tRight - tLeft)) * w; }
    function Y(v) { return h - ((v - vMin) / (vMax - vMin || 1)) * h; }

    ctx2m.clearRect(0, 0, w, h);

    // A quadratic curve through the midpoint of each segment smooths every
    // vertex out — a plain polyline at 1 point/sec reads as a jointed
    // staircase; this reads as one continuous stroke.
    ctx2m.beginPath();
    ctx2m.moveTo(X(pts[0].x), Y(pts[0].y));
    for (var i = 1; i < pts.length; i++) {
      var prevX = X(pts[i - 1].x), prevY = Y(pts[i - 1].y);
      var curX = X(pts[i].x), curY = Y(pts[i].y);
      var midX = (prevX + curX) / 2, midY = (prevY + curY) / 2;
      ctx2m.quadraticCurveTo(prevX, prevY, midX, midY);
      if (i === pts.length - 1) ctx2m.lineTo(curX, curY);
    }
    var up = live2mDisplay >= pts[0].y;
    var color = up ? "#22c55e" : "#ef4444";
    ctx2m.strokeStyle = color;
    ctx2m.lineWidth = 2;
    ctx2m.lineJoin = "round";
    ctx2m.lineCap = "round";
    ctx2m.stroke();

    var lastPt = pts[pts.length - 1];
    ctx2m.lineTo(X(lastPt.x), h);
    ctx2m.lineTo(X(pts[0].x), h);
    ctx2m.closePath();
    var grad = ctx2m.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, color + "b3");
    grad.addColorStop(0.55, color + "40");
    grad.addColorStop(1, color + "00");
    ctx2m.fillStyle = grad;
    ctx2m.fill();

    ctx2m.beginPath();
    ctx2m.arc(X(now), Y(live2mDisplay), 3, 0, Math.PI * 2);
    ctx2m.fillStyle = color;
    ctx2m.fill();
  }
  resize2mCanvas();
  requestAnimationFrame(draw2mChart);

  // ---------- trend widget ----------
  // The probability itself is computed server-side (trend.model) — one
  // source of truth shared with /api/trend and the Python lab. This just
  // renders it.

  function renderTrend(trend) {
    var body = document.getElementById("outlookBody");
    if (!trend || trend.insufficient || !trend.model) {
      var have = trend ? trend.sampleSeconds || 0 : 0;
      body.innerHTML = '<div class="trend-warmup">Gathering data for a projection\\u2026 (' + have + 's of the first 60s collected)</div>';
      renderKalshi(trend && trend.kalshi, null);
      return;
    }

    var m = trend.model;
    var probPct = Math.round(m.probAbove * 100); // still feeds the Kalshi compare card below
    var earlyRead = trend.sampleMinutes < 10;

    var chips = '<div class="stat-chips">';
    if (trend.rsi != null) {
      var rsiCls = trend.rsi > 70 ? "red" : trend.rsi < 30 ? "green" : "yellow";
      chips += '<span class="chip ' + rsiCls + '">RSI ' + Math.round(trend.rsi) + "</span>";
    }
    if (trend.streakCount > 1 && trend.streakDirection !== "flat") {
      var streakCls = trend.streakDirection === "up" ? "green" : "red";
      chips += '<span class="chip ' + streakCls + '">' + (trend.streakDirection === "up" ? "Up " : "Down ") + trend.streakCount + " min</span>";
    }
    if (m.contested) chips += '<span class="chip yellow">Mixed trend</span>';
    chips += '<span class="chip">' + Math.round(trend.sampleMinutes) + "m data</span>";
    if (earlyRead) chips += '<span class="chip yellow">Warming up</span>';
    chips += "</div>";

    body.innerHTML = momentumBadge(trend) + chips;
    lastModelPct = probPct;
    renderKalshi(trend.kalshi, probPct);
  }

  // A quick "how's it been acting lately" read, in place of the old
  // probability gauge — that number swung on noise more than it was worth
  // trusting, but the raw streak length underneath it is just a fact
  // (BTC has printed higher, or lower, for N minutes running) and reads
  // fine as a temperature rather than a forecast.
  function momentumBadge(trend) {
    if (!trend.streakCount || trend.streakCount < 2 || trend.streakDirection === "flat") {
      return '<div class="momentum flat"><span class="m-icons">\\u2192</span><span class="m-label">Flat / choppy</span></div>';
    }
    var up = trend.streakDirection === "up";
    var n = trend.streakCount;
    var tier = n >= 7 ? 3 : n >= 4 ? 2 : 1;
    var icons = (up ? "\\ud83d\\udd25" : "\\ud83e\\uddca").repeat(tier);
    var label = up
      ? (tier === 3 ? "On fire" : tier === 2 ? "Hot streak" : "Warming up")
      : (tier === 3 ? "Free falling" : tier === 2 ? "Cooling off" : "Slipping");
    var barPct = tier === 3 ? 100 : tier === 2 ? 66 : 33;
    return '<div class="momentum ' + (up ? "up" : "down") + " tier" + tier + '">' +
      '<span class="m-icons">' + icons + '</span>' +
      '<span class="m-label">' + label + " \\u00b7 " + n + "m " + (up ? "up" : "down") + '</span>' +
      '<span class="momentum-bar"><i style="width:' + barPct + '%"></i></span>' +
      '</div>';
  }

  // remembered so the 1/sec Kalshi refresh can redraw the comparison card
  // without waiting for the next (10s) model broadcast
  var lastModelPct = null;

  function renderKalshi(k, modelPct) {
    var card = document.getElementById("kalshiCard");
    var ns = k && k.nearestStrike;
    if (!k || !k.available || !ns || !isFinite(ns.bid) || !isFinite(ns.ask)) {
      card.innerHTML =
        '<div class="kalshi-hdr"><span class="kalshi-title">Kalshi Market Check</span></div>' +
        '<div class="kalshi-off">Kalshi hourly BTC market unavailable right now.</div>';
      return;
    }
    // Kalshi % is this specific strike's own quote (bid/ask mid) — the same
    // fixed benchmark the model above is now targeting, so the two numbers
    // answer the identical question and "Edge" is a real apples-to-apples gap.
    var marketPct = Math.round(((ns.bid + ns.ask) / 2) * 100);
    var edgeStr = "\\u2013", edgeCls = "flat";
    if (modelPct != null) {
      var edge = modelPct - marketPct;
      edgeCls = edge > 2 ? "up" : edge < -2 ? "down" : "flat";
      edgeStr = (edge > 0 ? "+" : "") + edge;
    }
    var closeStr = k.closeTime
      ? new Date(k.closeTime).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : "";

    var quote = Math.round(ns.bid * 100) + "\\u00a2/" + Math.round(ns.ask * 100) + "\\u00a2";
    var detail = '<div class="kalshi-detail">Nearest bracket: <b>' + ns.subtitle + "</b> \\u00b7 " + quote +
      (ns.vol ? " \\u00b7 " + Math.round(ns.vol).toLocaleString() + " vol" : "") + "</div>";

    card.innerHTML =
      '<div class="kalshi-hdr"><span class="kalshi-title">Kalshi Market Check</span>' +
      (closeStr ? '<span class="kalshi-close">settles ' + closeStr + "</span>" : "") + "</div>" +
      '<div class="kalshi-compare">' +
        '<div class="kalshi-cell"><div class="lbl">Model</div><div class="val">' + (modelPct != null ? modelPct + "%" : "\\u2013") + "</div></div>" +
        '<div class="kalshi-cell"><div class="lbl">Kalshi</div><div class="val">' + marketPct + "%</div></div>" +
        '<div class="kalshi-cell edge"><div class="lbl">Edge</div><div class="val ' + edgeCls + '">' + edgeStr + "</div></div>" +
      "</div>" + detail;
  }

  // ---------- my kalshi portfolio ----------

  function renderPortfolio(p) {
    state.portfolio = p;      // the stealth readout reads it from here
    paintHud();
    var card = document.getElementById("portfolioCard");
    if (!p) { card.style.display = "none"; return; }
    // Not enabled is not a silent "feature off" on this page the way it might
    // be on a shared product — this dashboard has exactly one owner and the
    // feature is always meant to be on, so a missing credential should read
    // as a missing credential on screen, not as the card having vanished.
    if (!p.enabled) {
      if (p.disabledReason) {
        card.style.display = "";
        card.innerHTML = '<div class="kalshi-hdr"><span class="kalshi-title">Open Positions</span></div>' +
          '<div class="port-empty err">Kalshi is off: ' + esc(p.disabledReason) + "</div>";
      } else {
        card.style.display = "none";
      }
      return;
    }
    if (p.error) {
      card.style.display = "";
      card.innerHTML = '<div class="kalshi-hdr"><span class="kalshi-title">Open Positions</span></div>' +
        '<div class="port-empty err">Kalshi: ' + esc(p.error) + "</div>";
      return;
    }
    if (p.positions == null) {
      card.style.display = "none";
      return;
    }
    var html = '<div class="kalshi-hdr"><span class="kalshi-title">Open Positions</span>' +
      (p.sellEnabled ? '<button class="kalshi-trade-btn" id="openTradeBtn">+ New Position</button>' : "") +
      "</div>";
    if (!p.positions.length) {
      html += '<div class="port-empty">No open contracts</div>';
    } else {
      html += p.positions.map(function (r) {
        // A decided contract does not have a quote — it has a payout. Showing
        // the closed market's bid here is what made a winner read as a wipeout.
        var decided = r.won === true || r.won === false;
        var per;
        if (decided) {
          per = (r.pending ? "resolves " : "settled ") + (r.won ? "$1.00" : "$0.00");
        } else {
          per = r.perContract != null ? Math.round(r.perContract * 100) + "\\u00a2" : "no quote";
        }
        if (r.avgCost != null && (decided || r.perContract != null)) per += " \\u00b7 paid " + Math.round(r.avgCost * 100) + "\\u00a2";
        var val = r.value != null ? "$" + r.value.toFixed(2) : "\\u2013";
        // never print a raw null/NaN count into the badge
        var qty = (typeof r.count === "number" && isFinite(r.count)) ? " \\u00d7" + r.count : "";
        var pnlHtml = "";
        if (r.pnl != null && isFinite(r.pnl)) {
          var pc = r.pnl > 0.004 ? "up" : r.pnl < -0.004 ? "down" : "flat";
          var sign = r.pnl > 0 ? "+" : r.pnl < 0 ? "\\u2212" : "";
          pnlHtml = '<span class="port-pnl ' + pc + '">' + sign + "$" + Math.abs(r.pnl).toFixed(2) + "</span>";
        }
        // Once a market closes there is nothing to trade, so the buttons give
        // way to the outcome.
        var sellBtn;
        if (decided) {
          sellBtn = '<div class="port-actions"><span class="port-badge ' + (r.won ? "won" : "lost") + '">' +
            (r.won ? "WON" : "LOST") + "</span>" +
            (r.pending ? '<span class="port-prov">unofficial</span>' : "") + "</div>";
        } else if (r.pending || r.closed) {
          sellBtn = '<div class="port-actions"><span class="port-badge settling">SETTLING</span></div>';
        } else if (p.sellEnabled) {
          sellBtn = '<div class="port-actions">' +
              '<button class="port-buy" data-ticker="' + r.ticker + '">+10</button>' +
              '<button class="port-sell" data-ticker="' + r.ticker + '">SELL</button>' +
            "</div>";
        } else {
          sellBtn = "";
        }
        // compact strike ("$65,000+") when we know it, full label otherwise
        var desc = r.subtitle;
        if (r.strike != null && isFinite(r.strike) && r.strikeDir) {
          desc = "$" + Math.round(r.strike).toLocaleString("en-US") +
            (r.strikeDir === "above" ? "+" : "\\u2212");
        }
        var rowCls = "port-row" + (r.won === true ? " won" : r.won === false ? " lost" : "");
        return '<div class="' + rowCls + '">' +
          '<span class="port-side ' + r.side + '">' + r.side.toUpperCase() + qty + "</span>" +
          '<span class="port-desc">' + desc + "</span>" +
          '<span class="port-val">' + val + "<span>" + per + "</span></span>" +
          pnlHtml + sellBtn +
          "</div>";
      }).join("");
      // A settled contract's P&L is realized, not unrealized — only sum
      // the ones still in play, and only bother with a total once there's
      // more than one to add up.
      var openRows = p.positions.filter(function (r) {
        return r.won !== true && r.won !== false && r.pnl != null && isFinite(r.pnl);
      });
      if (openRows.length > 1) {
        var totalOpenPnl = Math.round(openRows.reduce(function (s, r) { return s + r.pnl; }, 0) * 100) / 100;
        var tc = totalOpenPnl > 0.004 ? "up" : totalOpenPnl < -0.004 ? "down" : "flat";
        var tsign = totalOpenPnl > 0 ? "+" : totalOpenPnl < 0 ? "\\u2212" : "";
        html += '<div class="port-total ' + tc + '">Open P&amp;L \\u00b7 ' + openRows.length + ' positions' +
          '<span>' + tsign + "$" + Math.abs(totalOpenPnl).toFixed(2) + "</span></div>";
      }
    }
    html += '<div class="port-sell-msg" id="sellMsg"></div>';
    card.innerHTML = html;
    announceWins(p.positions);
    card.style.display = "";
    if (sellMsg.text) {
      var el = document.getElementById("sellMsg");
      el.textContent = sellMsg.text;
      el.className = "port-sell-msg " + sellMsg.cls;
    }
    // This card is rebuilt every second by the live quote feed, which would
    // otherwise wipe an armed button back to its resting state after ~1s.
    // Re-apply the armed look so it stays lit for the full confirm window.
    if (armed.ticker) {
      var cls = armed.action === "buy" ? ".port-buy" : ".port-sell";
      var armedBtn = card.querySelector(cls + '[data-ticker="' + armed.ticker + '"]');
      if (armedBtn) {
        armedBtn.classList.add("confirm");
        armedBtn.textContent = "CONFIRM?";
      } else {
        disarm(); // the position is gone (sold or settled)
      }
    }
    if (p.sellEnabled) ensurePin();
  }

  // A win is the one thing on this page worth interrupting for, and the
  // positions card is rebuilt every second by the quote feed — an animation
  // living inside it would restart mid-flight. The banner sits outside.
  var celebrated = {};
  var winToastTimer = null;

  function announceWins(rows) {
    // Multiple positions from the same hour settle together, in the same
    // batch — collect all of them first (wins AND losses, not just wins)
    // so the banner nets the whole batch, the way the actual balance
    // change does, rather than showing one winning leg in isolation while
    // a loss that settled in the very same batch goes unmentioned.
    var newlyDecided = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if ((r.won !== true && r.won !== false) || celebrated[r.ticker]) continue;
      celebrated[r.ticker] = true;
      newlyDecided.push(r);
    }
    if (!newlyDecided.length) return;
    // A win is still the one thing worth interrupting for — a batch of
    // losses alone stays silent, same as before.
    if (!newlyDecided.some(function (r) { return r.won === true; })) return;
    if (newlyDecided.length === 1) showWinToast(newlyDecided[0]);
    else showWinToastBatch(newlyDecided);
  }

  function showWinToast(r) {
    var el = document.getElementById("winToast");
    var payout = (typeof r.count === "number" && isFinite(r.count)) ? r.count : null;
    var profit = (r.value != null && r.costBasis != null) ? r.value - r.costBasis : null;
    var what = r.strike != null && r.strikeDir
      ? "$" + Math.round(r.strike).toLocaleString("en-US") + (r.strikeDir === "above" ? "+" : "\u2212")
      : r.subtitle;
    var sub = [];
    if (payout != null) sub.push(r.side.toUpperCase() + " \u00d7" + payout + " \u00d7 $1.00");
    if (r.settleAvg != null) sub.push("settled " + fmtUSDShort(r.settleAvg));
    if (r.pending) sub.push("unofficial");
    el.innerHTML =
      '<div class="wt-top">Position won \u00b7 ' + what + "</div>" +
      '<div class="wt-amt">' + (profit != null ? (profit >= 0 ? "+" : "\u2212") + "$" + Math.abs(profit).toFixed(2) : "$" + (r.value != null ? r.value.toFixed(2) : "\u2013")) + "</div>" +
      '<div class="wt-sub">' + sub.join(" \u00b7 ") + "</div>";
    showToastEl(el);
  }

  // Several positions can settle in the very same batch when they share an
  // hour, one toast per position would just overwrite itself before you
  // could read it, so show the combined total instead -- net of any losses
  // that settled alongside the win(s), not just the winning leg(s) alone.
  function showWinToastBatch(rows) {
    var el = document.getElementById("winToast");
    var anyProfit = false, totalProfit = 0;
    rows.forEach(function (r) {
      if (r.value != null && r.costBasis != null) { totalProfit += r.value - r.costBasis; anyProfit = true; }
    });
    var wonCount = rows.filter(function (r) { return r.won === true; }).length;
    var lostCount = rows.length - wonCount;
    var title = lostCount
      ? wonCount + " won, " + lostCount + " lost"
      : rows.length + " positions won";
    var pendingCount = rows.filter(function (r) { return r.pending; }).length;
    var sub = rows.length + " positions" + (pendingCount ? " \u00b7 " + pendingCount + " unofficial" : "");
    el.innerHTML =
      '<div class="wt-top">' + title + "</div>" +
      '<div class="wt-amt">' + (anyProfit ? (totalProfit >= 0 ? "+" : "\u2212") + "$" + Math.abs(totalProfit).toFixed(2) : "\u2013") + "</div>" +
      '<div class="wt-sub">' + sub + "</div>";
    showToastEl(el);
  }

  function showToastEl(el) {
    el.classList.add("on");
    clearTimeout(winToastTimer);
    winToastTimer = setTimeout(function () { el.classList.remove("on"); }, 20000);
  }

  // ---------- selling ----------
  // Two taps to fire: the first arms the button, the second sends the
  // order immediately. The PIN is asked for once when the page loads and
  // kept in localStorage, so selling never blocks on a prompt — the whole
  // point is to get out fast. The PIN is never in the page source.

  var sellMsg = { text: "", cls: "" };
  var armed = { ticker: null, action: null, timer: null };
  var pinAsked = false;

  function ensurePin() {
    if (pinAsked || localStorage.getItem("sellPin")) return;
    pinAsked = true;
    var pin = window.prompt("Sell PIN (stored on this device)");
    if (pin) localStorage.setItem("sellPin", pin);
  }

  function setSellMsg(text, cls) {
    sellMsg = { text: text, cls: cls || "" };
    var el = document.getElementById("sellMsg");
    if (el) { el.textContent = text; el.className = "port-sell-msg " + sellMsg.cls; }
  }

  function disarm() {
    if (armed.timer) clearTimeout(armed.timer);
    armed = { ticker: null, action: null, timer: null };
    document.querySelectorAll(".port-sell").forEach(function (b) {
      b.classList.remove("confirm");
      b.textContent = "SELL";
    });
    document.querySelectorAll(".port-buy").forEach(function (b) {
      b.classList.remove("confirm");
      b.textContent = "+10";
    });
  }

  document.getElementById("portfolioCard").addEventListener("click", function (ev) {
    var btn = ev.target.closest(".port-sell, .port-buy");
    if (!btn) return;
    var action = btn.classList.contains("port-buy") ? "buy" : "sell";
    var ticker = btn.getAttribute("data-ticker");

    // arming is per (position, action) — arming a buy must not fire a sell
    if (armed.ticker !== ticker || armed.action !== action) {
      disarm();
      armed.ticker = ticker;
      armed.action = action;
      btn.classList.add("confirm");
      btn.textContent = "CONFIRM?";
      armed.timer = setTimeout(function () { disarm(); }, 5000);
      return;
    }

    // second tap — send it straight away, no prompt in the hot path
    disarm();
    var pin = localStorage.getItem("sellPin");
    if (!pin) {
      pinAsked = false;
      ensurePin();
      pin = localStorage.getItem("sellPin");
      if (!pin) { setSellMsg("No PIN set", "err"); return; }
    }
    setSellMsg(action === "buy" ? "Buying\\u2026" : "Selling\\u2026", "");
    document.querySelectorAll(".port-sell, .port-buy").forEach(function (b) { b.disabled = true; });

    fetch(action === "buy" ? "/api/buy" : "/api/sell", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: ticker, pin: pin }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (res.ok) {
          localStorage.setItem("sellPin", pin);
          // immediate-or-cancel can fill partially; say what actually filled
          var f = res.j.filled;
          var verb = res.j.action === "buy" ? "Bought" : "Sold";
          if (f != null && Number(f) < Number(res.j.count)) {
            setSellMsg("Filled " + f + " of " + res.j.count + " @ " + res.j.priceCents + "\\u00a2", "ok");
          } else {
            setSellMsg(verb + " " + res.j.count + " @ " + res.j.priceCents + "\\u00a2", "ok");
          }
        } else {
          // a rejected PIN is cleared so the next page load asks again
          if (res.j && /PIN/i.test(res.j.error || "")) {
            localStorage.removeItem("sellPin");
            pinAsked = false;
          }
          setSellMsg(res.j && res.j.error ? res.j.error : "Sell failed", "err");
        }
      })
      .catch(function (e) { setSellMsg("Sell failed: " + e.message, "err"); })
      .then(function () {
        document.querySelectorAll(".port-sell, .port-buy").forEach(function (b) { b.disabled = false; });
      });
  });

  // ---------- opening a new position ----------
  // A separate flow from the SELL/+10 buttons above: those only ever act on
  // a position already held, at a fixed small lot. This opens a brand-new
  // position on any strike in the live hourly ladder, at a size the user
  // types in — so the safety rail here is different too: no reduce_only
  // (opening exposure is the point), no fixed lot (the whole point is a
  // chosen size), just the PIN, the same two-tap confirm, IOC so nothing
  // rests, and a hard server-side ceiling (MAX_OPEN_COUNT) against a
  // fat-fingered quantity.

  var tradeSheetEl = document.getElementById("tradeSheet");
  var tradeListEl = document.getElementById("tradeList");
  var tradeTicketEl = document.getElementById("tradeTicket");
  var tradeQtyEl = document.getElementById("tradeQty");
  var tradeConfirmBtn = document.getElementById("tradeConfirmBtn");
  var tradeSelected = null; // { ticker, side, price, desc }
  var tradeArmed = false;
  var tradeArmTimer = null;
  var tradeMaxCount = null;

  function setTradeMsg(text, cls) {
    var el = document.getElementById("tradeMsg");
    el.textContent = text || "";
    el.className = "trade-msg " + (cls || "");
  }

  function tradeDisarm() {
    if (tradeArmTimer) clearTimeout(tradeArmTimer);
    tradeArmTimer = null;
    tradeArmed = false;
    if (tradeSelected) tradeConfirmBtn.textContent = "BUY " + tradeSelected.side.toUpperCase();
    tradeConfirmBtn.classList.remove("confirm");
  }

  function updateTradeCost() {
    var qty = parseInt(tradeQtyEl.value, 10);
    var costEl = document.getElementById("tradeQtyCost");
    if (tradeSelected && qty > 0) {
      costEl.textContent = "\\u2248 $" + (qty * tradeSelected.price).toFixed(2);
    } else {
      costEl.textContent = "";
    }
    tradeConfirmBtn.disabled = !(tradeSelected && qty > 0 && (tradeMaxCount == null || qty <= tradeMaxCount));
  }
  tradeQtyEl.addEventListener("input", function () { tradeDisarm(); updateTradeCost(); });

  function selectTradeRow(btn) {
    tradeDisarm();
    document.querySelectorAll(".trade-side-btn").forEach(function (b) { b.classList.remove("sel"); });
    btn.classList.add("sel");
    tradeSelected = {
      ticker: btn.getAttribute("data-ticker"),
      side: btn.getAttribute("data-side"),
      price: parseFloat(btn.getAttribute("data-price")),
      desc: btn.getAttribute("data-desc"),
    };
    document.getElementById("tradeTicketDesc").textContent = tradeSelected.desc;
    document.getElementById("tradeTicketPrice").textContent =
      tradeSelected.side.toUpperCase() + " \\u00b7 " + Math.round(tradeSelected.price * 100) + "\\u00a2";
    tradeConfirmBtn.textContent = "BUY " + tradeSelected.side.toUpperCase();
    tradeConfirmBtn.classList.toggle("no-side", tradeSelected.side === "no");
    tradeTicketEl.style.display = "";
    setTradeMsg("", "");
    updateTradeCost();
  }

  function renderLadder(data) {
    tradeMaxCount = data.maxOpenCount || null;
    if (tradeMaxCount) tradeQtyEl.max = tradeMaxCount;
    var closeStr = data.closeTime
      ? new Date(data.closeTime).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : "";
    document.getElementById("tradeSub").textContent =
      (closeStr ? "Settles " + closeStr : "") +
      (data.refPrice ? " \\u00b7 BTC " + fmtUSDShort(data.refPrice) + " now" : "");
    var ladder = data.ladder || [];
    if (!ladder.length) {
      tradeListEl.innerHTML = '<div class="trade-empty">No live strikes right now.</div>';
      return;
    }
    tradeListEl.innerHTML = ladder.map(function (r) {
      var yesAsk = r.ask, yesBid = r.bid;
      var noAsk = Number.isFinite(yesBid) ? 1 - yesBid : null;   // buying NO lifts against the yes bid
      var yesOk = Number.isFinite(yesAsk) && yesAsk > 0 && yesAsk < 1;
      var noOk = Number.isFinite(noAsk) && noAsk > 0 && noAsk < 1;
      var desc = "$" + Math.round(r.strike).toLocaleString("en-US") + "+";
      return '<div class="trade-row">' +
        '<span class="trade-strike">' + esc(desc) +
          (r.vol ? '<span class="vol">' + Math.round(r.vol).toLocaleString() + " vol</span>" : "") + "</span>" +
        '<button class="trade-side-btn yes" data-ticker="' + esc(r.ticker) + '" data-side="yes" ' +
          'data-price="' + (yesOk ? yesAsk : "") + '" data-desc="' + esc(desc) + '"' +
          (yesOk ? "" : " disabled") + ">YES" + (yesOk ? " " + Math.round(yesAsk * 100) + "\\u00a2" : "") + "</button>" +
        '<button class="trade-side-btn no" data-ticker="' + esc(r.ticker) + '" data-side="no" ' +
          'data-price="' + (noOk ? noAsk : "") + '" data-desc="' + esc(desc) + '"' +
          (noOk ? "" : " disabled") + ">NO" + (noOk ? " " + Math.round(noAsk * 100) + "\\u00a2" : "") + "</button>" +
        "</div>";
    }).join("");
  }

  function openTradeSheet() {
    tradeSheetEl.classList.add("on");
    document.body.style.overflow = "hidden";
    tradeSelected = null;
    tradeTicketEl.style.display = "none";
    tradeListEl.innerHTML = '<div class="trade-empty">Loading strikes\\u2026</div>';
    ensurePin();
    fetch("/api/kalshi-ladder")
      .then(function (r) { return r.json(); })
      .then(renderLadder)
      .catch(function (e) { tradeListEl.innerHTML = '<div class="trade-empty">Failed to load: ' + esc(e.message) + "</div>"; });
  }

  function closeTradeSheet() {
    tradeSheetEl.classList.remove("on");
    document.body.style.overflow = "";
    tradeDisarm();
  }

  document.getElementById("tradeClose").addEventListener("click", closeTradeSheet);
  document.getElementById("tradeScrim").addEventListener("click", closeTradeSheet);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && tradeSheetEl.classList.contains("on")) closeTradeSheet();
  });

  document.getElementById("portfolioCard").addEventListener("click", function (ev) {
    if (ev.target.closest("#openTradeBtn")) openTradeSheet();
  });

  tradeListEl.addEventListener("click", function (ev) {
    var btn = ev.target.closest(".trade-side-btn");
    if (!btn || btn.disabled) return;
    selectTradeRow(btn);
  });

  tradeConfirmBtn.addEventListener("click", function () {
    if (!tradeSelected) return;
    var qty = parseInt(tradeQtyEl.value, 10);
    if (!(qty > 0)) return;

    if (!tradeArmed) {
      tradeArmed = true;
      tradeConfirmBtn.classList.add("confirm");
      tradeConfirmBtn.textContent = "CONFIRM?";
      tradeArmTimer = setTimeout(tradeDisarm, 5000);
      return;
    }

    tradeDisarm();
    var pin = localStorage.getItem("sellPin");
    if (!pin) {
      pinAsked = false;
      ensurePin();
      pin = localStorage.getItem("sellPin");
      if (!pin) { setTradeMsg("No PIN set", "err"); return; }
    }
    setTradeMsg("Buying\\u2026", "");
    tradeConfirmBtn.disabled = true;

    fetch("/api/open-position", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticker: tradeSelected.ticker, side: tradeSelected.side, count: qty, pin: pin }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (res.ok) {
          localStorage.setItem("sellPin", pin);
          var f = res.j.filled;
          if (f != null && Number(f) < Number(res.j.count)) {
            setTradeMsg("Filled " + f + " of " + res.j.count + " @ " + res.j.priceCents + "\\u00a2", "ok");
          } else {
            setTradeMsg("Bought " + res.j.count + " " + res.j.side.toUpperCase() + " @ " + res.j.priceCents + "\\u00a2", "ok");
          }
        } else {
          if (res.j && /PIN/i.test(res.j.error || "")) {
            localStorage.removeItem("sellPin");
            pinAsked = false;
          }
          setTradeMsg(res.j && res.j.error ? res.j.error : "Buy failed", "err");
        }
      })
      .catch(function (e) { setTradeMsg("Buy failed: " + e.message, "err"); })
      .then(function () { updateTradeCost(); });
  });

  // ---------- live trade ticker ----------

  var tradesList = document.getElementById("tradesList");
  var MAX_VISIBLE_TRADES = 30;

  function pushTradeRow(trade) {
    var row = document.createElement("div");
    row.className = "trade-row";
    var d = new Date(trade.t);
    var time = d.toLocaleTimeString([], { hour12: false });
    row.innerHTML =
      '<span class="trade-time">' + time + "</span>" +
      '<span class="trade-ex">' + trade.ex + "</span>" +
      '<span class="trade-size">' + (trade.size || 0).toFixed(5) + " BTC</span>" +
      '<span class="trade-price ' + trade.dir + '">' + fmtUSDShort(trade.price) + "</span>";
    tradesList.appendChild(row);
    while (tradesList.children.length > MAX_VISIBLE_TRADES) tradesList.removeChild(tradesList.firstChild);
  }

  // ---------- passcode ----------
  //
  // This is a privacy screen, not access control. It keeps the dashboard off
  // the glass when the phone is in someone else's hand; it does not protect
  // the data, which the same endpoints still serve to anyone who asks.

  var PIN = "1212";
  var elPin = document.getElementById("pinGate");
  var pinBuf = "";

  // a telephone pad, letters and all
  var PIN_KEYS = [
    ["1", ""], ["2", "ABC"], ["3", "DEF"],
    ["4", "GHI"], ["5", "JKL"], ["6", "MNO"],
    ["7", "PQRS"], ["8", "TUV"], ["9", "WXYZ"],
    ["", ""], ["0", "+"], ["del", ""]
  ];
  document.getElementById("pinPad").innerHTML = PIN_KEYS.map(function (k) {
    if (k[0] === "") return '<div class="pin-key blank"></div>';
    if (k[0] === "del") return '<button class="pin-key act" data-k="del"><span class="n">Delete</span></button>';
    return '<button class="pin-key" data-k="' + k[0] + '">' +
      '<span class="n">' + k[0] + '</span><span class="l">' + k[1] + "</span></button>";
  }).join("");

  function paintDots() {
    var dots = elPin.querySelectorAll(".pin-dots i");
    for (var i = 0; i < dots.length; i++) dots[i].classList.toggle("on", i < pinBuf.length);
  }
  function pinPush(k) {
    if (k === "del") { pinBuf = pinBuf.slice(0, -1); paintDots(); return; }
    if (pinBuf.length >= 4) return;
    pinBuf += k;
    paintDots();
    if (pinBuf.length < 4) return;
    if (pinBuf === PIN) {
      pinBuf = "";
      paintDots();
      try { sessionStorage.setItem("btcUnlocked", "1"); } catch (e) {}
      elPin.classList.add("off");
    } else {
      elPin.classList.add("bad");
      setTimeout(function () {
        elPin.classList.remove("bad");
        pinBuf = "";
        paintDots();
      }, 450);
    }
  }
  document.getElementById("pinPad").addEventListener("click", function (e) {
    var b = e.target.closest(".pin-key[data-k]");
    if (b) pinPush(b.getAttribute("data-k"));
  });
  document.addEventListener("keydown", function (e) {
    if (elPin.classList.contains("off")) return;
    if (e.key >= "0" && e.key <= "9") pinPush(e.key);
    else if (e.key === "Backspace") pinPush("del");
  });

  // ---------- stealth ----------
  //
  // A decoy front page over the whole screen, with the real numbers reduced to
  // the ticker strip a paper like this would carry along the bottom. Every
  // pixel is drawn here — no outside requests, so nothing to load, nothing to
  // fail, and no third party told what is on the screen.

  var elStealth = document.getElementById("stealth");
  var elHud = document.getElementById("stHud");
  var decoyPics = [];

  function setStealth(on) {
    elStealth.classList.toggle("on", on);
    document.body.style.overflow = on ? "hidden" : "";
    try { localStorage.setItem("btcStealth", on ? "1" : "0"); } catch (e) {}
    if (!on) return;
    renderDecoy(); // redrawn every time, so it is never the same page twice
    paintHud();
  }

  // Which thumbnails are actually on disk. Until this answers — or if nothing
  // is there — the decoy uses its drawn blocks, so it is never showing a
  // broken image.
  fetch("/api/decoy")
    .then(function (r) { return r.json(); })
    .then(function (d) {
      decoyPics = (d && d.pics) || [];
      if (decoyPics.length && elStealth.classList.contains("on")) renderDecoy();
    })
    .catch(function () {});
  document.getElementById("stealthBtn").addEventListener("click", function () { setStealth(true); });

  // Held, not tapped: a stray thumb on the strip should not blow the cover.
  var holdTimer = null;
  elHud.addEventListener("pointerdown", function () {
    holdTimer = setTimeout(function () { setStealth(false); }, 700);
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach(function (ev) {
    elHud.addEventListener(ev, function () { clearTimeout(holdTimer); });
  });

  function signed(n) {
    return (n >= 0 ? "+" : "−") + "$" + Math.abs(n).toFixed(2);
  }

  function paintHud() {
    // refreshHeaderAndRows can fire before this block has run
    if (!elStealth || !elStealth.classList.contains("on")) return;
    var bits = [];

    var px = headlinePrice();
    bits.push('<span class="px">' +
      (px != null ? "$" + Math.round(px).toLocaleString("en-US") : "—") + "</span>");

    var t = state.trend || { dir: 0, minutes: 0 };
    var tc = t.dir > 0 ? "up" : t.dir < 0 ? "dn" : "fl";
    var tri = t.dir > 0 ? "▲" : t.dir < 0 ? "▼" : "▬";
    bits.push('<span class="tr ' + tc + '">' + tri + " " + (t.minutes || 0) + "m</span>");

    var pf = state.portfolio;
    if (pf && pf.enabled && pf.positions && pf.positions.length) {
      pf.positions.forEach(function (r) {
        var strike = r.strike != null ? (Math.round(r.strike / 100) / 10) + "k" : "?";
        var side = (r.side || "").charAt(0).toUpperCase();
        var g = r.pnl;
        var gc = g > 0 ? "up" : g < 0 ? "dn" : "";
        bits.push('<span class="sep">·</span><span class="pos">' + esc(strike) + " " + esc(side) +
          (isFinite(r.count) ? " ×" + r.count : "") + " " +
          '<span class="gain ' + gc + '">' + (g == null ? "—" : signed(g)) + "</span></span>");
      });
    }
    if (pf && pf.unrealizedPnl != null) {
      bits.push('<span class="tot ' + (pf.unrealizedPnl >= 0 ? "up" : "dn") + '">' +
        signed(pf.unrealizedPnl) + "</span>");
    }
    elHud.innerHTML = bits.join("");
  }

  // The decoy's own content. Invented masthead and evergreen copy: it has to
  // read as a newspaper at arm's length without passing itself off as a real
  // publication or inventing news about anyone.
  var DK_TINTS = [
    "linear-gradient(135deg,#3d4a5c,#1c232d)", "linear-gradient(135deg,#6b5a45,#2e261c)",
    "linear-gradient(135deg,#4a5c4e,#1e2a20)", "linear-gradient(135deg,#5c4a52,#2a1e23)",
    "linear-gradient(135deg,#45566b,#1c2531)", "linear-gradient(135deg,#6b6145,#2e291c)"
  ];
  var DK_RAIL = [
    ["BROAD 500", "5,412.08", 0.42], ["TECH 100", "18,940.22", 0.88],
    ["INDUSTRIALS", "39,118.40", -0.19], ["SMALL CAP", "2,104.55", -0.63],
    ["10-YR", "4.218%", 0.03], ["DOLLAR IDX", "104.61", -0.11],
    ["CRUDE", "$78.44", 1.27], ["GOLD", "$2,388.10", 0.35]
  ];
  var DK_LEADS = [
    { h: "Central Bankers Signal a Slower Path as Inflation Cools",
      d: "Policymakers left the door open to a longer pause, saying they want more evidence that price pressures have durably eased before moving again.",
      by: "By the Economics Staff" },
    { h: "Investors Look Past a Soft Quarter to the Year Ahead",
      d: "Positioning suggests the market has already written off the current period and is trading on what comes after it.",
      by: "By the Markets Desk" },
    { h: "The Long Wait for Capacity Reshapes Industrial Planning",
      d: "Firms that once ordered to demand are now ordering to the calendar, booking years ahead of what they can forecast.",
      by: "By the Industry Desk" },
    { h: "A Quiet Rotation Is Under Way Beneath the Headline Index",
      d: "Breadth has narrowed and then widened twice this quarter, a churn that the top-line number has almost entirely concealed.",
      by: "By the Markets Desk" }
  ];
  var DK_ITEMS = [
    { s: "Markets", h: "Treasury Yields Ease as Traders Weigh the Rate Path",
      p: "The long end retraced much of last week's move, with the curve steepening modestly through the afternoon session." },
    { s: "Markets", h: "Earnings Season Opens to a Cautious Reception",
      p: "Guidance, not results, is doing the work this quarter, and companies are being unusually careful with their language." },
    { s: "Markets", h: "Volatility Gauge Slips to a Three-Month Low",
      p: "Options desks report thinner demand for downside protection heading into the end of the month." },
    { s: "Business", h: "Freight Rates Soften on Improving Port Throughput",
      p: "Container volumes normalized after a congested spring, easing one of the more stubborn cost pressures for importers." },
    { s: "Business", h: "Commercial Landlords Test the Conversion Math",
      p: "Owners of older office stock are running the numbers on residential conversions, with mixed results across submarkets." },
    { s: "Business", h: "Regional Lenders Rebuild Deposit Bases",
      p: "Funding costs remain elevated, but the outflows that defined last year have largely stopped." },
    { s: "Technology", h: "Data-Center Buildout Runs Into the Power Grid",
      p: "Utilities are fielding interconnection requests years ahead of the capacity they can actually deliver." },
    { s: "Technology", h: "Chip Equipment Orders Point to a Measured Recovery",
      p: "Lead times have shortened, though customers are still spreading commitments across a longer horizon." },
    { s: "Economy", h: "Job Openings Drift Lower Without a Rise in Layoffs",
      p: "The labor market is cooling through reduced hiring rather than separations, an unusual pattern by past standards." },
    { s: "Economy", h: "Households Trade Down Without Cutting Back",
      p: "Spending volumes are holding up even as shoppers move toward private label and smaller pack sizes." },
    { s: "Economy", h: "Wage Growth Settles Into a Narrower Band",
      p: "Average hourly earnings have moved sideways for three months, a pace policymakers have called consistent with the target." },
    { s: "World", h: "Export Orders Stabilize Across the Euro Area",
      p: "New orders returned to expansion for the first time since the winter, led by capital goods." },
    { s: "World", h: "Shipping Insurers Reprice Long-Haul Routes",
      p: "Premiums on certain corridors have doubled, a cost that is beginning to appear in landed prices." },
    { s: "World", h: "Commodity Exporters Weigh Currency Interventions",
      p: "Several central banks have signaled discomfort with the pace, if not the direction, of recent moves." },
    { s: "Real Estate", h: "Mortgage Applications Rise on a Modest Rate Retreat",
      p: "Refinancing led the increase, though volumes remain far below the levels of three years ago." },
    { s: "Real Estate", h: "Industrial Rents Flatten After a Long Climb",
      p: "Warehouse completions finally caught up with demand in several of the largest logistics markets." },
    { s: "Personal Finance", h: "Cash Yields Slip but Still Beat the Alternatives",
      p: "Money-market funds continue to attract balances even as the highest quoted rates come down." },
    { s: "Personal Finance", h: "A Closer Look at Target-Date Glide Paths",
      p: "Two funds with the same year on the label can hold strikingly different mixes a decade out." },
    { s: "Opinion", h: "The Case for Patience in Monetary Policy",
      p: "Acting too quickly on a single quarter of data has a poor track record. The committee is right to wait." },
    { s: "Opinion", h: "What the Productivity Numbers Do and Do Not Show",
      p: "A strong print is welcome, but one quarter tells you very little about the underlying trend." },
    { s: "Opinion", h: "Regulation Written for the Last Crisis",
      p: "Rules built around a decade-old failure mode leave the newer one almost entirely unaddressed." },
    { s: "Opinion", h: "In Defense of Boring Infrastructure",
      p: "The projects that never make the front page are the ones that determine what everything else costs." }
  ];
  var DK_TABLE = [
    ["Broad 500", "5,412.08", "+22.61", "+0.42"], ["Tech 100", "18,940.22", "+165.30", "+0.88"],
    ["Industrials", "39,118.40", "-74.12", "-0.19"], ["Small Cap", "2,104.55", "-13.29", "-0.63"],
    ["World ex-US", "2,388.77", "+9.04", "+0.38"], ["Emerging", "1,061.42", "+4.11", "+0.39"],
    ["10-Yr Note", "4.218%", "+0.03", "+0.72"], ["2-Yr Note", "4.611%", "-0.02", "-0.43"],
    ["Dollar Index", "104.61", "-0.12", "-0.11"], ["Crude Oil", "78.44", "+0.98", "+1.27"],
    ["Natural Gas", "2.614", "-0.041", "-1.54"], ["Gold", "2,388.10", "+8.32", "+0.35"],
    ["Silver", "28.44", "+0.19", "+0.67"], ["Copper", "4.512", "-0.028", "-0.62"]
  ];

  function shuffled(a) {
    var out = a.slice();
    for (var i = out.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = out[i]; out[i] = out[j]; out[j] = t;
    }
    return out;
  }

  // Enough thumbnails to go round, reshuffled on each pass through the short
  // list so it does not read as a repeating cycle, and never repeating one
  // directly beneath itself.
  function picRun(n) {
    if (!decoyPics.length) return [];
    var out = [];
    while (out.length < n) {
      var batch = shuffled(decoyPics);
      if (out.length && batch.length > 1 && batch[0] === out[out.length - 1]) {
        var t = batch[0]; batch[0] = batch[1]; batch[1] = t;
      }
      out = out.concat(batch);
    }
    return out.slice(0, n);
  }

  function dkBox(pic, i) {
    return pic
      ? "background-image:url(/" + esc(pic) + ");background-size:cover;background-position:center"
      : "background:" + DK_TINTS[i % DK_TINTS.length];
  }

  function dkItemHTML(it, i, pic) {
    return '<div class="dk-item"><div class="tx"><h2>' + esc(it.h) + "</h2><p>" + esc(it.p) +
      '</p></div><div class="th" style="' + dkBox(pic, i) + '"></div></div>';
  }

  function renderDecoy() {
    var d = new Date();
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    var mons = ["January", "February", "March", "April", "May", "June",
                "July", "August", "September", "October", "November", "December"];
    var dateLine = days[d.getDay()] + ", " + mons[d.getMonth()] + " " + d.getDate() + ", " + d.getFullYear();

    var html = '<div class="dk-rail">' + DK_RAIL.map(function (r) {
      return "<span><b>" + esc(r[0]) + "</b> " + esc(r[1]) +
        ' <span class="' + (r[2] >= 0 ? "up" : "dn") + '">' +
        (r[2] >= 0 ? "+" : "") + r[2].toFixed(2) + "%</span></span>";
    }).join("") + "</div>";

    html += '<div class="dk-mast">The Market Ledger</div>' +
      '<div class="dk-sub">' + esc(dateLine) + " &middot; Late Edition</div>";

    // Shuffled within each section and the sections themselves reordered, so
    // the page is laid out afresh every time rather than being the same front
    // page on Tuesday that it was on Monday. Grouping survives the shuffle —
    // a paper does not scatter its sections.
    var groups = {}, order = [];
    DK_ITEMS.forEach(function (it) {
      if (!groups[it.s]) { groups[it.s] = []; order.push(it.s); }
      groups[it.s].push(it);
    });
    var laid = [];
    shuffled(order).forEach(function (s) {
      laid.push({ sec: s });
      shuffled(groups[s]).forEach(function (it) { laid.push(it); });
    });

    // one for the lead, then one per story. Counted in stories rather than in
    // laid-out rows: section headings take no picture, and indexing past them
    // would let the same one land twice in a row.
    var pics = picRun(DK_ITEMS.length + 1);
    var lead = shuffled(DK_LEADS)[0];

    html += '<div class="dk-lead"><div class="dk-photo" style="' + dkBox(pics[0], 0) + '"></div>' +
      "<h1>" + esc(lead.h) + '</h1><div class="dk-dek">' + esc(lead.d) + "</div>" +
      '<div class="dk-by">' + esc(lead.by) + "</div></div>";

    var placed = 0;
    laid.forEach(function (row) {
      if (row.sec) { html += '<div class="dk-sec">' + esc(row.sec) + "</div>"; return; }
      html += dkItemHTML(row, placed, pics[placed + 1]);
      placed++;
      if (placed === 4) {
        html += '<div class="dk-quote">"The data have been kind to us lately, but we have been ' +
          'wrong-footed by a single quarter before."</div>';
      }
    });

    html += '<div class="dk-sec">Market Data</div><table class="dk-tbl"><tr>' +
      "<th>Instrument</th><th>Last</th><th>Chg</th><th>%</th></tr>" +
      DK_TABLE.map(function (r) {
        var up = r[3].charAt(0) !== "-";
        return "<tr><td>" + esc(r[0]) + '</td><td class="r">' + esc(r[1]) +
          '</td><td class="r ' + (up ? "up" : "dn") + '">' + esc(r[2]) +
          '</td><td class="r ' + (up ? "up" : "dn") + '">' + esc(r[3]) + "%</td></tr>";
      }).join("") + "</table>";

    html += '<div class="dk-end">&#9632;</div>';
    document.getElementById("decoy").innerHTML = html;
  }

  // A way back that needs no gesture at all: btc.hiner.nyc/?normal drops
  // stealth and forgets it. If the hold ever fails on a device, this is the
  // door out that cannot itself break.
  // plain indexOf rather than a regex: this script lives in a template
  // literal, where \b in a pattern would reach the browser as a bare "b"
  var wantsNormal = (location.search + location.hash).indexOf("normal") >= 0;
  if (wantsNormal) {
    try { localStorage.setItem("btcStealth", "0"); } catch (e) {}
    setStealth(false);
  } else {
    try {
      if (localStorage.getItem("btcStealth") === "1") setStealth(true);
    } catch (e) {}
  }

  // ---------- websocket + fallback polling ----------

  var ws = null, wsReconnectDelay = 1000, pollTimer = null;

  function startPollingFallback() {
    if (pollTimer) return;
    pollTimer = setInterval(function () {
      fetch("/api/latest").then(function (r) { return r.json(); }).then(function (snap) {
        state.live.coinbase = snap.coinbase;
        state.live.bitstamp = snap.bitstamp;
        state.connCoinbase = snap.coinbaseConnected;
        state.connBitstamp = snap.bitstampConnected;
        applyBrti(snap.brti);
        if (snap.trend) state.trend = snap.trend;
        state.high24 = snap.high24;
        state.low24 = snap.low24;
        state.lastMsgAt = Date.now();
        checkBigMove(headlinePrice());
        refreshHeaderAndRows();
        updateStatus();
      }).catch(function () {});
    }, 3000);
  }
  function stopPollingFallback() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  // A BRTI print is only "fresh" from the moment it lands here — the server's
  // own timestamp is on a different clock, and a snapshot repeating a value the
  // feed already went quiet on must not reset the age.
  function applyBrti(b) {
    if (!b) return;
    var prev = state.brti;
    var isNew = b.value != null && (!prev || prev.ts !== b.ts || prev.value !== b.value);
    if (isNew) {
      state.brtiSeenAt = Date.now();
      // Capture on the real print the instant it lands, rather than on the
      // next 250ms poll tick — that's what makes the settlement-minute
      // average match Kalshi's own BRTI-based figure instead of a resample.
      // The extra :59 check guards the freeze's short grace period below —
      // without it, a print arriving after the window has genuinely rolled
      // over to the new hour could still slip into the old average.
      if (b.enabled && settle.phase === "collecting" && new Date().getMinutes() === 59) {
        settleCapture(new Date(), b.value);
        renderMinuteAvg(); // keep the on-screen count/average in step with the capture, not lagging behind the next poll tick
      }
    }
    state.brti = b;
  }

  function applySnapshot(snap) {
    state.live.coinbase = snap.coinbase;
    state.live.bitstamp = snap.bitstamp;
    state.connCoinbase = snap.coinbaseConnected;
    state.connBitstamp = snap.bitstampConnected;
    state.wCoinbase = snap.coinbaseWeight;
    state.wBitstamp = snap.bitstampWeight;
    if (snap.trend) state.trend = snap.trend;
    applyBrti(snap.brti);
    state.high24 = snap.high24;
    state.low24 = snap.low24;
    state.lastMsgAt = Date.now();
    var px = headlinePrice();
    checkBigMove(px);
    // BRTI only arrives on the snapshot, so the chart's right edge advances
    // here rather than on trades — it must keep moving through a quiet book
    if (px != null) appendLivePoint(px, 0);
    refreshHeaderAndRows();
    updateStatus();
  }

  function connectWS() {
    var proto = location.protocol === "https:" ? "wss://" : "ws://";
    ws = new WebSocket(proto + location.host + "/stream");

    ws.onopen = function () {
      wsReconnectDelay = 1000;
      stopPollingFallback();
    };

    ws.onmessage = function (evt) {
      var msg;
      try { msg = JSON.parse(evt.data); } catch (e) { return; }

      if (msg.type === "bootstrap") {
        applySnapshot(msg.snapshot);
        (msg.trades || []).forEach(pushTradeRow);
        renderTrend(msg.trend);
        if (msg.brti) applyBrti(msg.brti);
        renderPortfolio(msg.portfolio);
        fetchHistory();
        armAutoRefresh();
        return;
      }
      if (msg.type === "snapshot") { applySnapshot(msg); return; }
      if (msg.type === "trade") {
        var exKey = msg.ex === "coinbase" ? "coinbase" : "bitstamp";
        state.live[exKey] = msg.price;
        // a fresh print means this feed is live — restore its full weight
        if (exKey === "coinbase") state.wCoinbase = 1; else state.wBitstamp = 1;
        state.lastMsgAt = Date.now();
        // an exchange print carries volume but must not move the BRTI line —
        // the point keeps the benchmark's own price and only accrues size
        appendLivePoint(headlinePrice(), msg.size);
        pushTradeRow(msg);
        return;
      }
      if (msg.type === "trend") { renderTrend(msg); return; }
      if (msg.type === "portfolio") { renderPortfolio(msg); return; }
      if (msg.type === "kalshi") {
        if (msg.brti) applyBrti(msg.brti);
        // 1/sec market refresh: redraw the comparison card against the last
        // known model probability, and reprice the portfolio
        renderKalshi(msg.kalshi, lastModelPct);
        renderPortfolio(msg.portfolio);
        return;
      }
    };

    ws.onclose = function () {
      startPollingFallback();
      setTimeout(connectWS, wsReconnectDelay);
      wsReconnectDelay = Math.min(wsReconnectDelay * 2, 15000);
    };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }

  function pollTrend() {
    fetch("/api/trend").then(function (r) { return r.json(); }).then(renderTrend).catch(function () {});
  }
  setInterval(pollTrend, 15000);

  connectWS();
  fetchHistory();
  armAutoRefresh();
  pollTrend();
})();
</script>
</body>
</html>`;

// ---------- boot ----------

loadHistory();
connectCoinbase();
connectBitstamp();
startLirrBoard();
startAmtrakBoard();
startNjtBoard();
server.listen(PORT, () => {
  console.log(`\nBitcoin ticker running at http://localhost:${PORT}\n`);
});
