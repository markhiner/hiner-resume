# NewsNation EP Dashboard (display-only)

Looping browser dashboard for set dressing. A small Python launcher serves it locally and opens it.
Only the clock is real; everything else is content written from news reported Dec. 5, 2026.

## Run

Python 3.9+, standard library only. Chrome or Edge recommended.

```bash
python3 ep_dashboard.py --full
```

- `--full` fullscreen/kiosk, `--no-open` serve only, `--port N` change port (default 8765)
- Dashboard keys: `F` fullscreen, `L` open YouTube TV live, `M` PGM audio on/off, `S` alert tone, `space` fire an urgent alert

## What's on it

- Live NYC time (24h, seconds) with the date pinned to **Sat 05 Dec 2026**; countdown to next weekday 19:00 ET
- Show pitches, guest bookings, correspondent assignment board, urgent desk feed (flash/shake on new items)
- PGM confidence monitor + incoming-feed router (bitrate, latency, signal, tally) + program loudness
- Unconfirmed reports being efforted, national weather with radar sweep, breaking ticker

## PGM monitor / YouTube TV (one-time setup)

YouTube TV refuses to load inside other pages, so the dashboard ships a tiny Chrome extension
(`chrome-helper/`) that lifts that refusal **only for `tv.youtube.com` frames opened by a localhost page**.

1. In Chrome, sign in to YouTube TV in a normal tab and confirm NewsNation plays.
2. Go to `chrome://extensions`, turn on **Developer mode** (top right), click **Load unpacked**,
   and pick the `chrome-helper` folder.
3. Run `python3 ep_dashboard.py --full`. The PGM monitor loads YouTube TV (header reads `SRC: YOUTUBE TV`).
4. Press `Z` to enlarge the monitor so you can click play / unmute / pick NewsNation, then `Z` again to shrink it.

Without the helper the monitor tries NewsNation's free YouTube live stream, then shows a slate;
`L` opens YouTube TV in its own window. Reliable no-extension alternative: open YouTube TV, start
picture-in-picture, and drag the floating player onto the monitor tile.

`ep_dashboard_tk.py` is the earlier Tkinter version (no video).

All content lives in `web/data.js`.
