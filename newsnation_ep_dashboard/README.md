# NewsNation EP Dashboard (display-only)

A looping, full-screen "executive producer" control board for set dressing. Nothing is live data except the clock.

- Live NYC time (24h, seconds) with the date pinned to **Sat 05 Dec 2026** (`DISPLAY_DATE` at the top of the file)
- Countdown to the next weekday 19:00 ET (Mon 07 Dec)
- Show pitches, guest bookings, correspondent assignment board, urgent desk feed (flashes/shakes on new alerts), unconfirmed reports being efforted, incoming-feed router (bitrate, latency, signal, tally) with program loudness meter, national weather with radar sweep, breaking ticker
- Content written from news reported Dec. 5, 2026

## Run

Python 3.9+ with Tkinter (standard library). No other dependencies.

```bash
python3 ep_dashboard.py --full
```

Options: `--full` fullscreen, `--sound` system bell on urgent alerts.
Keys: `F11`/`f` fullscreen, `space` fire an urgent alert, `Esc`/`q` quit.

On Windows, if the clock shows EST instead of ET, `pip install tzdata`.
On Debian/Ubuntu, if `tkinter` is missing, `sudo apt install python3-tk`.
