/* NEWSNATION // EP CONTROL — display-only dashboard. Clock is live NYC time; everything else is set dressing. */
(() => {
  "use strict";
  const C = window.CONFIG;
  const $ = (id) => document.getElementById(id);
  const rand = (a, b) => a + Math.random() * (b - a);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const COL = {
    APPROVED: "--green", CONFIRMED: "--green", "PKG CUT": "--green", LIVE: "--red", DROPPED: "--red",
    PITCHED: "--cyan", TAPED: "--cyan", STUDIO: "--cyan", HOLD: "--amber", PENDING: "--amber",
    TENTATIVE: "--amber", STANDBY: "--amber", "EN ROUTE": "--amber", PROMO: "--purple",
  };
  const colorOf = (s) => `var(${s.startsWith("SAT") ? "--cyan" : COL[s] || "--dim"})`;
  const chip = (label, flash) => `<span class="chip${flash ? " flash" : ""}" style="--c:${colorOf(label)}">${label}</span>`;

  /* ---------------- stage scaling ---------------- */
  const stage = $("stage");
  function fit() {
    const s = Math.min(innerWidth / 1920, innerHeight / 1080);
    stage.style.transform = `translate(${(innerWidth - 1920 * s) / 2}px, ${(innerHeight - 1080 * s) / 2}px) scale(${s})`;
  }
  addEventListener("resize", fit); fit();

  /* ---------------- time (live NYC clock, pinned date) ---------------- */
  const nycFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  function nycSecs() {
    const now = new Date();
    const p = Object.fromEntries(nycFmt.formatToParts(now).map((x) => [x.type, x.value]));
    return ((+p.hour % 24) * 3600) + (+p.minute * 60) + (+p.second) + now.getMilliseconds() / 1000;
  }
  const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
  const MONS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  const D = C.displayDate;
  const dayInfo = (off) => { const d = new Date(Date.UTC(D.y, D.m - 1, D.d + off)); return { wd: d.getUTCDay(), d: d.getUTCDate(), m: d.getUTCMonth(), y: d.getUTCFullYear() }; };
  const today = dayInfo(0);
  $("date").textContent = `${DAYS[today.wd]} ${pad(today.d)} ${MONS[today.m]} ${today.y}`;
  const hms = (t) => `${pad(Math.floor(t / 3600))}:${pad(Math.floor(t / 60) % 60)}:${pad(Math.floor(t) % 60)}`;

  function updateClock() {
    const t = nycSecs();
    $("time").textContent = hms(t);
    $("tc").textContent = hms(t) + ";" + pad(Math.floor((t % 1) * 29.97));
    let rem = 0, tgt = null;
    for (let i = 0; i < 8; i++) {
      const di = dayInfo(i);
      const r = i * 86400 + C.targetHour * 3600 - t;
      if (di.wd >= 1 && di.wd <= 5 && r > 0) { rem = r; tgt = di; break; }
    }
    $("cdlbl").textContent = `T-MINUS  ${DAYS[tgt.wd]} ${pad(tgt.d)} ${MONS[tgt.m]} ${pad(C.targetHour)}:00 ET`;
    $("cdval").textContent = hms(Math.floor(rem));
    $("cdprog").style.width = ((t % 60) / 60 * 100) + "%";
    const cd = $("cd");
    cd.className = rem < 3600 ? "red" : rem < 6 * 3600 ? "amber" : "";
  }

  /* ---------------- header: talent + VU ---------------- */
  $("talent").insertAdjacentHTML("beforeend", TALENT.map(([n, ok]) => `<span class="t${ok ? "" : " warn"}"><i></i>${n}</span>`).join(""));
  const vu = $("vu"), vctx = vu.getContext("2d"), vuLv = new Array(24).fill(0);
  function drawVU(ts) {
    vctx.clearRect(0, 0, vu.width, vu.height);
    for (let i = 0; i < vuLv.length; i++) {
      const tgt = Math.abs(Math.sin(ts / 1000 * (2 + i * 0.37))) * rand(0.4, 1);
      vuLv[i] += (tgt - vuLv[i]) * 0.5;
      const n = Math.round(vuLv[i] * 10);
      for (let k = 0; k < 10; k++) {
        vctx.fillStyle = k >= n ? "#0d1a2c" : k < 6 ? css("--green") : k < 8 ? css("--amber") : css("--red");
        vctx.fillRect(i * 7, 74 - k * 7.4, 5, 5.4);
      }
    }
    $("mL").style.height = (vuLv[0] * 100) + "%";
    $("mR").style.height = (vuLv[5] * 100) + "%";
  }

  /* ---------------- pitches ---------------- */
  $("pitch-count").textContent = `${PITCHES.filter((p) => p[3] === "APPROVED").length}/${PITCHES.length} GREENLIT`;
  $("pitches").innerHTML = PITCHES.map(([slug, desc, block, st]) =>
    `<div class="p-row"><div class="slug">${slug}<small>${block}</small></div>${chip(st, st === "HOLD")}<div class="desc">${desc}</div></div>`).join("");
  const pitchRows = [...document.querySelectorAll(".p-row")];

  /* ---------------- guests ---------------- */
  $("guest-count").textContent = `${GUESTS.filter((g) => g[4] === "CONFIRMED").length} CONFIRMED`;
  $("guests").innerHTML = GUESTS.map(([n, topic, loc, hit, st]) =>
    `<div class="g-row${st === "DROPPED" ? " dropped" : ""}"><span class="name">${n}</span><span class="topic">${topic}</span><span class="loc">${loc}</span><span class="hit">${hit}</span>${chip(st, ["PENDING", "TENTATIVE", "DROPPED"].includes(st))}</div>`).join("");

  /* ---------------- assignments ---------------- */
  const checkin = ASSIGNMENTS.map(() => Math.floor(rand(20, 600)));
  $("assign").innerHTML = ASSIGNMENTS.map(([n, title, loc, story, st], i) =>
    `<div class="a-row"><i class="dot${st === "LIVE" ? " live" : ""}" style="--c:${colorOf(st)}"></i><div class="nm">${n}<small>${title}</small></div>${chip(st, st === "EN ROUTE")}<div class="ln"><b>${loc}</b>${story}</div><div class="chk" id="chk${i}"></div></div>`).join("");
  function updateCheckins() {
    checkin.forEach((c, i) => {
      checkin[i] = Math.random() < 0.03 ? 0 : c + 1;
      const el = $("chk" + i);
      el.textContent = `CHK ${Math.floor(checkin[i] / 60)}:${pad(checkin[i] % 60)}`;
      el.classList.toggle("late", checkin[i] > 540);
    });
  }

  /* ---------------- urgent feed ---------------- */
  let poolI = 0, toneOn = false, actx = null;
  const urgentEl = $("urgent"), urgentPanel = $("p-urgent");
  const tagCol = (t) => ["FLASH", "STANDARDS"].includes(t) ? "--red" : ["DESK", "HILL", "LEGAL", "PROD"].includes(t) ? "--amber" : "--cyan";
  function pushUrgent(fresh) {
    const [tag, txt] = URGENT_POOL[poolI++ % URGENT_POOL.length];
    const row = document.createElement("div");
    row.className = "u-row" + (fresh ? " fresh" : "") + (tag === "FLASH" ? " flash" : "");
    row.innerHTML = `<span class="ts">${hms(nycSecs())}</span><span class="chip" style="--c:var(${tagCol(tag)})">${tag}</span><span class="tx">${txt}</span>`;
    urgentEl.prepend(row);
    while (urgentEl.children.length > 12) urgentEl.lastChild.remove();
  }
  function tone() {
    if (!toneOn) return;
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.16].forEach((dt) => {
      const o = actx.createOscillator(), g = actx.createGain();
      o.type = "square"; o.frequency.value = 960;
      g.gain.setValueAtTime(0.0001, actx.currentTime + dt);
      g.gain.exponentialRampToValueAtTime(0.08, actx.currentTime + dt + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + dt + 0.12);
      o.connect(g).connect(actx.destination); o.start(actx.currentTime + dt); o.stop(actx.currentTime + dt + 0.13);
    });
  }
  function alertNow() {
    pushUrgent(true);
    urgentPanel.classList.remove("shake", "alerting"); void urgentPanel.offsetWidth;
    urgentPanel.classList.add("shake", "alerting");
    clearTimeout(alertNow.t); alertNow.t = setTimeout(() => urgentPanel.classList.remove("alerting"), 3500);
    tone();
  }
  for (let i = 0; i < 8; i++) pushUrgent(false);
  (function schedule() { setTimeout(() => { alertNow(); schedule(); }, rand(7000, 13000)); })();

  /* ---------------- unconfirmed ---------------- */
  const ucProg = UNCONFIRMED.map(() => rand(0.2, 0.7));
  $("unconf").innerHTML = UNCONFIRMED.map(([cl, nt, have, need, own], i) => {
    const pips = Array.from({ length: need }, (_, k) => `<i class="${k < have ? "ok" : "need"}"></i>`).join("");
    return `<div class="uc-row"><div class="cl">${cl}</div><div class="nt">${nt}</div><div class="own">${own}</div>
      <div class="src">${pips}<span>${have}/${need} SRC</span></div>${i === 0 ? '<div class="eff" id="eff"></div>' : ""}
      <div class="bar"><i id="ucb${i}"></i></div></div>`;
  }).join("");
  function updateUnconf(ts) {
    ucProg.forEach((p, i) => {
      ucProg[i] = p > 0.97 ? rand(0.15, 0.4) : p + rand(0, 0.0025);
      const b = $("ucb" + i);
      b.style.width = (ucProg[i] * 100) + "%";
      b.style.opacity = ((ts / 1000 + i * 0.2) % 1.4) < 1.1 ? 1 : 0.35;
    });
    $("eff").textContent = "EFFORTING" + ".".repeat(1 + Math.floor(ts / 333) % 3);
  }

  /* ---------------- weather ---------------- */
  const WXI = { SNOW: ["❄", "#bfe6ff"], WIND: ["≈", "var(--cyan)"], ICE: ["◆", "#9fd8ff"], SEVERE: ["⚡", "var(--amber)"],
                WARM: ["☀", "#ff8a3d"], RAIN: ["☂", "var(--cyan)"], TRACK: ["➤", "var(--dim)"] };
  $("wx").innerHTML = WEATHER.map(([k, t]) => `<div class="w-row${k === "SEVERE" ? " severe" : ""}" style="--c:${WXI[k][1]}"><span class="ic">${WXI[k][0]}</span><span class="k">${k}</span><span>${t}</span></div>`).join("");
  const wxRows = [...document.querySelectorAll(".w-row")];
  const radar = $("radar"), rctx = radar.getContext("2d"), blips = [];
  function drawRadar(ts) {
    const W = radar.width, cx = W / 2, cy = W / 2, r = W / 2 - 6, ang = (ts / 1000 * 2.2) % (Math.PI * 2);
    rctx.clearRect(0, 0, W, W);
    rctx.fillStyle = "#04140f"; rctx.beginPath(); rctx.arc(cx, cy, r, 0, 7); rctx.fill();
    rctx.strokeStyle = "#0d5a3a"; rctx.lineWidth = 3; rctx.stroke();
    rctx.strokeStyle = "#0b3a28"; rctx.lineWidth = 1.5;
    [0.33, 0.66].forEach((f) => { rctx.beginPath(); rctx.arc(cx, cy, r * f, 0, 7); rctx.stroke(); });
    rctx.beginPath(); rctx.moveTo(cx - r, cy); rctx.lineTo(cx + r, cy); rctx.moveTo(cx, cy - r); rctx.lineTo(cx, cy + r); rctx.stroke();
    const g = rctx.createConicGradient ? rctx.createConicGradient(ang - 0.7, cx, cy) : null;
    if (g) {
      g.addColorStop(0, "rgba(43,255,154,0)"); g.addColorStop(0.11, "rgba(43,255,154,.55)"); g.addColorStop(0.112, "rgba(43,255,154,0)");
      rctx.fillStyle = g; rctx.beginPath(); rctx.moveTo(cx, cy); rctx.arc(cx, cy, r, 0, 7); rctx.fill();
    }
    rctx.strokeStyle = "#2bff9a"; rctx.lineWidth = 2;
    rctx.beginPath(); rctx.moveTo(cx, cy); rctx.lineTo(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r); rctx.stroke();
    if (Math.random() < 0.05) blips.push([rand(0, 6.28), rand(0.2, 0.95), 1]);
    for (let i = blips.length - 1; i >= 0; i--) {
      const b = blips[i]; b[2] -= 0.015;
      if (b[2] <= 0) { blips.splice(i, 1); continue; }
      rctx.globalAlpha = b[2];
      rctx.fillStyle = b[1] < 0.5 ? css("--red") : css("--amber");
      rctx.beginPath(); rctx.arc(cx + Math.cos(b[0]) * r * b[1], cy + Math.sin(b[0]) * r * b[1], 6, 0, 7); rctx.fill();
      rctx.globalAlpha = 1;
    }
  }

  /* ---------------- router + loudness ---------------- */
  const fRate = FEEDS.map((f) => f[3]), fLat = FEEDS.map((f) => f[4]), fDrop = FEEDS.map(() => 0);
  let lkI = -24, lkS = -24;
  $("router").innerHTML = FEEDS.map(([rx, src, path, , , st, tally], i) =>
    `<div class="r-row${st === "STANDBY" ? " standby" : ""}">
      <span class="rx${tally ? " " + tally.toLowerCase() : ""}">${tally || pad(rx)}</span>
      <span class="src" title="${path}">${src}</span><span class="lat" id="fl${i}"></span><span class="rate" id="fr${i}"></span>
      <span class="sig" id="fs${i}">${"<i></i>".repeat(5)}</span><span class="st" id="ft${i}"></span></div>`).join("");
  const SHORT = { LOCKED: "LOCK", ACQUIRING: "ACQ", STANDBY: "STBY", RECONNECT: "RECON" };
  const STC = { LOCKED: "--green", ACQUIRING: "--amber", STANDBY: "--dim", RECONNECT: "--red" };
  function updateRouter(ts) {
    const now = ts / 1000;
    FEEDS.forEach(([, , path, nomR, nomL, state], i) => {
      const wob = path === "BONDED" ? 0.35 : ["KU SAT", "IP/SRT"].includes(path) ? 0.04 : 0.004;
      fRate[i] += (nomR * rand(1 - wob, 1 + wob * 0.4) - fRate[i]) * 0.15;
      fLat[i] += (nomL * rand(0.85, 1.25) - fLat[i]) * 0.1;
      if (path === "BONDED" && Math.random() < 0.002) fDrop[i] = now + rand(1.5, 4);
      const st = now < fDrop[i] ? "RECONNECT" : state, live = st === "LOCKED";
      $("fr" + i).textContent = live ? fRate[i].toFixed(1) : "--";
      const le = $("fl" + i);
      le.textContent = live ? Math.round(fLat[i]) : "--";
      le.classList.toggle("hi", live && fLat[i] > 1300);
      let q = !live ? 0 : path === "FIBER" ? 5 : Math.max(1, Math.min(5, Math.round(fRate[i] / nomR * 5)));
      if (st === "ACQUIRING") q = Math.floor(now * 3) % 4;
      const qc = q >= 4 ? css("--green") : q >= 2 ? css("--amber") : css("--red");
      [...$("fs" + i).children].forEach((b, k) => { b.style.height = (3 + k * 2) + "px"; b.style.background = k < q ? qc : "#16202f"; });
      const te = $("ft" + i);
      te.textContent = SHORT[st]; te.style.color = `var(${STC[st]})`;
      te.style.visibility = (st === "ACQUIRING" || st === "RECONNECT") && (now % 0.6) > 0.3 ? "hidden" : "visible";
    });
    lkS += ((-23.6 + (Math.random() + Math.random() + Math.random() - 1.5) * 2.2) - lkS) * 0.25;
    lkI += (lkS - lkI) * 0.01;
    const pct = (v) => Math.max(0, Math.min(100, (v + 40) / 30 * 100));
    const lf = $("lfill");
    lf.style.width = pct(lkS) + "%";
    lf.style.background = lkS < -20 ? css("--green") : lkS < -16 ? css("--amber") : css("--red");
    $("lval").textContent = `I ${lkI.toFixed(1)}  S ${lkS.toFixed(1)} LKFS`;
  }

  /* ---------------- PGM monitor / YouTube ---------------- */
  const L3 = [["BREAKING NEWS", "U.S. F-16 DOWN NEAR STRAIT OF HORMUZ; PILOT RESCUED"],
              ["DEVELOPING", "FOUR DEPUTIES SHOT IN STANDOFF NEAR CONROE, TEXAS"],
              ["SHUTDOWN SHOWDOWN", "FUNDING DEADLINE DEC. 11 AS IRAN WAR SPLITS CONGRESS"],
              ["JUST IN", "ARMY EXECUTES FORT HOOD GUNMAN NIDAL HASAN"]];
  let player = null, srcIdx = -1, playing = false, muted = true, srcTimer = null;
  const setSrc = (t) => { $("pgm-src").textContent = "SRC: " + t; };
  function slate() {
    playing = false;
    $("pgmvid").innerHTML = ""; $("slate").classList.add("on");
    setSrc("SLATE / NO RETURN");
  }
  function trySource(i) {
    clearTimeout(srcTimer);
    srcIdx = i; playing = false;
    if (i >= C.pgmSources.length || !window.YT || !YT.Player) return slate();
    const s = C.pgmSources[i];
    setSrc("ACQ " + s.label);
    const sep = s.embed.includes("?") ? "&" : "?";
    $("pgmvid").innerHTML = `<iframe id="pgmframe" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen
      src="${s.embed}${sep}autoplay=1&mute=1&controls=0&playsinline=1&rel=0&enablejsapi=1&origin=${encodeURIComponent(location.origin)}"></iframe>`;
    player = new YT.Player("pgmframe", {
      events: {
        onReady: (e) => { e.target.mute(); e.target.playVideo(); },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.PLAYING) {
            playing = true; clearTimeout(srcTimer);
            $("slate").classList.remove("on"); setSrc(s.label);
          }
        },
        onError: () => trySource(i + 1),
      },
    });
    srcTimer = setTimeout(() => { if (!playing) trySource(i + 1); }, 15000);
  }
  // With the Chrome helper installed, load the real YouTube TV player (signed-in session),
  // rendered at 1280x720 and scaled into the tile. Otherwise fall back to YouTube embeds, then the slate.
  const helper = document.documentElement.getAttribute("data-nn-helper") === "1";
  let ytvMode = false;
  function startYTV() {
    ytvMode = true; playing = true; srcIdx = 0;
    $("pgmvid").innerHTML = `<iframe id="ytv" class="ytv" src="${C.liveUrl}"
      allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-presentation allow-popups-to-escape-sandbox"></iframe>`;
    $("ytv").addEventListener("load", () => { $("slate").classList.remove("on"); setSrc("YOUTUBE TV"); });
    setSrc("ACQ YOUTUBE TV");
    $("btn-audio").innerHTML = "ENLARGE <kbd>Z</kbd>";
  }
  $("slate").classList.add("on");
  if (helper) {
    startYTV();
  } else {
    document.querySelector(".slate-sub").textContent = "YOUTUBE TV NEEDS CHROME HELPER • [L] OPENS LIVE";
    window.onYouTubeIframeAPIReady = () => trySource(1);   // skip the YTTV embed; it never plays embedded
    setTimeout(() => { if (srcIdx < 0) slate(); }, 10000);
  }
  function toggleZoom() { $("monitor").classList.toggle("zoom"); }

  function openLive() {
    window.open(C.liveUrl, "nnlive", "popup=yes,width=1280,height=760");
    const b = $("btn-live"); b.classList.add("live"); setTimeout(() => b.classList.remove("live"), 2500);
  }
  function toggleAudio() {
    if (ytvMode) return toggleZoom();
    if (!player || !playing || !player.isMuted) return;
    muted = !muted;
    muted ? player.mute() : (player.unMute(), player.setVolume(100));
    $("btn-audio").innerHTML = `AUDIO ${muted ? "MUTED" : "LIVE"} <kbd>M</kbd>`;
    $("btn-audio").classList.toggle("live", !muted);
  }
  $("monitor").addEventListener("click", () => { if (!playing) openLive(); });
  $("btn-live").addEventListener("click", openLive);
  $("btn-audio").addEventListener("click", toggleAudio);

  /* ---------------- ticker ---------------- */
  const crawl = $("crawl");
  const one = TICKER.map((t) => `<span>${t}</span><span class="d">◆</span>`).join("");
  crawl.innerHTML = one + one + one;
  let tx = 0, segW = 0;

  /* ---------------- keys ---------------- */
  addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === " ") { e.preventDefault(); alertNow(); }
    else if (k === "l") openLive();
    else if (k === "m") toggleAudio();
    else if (k === "z") toggleZoom();
    else if (k === "s") { toneOn = !toneOn; $("tone-ind").textContent = `TONE ${toneOn ? "ON" : "OFF"} [S]`; if (toneOn) tone(); }
    else if (k === "f") { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); }
  });

  /* ---------------- loops ---------------- */
  let last = 0, frame = 0;
  function loop(ts) {
    frame++;
    updateClock();
    drawVU(ts);
    drawRadar(ts);
    if (!segW) segW = crawl.scrollWidth / 3;
    tx -= 2.2; if (segW && tx <= -segW) tx += segW;
    crawl.style.transform = `translateX(${tx}px)`;
    if (ts - last > 120) {
      last = ts;
      updateRouter(ts);
      updateUnconf(ts);
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  setInterval(updateCheckins, 1000); updateCheckins();
  setInterval(() => {
    const t = Date.now() / 1000;
    pitchRows.forEach((r, i) => r.classList.toggle("hl", Math.floor(t / 2.5) % pitchRows.length === i));
    wxRows.forEach((r, i) => r.classList.toggle("hl", Math.floor(t / 2) % wxRows.length === i));
    const l3 = L3[Math.floor(t / 8) % L3.length];
    $("l3tag").textContent = l3[0]; $("l3main").textContent = l3[1];
  }, 250);
})();
