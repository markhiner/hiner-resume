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

## PGM monitor / YouTube TV

The monitor tries, in order: the YouTube TV NewsNation stream (`web/data.js` → `CONFIG.pgmSources`),
NewsNation's free YouTube channel live stream, then a program slate. YouTube TV playback inside an embed
depends on your browser being signed in to YouTube TV and allowing YouTube's cookies; if it won't play,
press `L` (or click the monitor) to open the stream in its own window.

The launcher opens Chrome/Edge in app mode with your normal profile so your sign-in carries over.
Opening `web/index.html` directly as a file won't play video; use the launcher.

`ep_dashboard_tk.py` is the earlier Tkinter version (no video).

All content lives in `web/data.js`.
