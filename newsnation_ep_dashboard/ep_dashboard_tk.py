#!/usr/bin/env python3
"""
NEWSNATION // EXECUTIVE PRODUCER CONTROL
A display-only "show" dashboard for set dressing / B-roll. Nothing here is live data.

Run:     python3 ep_dashboard.py            (windowed, resizable)
         python3 ep_dashboard.py --full     (fullscreen)
         python3 ep_dashboard.py --sound    (system bell on urgent alerts)
Keys:    L / click PGM tile  open NewsNation live (YouTube TV)
         F11 / f  toggle fullscreen     Esc / q  quit     space  force an urgent alert

Requires only the Python standard library (tkinter). On Windows, if the clock
falls back to "EST", run:  pip install tzdata
Content is built from news reported on Friday, Dec. 5, 2026.
"""

import math
import os
import shutil
import subprocess
import webbrowser
import random
import sys
import textwrap
import tkinter as tk
from datetime import date, datetime, time, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
    NYC = ZoneInfo("America/New_York")
except Exception:  # no tz database available
    NYC = timezone(timedelta(hours=-5), "EST")

# ---------------------------------------------------------------- config
DISPLAY_DATE = date(2026, 12, 5)   # pinned show date; time-of-day is live NYC time
TARGET_HOUR = 19                   # countdown to next weekday 19:00 ET
BASE_W, BASE_H = 1920, 1080        # design canvas; everything scales from this
FPS = 15
# NewsNation live on YouTube TV (needs a signed-in browser; DRM prevents in-app playback)
LIVE_URL = "https://tv.youtube.com/watch/sljK5vlTcRk?vp=0gEEEgIwAQ%3D%3D"

# ---------------------------------------------------------------- palette
BG = "#03070f"
PANEL = "#07111f"
PANEL_HI = "#0b1a2e"
GRID = "#10233d"
NN_BLUE = "#0a5cff"
NN_BLUE_D = "#06348f"
NN_CYAN = "#3fd0ff"
WHITE = "#eef4ff"
DIM = "#7d8fab"
DIMMER = "#46566f"
RED = "#ff2a3d"
RED_D = "#5a0912"
AMBER = "#ffb21a"
AMBER_D = "#4d3505"
GREEN = "#28e07a"
GREEN_D = "#0a3d22"

SANS = "Helvetica"
MONO = "Courier"

# ---------------------------------------------------------------- content
PITCHES = [
    # slug, pitch, producer/block, status
    ("HORMUZ JET DOWN", "USAF F-16 lost near Strait of Hormuz; pilot rescued. Shootdown vs. friendly fire?", "A-BLOCK LEAD", "APPROVED"),
    ("SHUTDOWN CLOCK", "Dec. 11 funding cliff; Dems push Iran war limits into stopgap talks", "A-BLOCK", "APPROVED"),
    ("FIRING SQUAD", "Army executes Fort Hood gunman Nidal Hasan; first military execution since 1961", "A-BLOCK", "APPROVED"),
    ("CONROE STANDOFF", "4 Montgomery Co. deputies shot in hostage standoff; gunman killed", "B-BLOCK", "APPROVED"),
    ("JOBS SHOCK", "Payrolls -6K vs. +86K est.; Nasdaq -2.4%, AI selloff erases week", "B-BLOCK", "PITCHED"),
    ("NVIDIA LATE FILING", "Shares -8% on delayed quarterly filing; Huang chip-smuggling testimony", "B-BLOCK", "HOLD"),
    ("BOLTON SENTENCED", "Fmr. NSA John Bolton gets 6 months in classified-docs case", "C-BLOCK", "APPROVED"),
    ("ISRAEL DEADLINE", "Dec. 6 coalition deadline; Knesset dissolution, Eisenkot vs. Netanyahu", "C-BLOCK", "APPROVED"),
    ("WALTZ TO PODIUM", "UN Amb. Mike Waltz named next WH press secretary, starting 2027", "C-BLOCK", "PITCHED"),
    ("LETTUCE OUTBREAK", "FDA: 12,883 Cyclospora cases in 21 states tied to iceberg lettuce", "D-BLOCK", "PITCHED"),
    ("KENNEDY CTR DARK", "Judge clears two-year Kennedy Center closure for renovation", "D-BLOCK", "HOLD"),
    ("UNDERWATER UFOs", "Promo: Reality Check w/ Ross Coulthart, Sat 8p ET", "TEASE", "PROMO"),
]

GUESTS = [
    # booking, topic, location/format, window, status
    ("Ret. USAF Lt. Gen. (fighter ops)", "HORMUZ", "REMOTE / DC", "19:06", "CONFIRMED"),
    ("Fmr. CENTCOM planner", "HORMUZ", "PHONER", "19:14", "HOLD"),
    ("Senate Armed Svcs. member (D)", "WAR POWERS", "CAPITOL CAM", "19:22", "PENDING"),
    ("House Approps. member (R)", "SHUTDOWN", "IN STUDIO DC", "19:24", "CONFIRMED"),
    ("Fmr. Army JAG prosecutor", "HASAN", "REMOTE / TX", "19:31", "CONFIRMED"),
    ("Fort Hood survivors' attorney", "HASAN", "SKYPE", "19:33", "TENTATIVE"),
    ("Montgomery Co. Sheriff PIO", "CONROE", "PHONER", "19:38", "CONFIRMED"),
    ("Wall St. chief economist", "JOBS", "IN STUDIO NYC", "19:42", "CONFIRMED"),
    ("Semiconductor analyst", "NVIDIA", "REMOTE / SF", "19:45", "DROPPED"),
    ("Fmr. natsec official", "BOLTON", "REMOTE / VA", "19:48", "PENDING"),
    ("Israeli political analyst", "ISRAEL", "JERUSALEM 02:51L", "19:51", "CONFIRMED"),
    ("Food-safety epidemiologist", "LETTUCE", "SKYPE", "19:55", "CONFIRMED"),
]

ASSIGNMENTS = [
    # correspondent, title, location, story, status
    ("CORY SMITH", "WASHINGTON", "PENTAGON", "F-16 down near Hormuz", "LIVE"),
    ("JOE KHALIL", "SR. WASHINGTON", "CAPITOL HILL", "Shutdown / Iran war limits", "LIVE"),
    ("LIBBEY DEAN", "WHITE HOUSE", "NORTH LAWN", "WH reax: Hormuz, Waltz pick", "STANDBY"),
    ("ROBERT SHERMAN", "INTERNATIONAL", "TEL AVIV", "Israel govt deadline / Iran", "SAT 19:04"),
    ("BRIAN ENTIN", "SR. NATIONAL", "CONROE, TX", "Deputies shot in standoff", "EN ROUTE"),
    ("ALI BRADLEY", "SR. BORDER", "SAN ANTONIO, TX", "ICE pursuit shooting", "LIVE"),
    ("JESSICA KARTALIJA", "NATIONAL", "KILLEEN, TX", "Hasan execution reax", "PKG CUT"),
    ("MIKE VIQUEIRA", "DC BUREAU CHIEF", "DC BUREAU", "Bolton sentencing", "TAPED"),
    ("CHRIS STIREWALT", "POLITICAL EDITOR", "DC STUDIO", "Shutdown math / 2027 House", "STUDIO"),
    ("ROSS COULTHART", "SPECIAL", "NYC", "Reality Check: Underwater UFOs", "PROMO"),
]

TALENT = [("VITTERT", True), ("VARGAS", True), ("PAVLICH", True), ("WEBER", True),
          ("McSHANE", True), ("BERLIE", True), ("M. MARTIN", False)]

URGENT_POOL = [
    ("FLASH", "CENTCOM: F-16 PILOT RECOVERED NEAR HORMUZ - CAUSE UNDER INVESTIGATION"),
    ("DESK", "PENTAGON SOURCE SAYS LIKELY IRANIAN MISSILE - NEED 2ND SOURCE BEFORE AIR"),
    ("STANDARDS", "DO NOT CALL HORMUZ A 'SHOOTDOWN' ON AIR UNTIL CONFIRMED"),
    ("WIRE", "ARMY: NIDAL HASAN PRONOUNCED DEAD 13:17 - FULL STATEMENT IN SYSTEM"),
    ("DESK", "MONTGOMERY CO. SO: 4 DEPUTIES SHOT NEAR CONROE, SUSPECT DEAD - PRESSER TBD"),
    ("FEED", "SAT TRUCK 3 RE-ROUTED TO CONROE - WINDOW 18:30-19:30 ET"),
    ("HILL", "LEADERSHIP AIDES: STOPGAP TALKS 'ONGOING' AHEAD OF DEC 11 DEADLINE"),
    ("DESK", "SAN ANTONIO: MAN WOUNDED IN ICE PURSUIT SHOOTING - BRADLEY ON SCENE"),
    ("WIRE", "NVIDIA EXPECTS TO FILE WITHIN SEC 5-DAY EXTENSION (DEC 9)"),
    ("LEGAL", "BOLTON SENTENCING SOT CLEARED TO AIR"),
    ("GFX", "JOBS FULLSCREEN UPDATED: -6K ACTUAL / +86K EST"),
    ("FOREIGN", "ISRAEL: DEC 6 COALITION DEADLINE - KNESSET DISSOLUTION WATCH"),
    ("WIRE", "CHINA TUNNEL FIRE: DEATH TOLL RISES TO 26"),
    ("WIRE", "RUSSIA: EXPLOSION AT NUCLEAR RESEARCH CENTER, 5 KILLED"),
    ("WX", "WPC: HEAVY SNOW INTER-MOUNTAIN WEST / FRONT RANGE THRU SUNDAY"),
    ("WIRE", "OECD RAISES 2026 GLOBAL GROWTH FORECAST TO 3.2%"),
    ("DESK", "WH: WALTZ TO TAKE PODIUM IN 2027 - LEAVITT STATUS UNCLEAR, EFFORTING"),
    ("FEED", "TEL AVIV POOL FEED UP ON RX 7 - SHERMAN HIT CONFIRMED 19:04"),
    ("FLASH", "IRAN STATE MEDIA CLAIMS SECOND U.S. JET HIT - UNCONFIRMED"),
    ("PROD", "A-BLOCK HEAVY BY 0:45 - TRIM CONROE VO/SOT TO 0:30"),
]

UNCONFIRMED = [
    # claim, source note, sources-in-hand, needed, owner
    ("F-16 brought down by Iranian missile", "US official via WaPo; CENTCOM silent", 1, 2, "C. SMITH"),
    ("Friendly-fire engagement over Hormuz", "Single mil. source, not authorized", 1, 2, "PENTAGON"),
    ("Second U.S. aircraft struck", "Iranian state claim only", 0, 2, "INTL DESK"),
    ("Stopgap deal caps Iran ops funding", "Senate aide; leadership denies", 1, 2, "J. KHALIL"),
    ("Conroe gunman identified", "Scanner chatter only - HOLD", 0, 2, "B. ENTIN"),
    ("Fed hike locked for Dec. 9", "Street chatter, no Fed source", 0, 2, "BIZ DESK"),
]

WEATHER = [
    ("SNOW", "Heavy snow: Inter-Mountain West & Front Range through Sunday"),
    ("SNOW", "Colorado's northern mountains: up to a foot by Sunday afternoon"),
    ("WIND", "Nebraska: rain, gusts to 45 mph; changing to snow in the west"),
    ("ICE", "Red River Valley: freezing rain / snow mix Sat night into Sun"),
    ("SEVERE", "Severe thunderstorm risk across the Southeast on Sunday"),
    ("WARM", "Super El Nino warmth: Boston near 60 F Saturday, no snow in sight"),
    ("RAIN", "Upper Midwest: rain, not snow - polar jet stays north"),
    ("TRACK", "Storm exits the East Coast Monday, Dec. 7"),
]

TICKER = [
    "F-16 LOST NEAR STRAIT OF HORMUZ; PILOT RESCUED - CAUSE UNDER INVESTIGATION",
    "ARMY EXECUTES FORT HOOD GUNMAN NIDAL HASAN BY FIRING SQUAD",
    "SHUTDOWN DEADLINE DEC. 11 - IRAN WAR FUNDING SPLITS CONGRESS",
    "NOV. PAYROLLS -6,000 VS. +86,000 EXPECTED",
    "DOW 50,760.79 -0.8%   S&P 500 7,297.07 -1.5%   NASDAQ 24,186.78 -2.4%   NVDA -8%",
    "4 MONTGOMERY CO., TX DEPUTIES SHOT IN STANDOFF NEAR CONROE; GUNMAN KILLED",
    "JOHN BOLTON SENTENCED TO SIX MONTHS",
    "MIKE WALTZ NAMED NEXT WHITE HOUSE PRESS SECRETARY",
    "FDA: 12,883 CYCLOSPORA CASES IN 21 STATES LINKED TO ICEBERG LETTUCE",
    "OECD RAISES 2026 GLOBAL GROWTH FORECAST TO 3.2%",
    "JUDGE ALLOWS KENNEDY CENTER TO CLOSE FOR TWO YEARS",
    "ISRAEL FACES DEC. 6 DEADLINE TO FORM GOVERNMENT",
    "HEAVY SNOW FOR THE ROCKIES; SEVERE STORMS POSSIBLE IN SOUTHEAST SUNDAY",
]

FEEDS = [
    # rx, source, path, format, nominal Mbps, nominal latency ms, state, tally
    (1, "STUDIO B  NYC", "FIBER", "1080i59.94", 145.0, 12, "LOCKED", "PGM"),
    (2, "DC BUREAU  CAM 2", "FIBER", "1080i59.94", 145.0, 18, "LOCKED", "PVW"),
    (3, "PENTAGON POOL", "FIBER", "1080i59.94", 50.0, 22, "LOCKED", ""),
    (4, "CAPITOL HILL  LU-12", "BONDED", "1080i59.94", 6.5, 1100, "LOCKED", ""),
    (5, "SAN ANTONIO  LU-07", "BONDED", "1080i59.94", 5.0, 1400, "LOCKED", ""),
    (6, "CONROE  SNG-3", "KU SAT", "1080i59.94", 18.0, 620, "ACQUIRING", ""),
    (7, "TEL AVIV POOL", "IP/SRT", "1080i50", 20.0, 280, "LOCKED", ""),
    (8, "WH NORTH LAWN", "FIBER", "1080i59.94", 50.0, 15, "STANDBY", ""),
]

STATUS_COLORS = {
    "APPROVED": GREEN, "CONFIRMED": GREEN, "LIVE": RED, "PITCHED": NN_CYAN,
    "HOLD": AMBER, "PENDING": AMBER, "TENTATIVE": AMBER, "STANDBY": AMBER,
    "DROPPED": RED, "PROMO": "#b07cff", "EN ROUTE": AMBER, "PKG CUT": GREEN,
    "TAPED": NN_CYAN, "STUDIO": NN_CYAN,
}


def f_nom(f):
    return f[4]


def status_color(s):
    if s.startswith("SAT"):
        return NN_CYAN
    return STATUS_COLORS.get(s, DIM)


def blend(c1, c2, t):
    t = max(0.0, min(1.0, t))
    a = [int(c1[i:i + 2], 16) for i in (1, 3, 5)]
    b = [int(c2[i:i + 2], 16) for i in (1, 3, 5)]
    return "#%02x%02x%02x" % tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def show_now():
    """Live NYC wall-clock time, pinned to DISPLAY_DATE."""
    real = datetime.now(NYC)
    return datetime.combine(DISPLAY_DATE, real.time().replace(microsecond=real.microsecond), tzinfo=NYC)


def next_weekday_target(now):
    d = now.date()
    for i in range(8):
        day = d + timedelta(days=i)
        cand = datetime.combine(day, time(TARGET_HOUR, 0), tzinfo=NYC)
        if day.weekday() < 5 and cand > now:
            return cand
    return now


# ---------------------------------------------------------------- app
class Dashboard:
    def __init__(self, root, sound=False):
        self.root = root
        self.sound = sound
        self.c = tk.Canvas(root, bg=BG, highlightthickness=0)
        self.c.pack(fill="both", expand=True)
        self.s = 1.0
        self.ox = self.oy = 0
        self.frame = 0
        self.t0 = datetime.now().timestamp()

        self.feed = []  # (tag, text, born_ts, stamp)
        self.pool_i = 0
        for _ in range(7):
            self._push_urgent(quiet=True)
        self.next_alert = self.t0 + 6
        self.shake_until = 0.0

        self.feed_rate = [f[4] for f in FEEDS]
        self.feed_lat = [float(f[5]) for f in FEEDS]
        self.feed_drop_until = [0.0] * len(FEEDS)
        self.lkfs = -24.0
        self.lkfs_short = -24.0
        self.unconf_prog = [random.uniform(0.2, 0.7) for _ in UNCONFIRMED]
        self.checkin = [random.randint(20, 600) for _ in ASSIGNMENTS]
        self.vu = [0.0] * 24
        self.blips = []
        self.ticker_x = 0.0
        self.ticker_text = "     ◆     ".join(TICKER) + "     ◆     "
        self.fonts = {}

        root.bind("<Configure>", self._resize)
        root.bind("<Escape>", lambda e: root.destroy())
        root.bind("q", lambda e: root.destroy())
        root.bind("<F11>", self._toggle_fs)
        root.bind("f", self._toggle_fs)
        root.bind("<space>", lambda e: self._alert())
        root.bind("l", lambda e: self.open_live())
        root.bind("L", lambda e: self.open_live())
        self.c.bind("<Button-1>", self._click)
        self.pgm_box = (0, 0, 0, 0)
        self.tick()

    # ------------------------------------------------ helpers
    def _toggle_fs(self, _e=None):
        self.root.attributes("-fullscreen", not self.root.attributes("-fullscreen"))

    def _resize(self, _e=None):
        w, h = max(self.c.winfo_width(), 1), max(self.c.winfo_height(), 1)
        self.s = min(w / BASE_W, h / BASE_H)
        self.ox = (w - BASE_W * self.s) / 2
        self.oy = (h - BASE_H * self.s) / 2

    def X(self, x):
        return self.ox + x * self.s

    def Y(self, y):
        return self.oy + y * self.s

    def F(self, size, weight="bold", fam=SANS):
        px = max(6, int(round(size * self.s)))
        return (fam, -px, weight)

    def rect(self, x1, y1, x2, y2, **kw):
        return self.c.create_rectangle(self.X(x1), self.Y(y1), self.X(x2), self.Y(y2), **kw)

    def line(self, *pts, **kw):
        xy = []
        for i in range(0, len(pts), 2):
            xy += [self.X(pts[i]), self.Y(pts[i + 1])]
        if "width" in kw:
            kw["width"] = max(1, kw["width"] * self.s)
        return self.c.create_line(*xy, **kw)

    def text(self, x, y, s, size=14, color=WHITE, anchor="nw", weight="bold", fam=SANS, **kw):
        return self.c.create_text(self.X(x), self.Y(y), text=s, fill=color, anchor=anchor,
                                  font=self.F(size, weight, fam), **kw)

    def oval(self, x1, y1, x2, y2, **kw):
        if "width" in kw:
            kw["width"] = max(1, kw["width"] * self.s)
        return self.c.create_oval(self.X(x1), self.Y(y1), self.X(x2), self.Y(y2), **kw)

    def arc(self, x1, y1, x2, y2, **kw):
        if "width" in kw:
            kw["width"] = max(1, kw["width"] * self.s)
        return self.c.create_arc(self.X(x1), self.Y(y1), self.X(x2), self.Y(y2), **kw)

    def blink(self, period=1.0, duty=0.5, phase=0.0):
        return ((self.now_ts + phase) % period) < period * duty

    def chip(self, x, y, label, color, w=None, size=11, flash=False):
        w = w or (len(label) * size * 0.72 + 14)
        on = not flash or self.blink(0.8)
        fill = color if on else blend(color, BG, 0.45)
        self.rect(x, y, x + w, y + size + 9, fill=blend(color, BG, 0.78), outline=fill, width=1)
        self.text(x + w / 2, y + (size + 9) / 2, label, size, fill, anchor="center")
        return w

    def panel(self, x, y, w, h, title, accent=NN_BLUE, right=None, alert=False):
        dx = 0
        if alert and self.now_ts < self.shake_until:
            dx = random.choice((-5, -3, 3, 5))
        x += dx
        border = accent
        if alert and self.now_ts < self.shake_until:
            border = RED if self.blink(0.16) else WHITE
        self.rect(x, y, x + w, y + h, fill=PANEL, outline=blend(border, BG, 0.35), width=max(1, 2 * self.s))
        self.rect(x, y, x + w, y + 34, fill=blend(accent, BG, 0.55), outline="")
        self.rect(x, y, x + 6, y + 34, fill=accent, outline="")
        self.text(x + 16, y + 17, title, 15, WHITE, anchor="w")
        # corner brackets
        for cx, cy, sx, sy in ((x, y + h, 1, -1), (x + w, y + h, -1, -1)):
            self.line(cx, cy + sy * 14, cx, cy, cx + sx * 14, cy, fill=NN_CYAN, width=2)
        # blinking status light
        lit = self.blink(1.2, 0.5, phase=hash(title) % 7 / 7)
        self.oval(x + w - 22, y + 11, x + w - 10, y + 23, fill=GREEN if lit else GREEN_D, outline="")
        if right:
            self.text(x + w - 30, y + 17, right, 11, DIM, anchor="e", fam=MONO)
        return x

    def _push_urgent(self, quiet=False):
        tag, txt = URGENT_POOL[self.pool_i % len(URGENT_POOL)]
        self.pool_i += 1
        stamp = show_now().strftime("%H:%M:%S")
        self.feed.insert(0, (tag, txt, 0.0 if quiet else datetime.now().timestamp(), stamp))
        del self.feed[12:]

    def _alert(self):
        self._push_urgent()
        self.shake_until = datetime.now().timestamp() + 0.9
        if self.sound:
            try:
                self.root.bell()
            except tk.TclError:
                pass

    # ------------------------------------------------ main loop
    def tick(self):
        self.now_ts = datetime.now().timestamp()
        self.frame += 1
        if self.now_ts >= self.next_alert:
            self._alert()
            self.next_alert = self.now_ts + random.uniform(7, 13)
        self._simulate()
        self.c.delete("all")
        self.draw_background()
        self.draw_header()
        self.draw_pitches()
        self.draw_guests()
        self.draw_assignments()
        self.draw_urgent()
        self.draw_feeds()
        self.draw_unconfirmed()
        self.draw_weather()
        self.draw_ticker()
        self.root.after(int(1000 / FPS), self.tick)

    def _simulate(self):
        for i, f in enumerate(FEEDS):
            nom_rate, nom_lat, path = f[4], f[5], f[2]
            wobble = 0.35 if path == "BONDED" else (0.04 if path in ("KU SAT", "IP/SRT") else 0.004)
            self.feed_rate[i] += (nom_rate * random.uniform(1 - wobble, 1 + wobble * 0.4) - self.feed_rate[i]) * 0.15
            self.feed_lat[i] += (nom_lat * random.uniform(0.85, 1.25) - self.feed_lat[i]) * 0.1
            if path == "BONDED" and random.random() < 0.002:
                self.feed_drop_until[i] = self.now_ts + random.uniform(1.5, 4)
        self.lkfs_short += (random.gauss(-23.6, 1.6) - self.lkfs_short) * 0.25
        self.lkfs += (self.lkfs_short - self.lkfs) * 0.01
        for i in range(len(self.unconf_prog)):
            self.unconf_prog[i] += random.uniform(0, 0.0025)
            if self.unconf_prog[i] > 0.97:
                self.unconf_prog[i] = random.uniform(0.15, 0.4)
        if self.frame % FPS == 0:
            self.checkin = [c + 1 if random.random() > 0.03 else 0 for c in self.checkin]
        for i in range(len(self.vu)):
            target = abs(math.sin(self.now_ts * (2 + i * 0.37))) * random.uniform(0.4, 1.0)
            self.vu[i] += (target - self.vu[i]) * 0.5
        self.ticker_x -= 3.2
        if random.random() < 0.05:
            self.blips.append([random.uniform(0, 2 * math.pi), random.uniform(0.2, 0.95), 1.0])
        for b in self.blips:
            b[2] -= 0.02
        self.blips = [b for b in self.blips if b[2] > 0]

    # ------------------------------------------------ sections
    def draw_background(self):
        self.rect(0, 0, BASE_W, BASE_H, fill=BG, outline="")
        for gx in range(0, BASE_W + 1, 60):
            self.line(gx, 0, gx, BASE_H, fill="#060e1b")
        for gy in range(0, BASE_H + 1, 60):
            self.line(0, gy, BASE_W, gy, fill="#060e1b")
        # scanline sweep
        sy = (self.now_ts * 140) % BASE_H
        self.rect(0, sy, BASE_W, sy + 2, fill="#0c1d36", outline="")

    def draw_header(self):
        now = show_now()
        # brand block
        self.rect(0, 0, BASE_W, 104, fill="#050c18", outline="")
        self.rect(0, 102, BASE_W, 106, fill=NN_BLUE, outline="")
        self.rect(18, 14, 392, 90, fill=NN_BLUE, outline="")
        self.rect(18, 76, 392, 90, fill=NN_BLUE_D, outline="")
        self.text(205, 46, "NEWSNATION", 46, WHITE, anchor="center")
        self.text(205, 83, "EXECUTIVE PRODUCER CONTROL", 10, "#bcd3ff", anchor="center")

        self.text(414, 18, "PRIMETIME EP DASHBOARD  //  NEWSROOM OPS", 20, WHITE)
        self.text(414, 48, "RUNDOWN LOCK 18:40 ET  •  CONTROL ROOM A  •  NYC / DC / CHI", 12, DIM, fam=MONO)
        # talent status strip
        tx = 414
        self.text(tx, 72, "TALENT", 11, DIM)
        tx += 62
        for name, ok in TALENT:
            col = GREEN if ok else AMBER
            self.oval(tx, 75, tx + 10, 85, fill=col if (ok or self.blink(0.7)) else AMBER_D, outline="")
            self.text(tx + 15, 80, name, 11, WHITE, anchor="w")
            tx += 15 + len(name) * 7.6 + 14

        # ON AIR light
        on = self.blink(1.0, 0.55)
        self.rect(1030, 20, 1170, 62, fill=RED if on else RED_D, outline=RED, width=2)
        self.text(1100, 41, "ON AIR", 22, WHITE if on else "#8a3a44", anchor="center")
        self.text(1100, 80, "REC ●  ISO 1-8", 11, RED if self.blink(0.5) else DIMMER, anchor="center", fam=MONO)

        # VU meters
        for i, v in enumerate(self.vu):
            x = 1190 + i * 7
            n = int(v * 10)
            for k in range(10):
                col = GREEN if k < 6 else (AMBER if k < 8 else RED)
                if k >= n:
                    col = "#0d1a2c"
                self.rect(x, 88 - k * 7, x + 5, 93 - k * 7, fill=col, outline="")

        # clock
        self.text(1395, 14, now.strftime("%a %d %b %Y").upper(), 15, NN_CYAN, fam=MONO)
        self.text(1395, 36, now.strftime("%H:%M:%S"), 44, WHITE, fam=MONO)
        self.text(1395, 88, "NEW YORK  ET  24H", 10, DIM, fam=MONO)

        # countdown
        tgt = next_weekday_target(now)
        rem = max(0, int((tgt - now).total_seconds()))
        h, r = divmod(rem, 3600)
        m, sec = divmod(r, 60)
        urgent = rem < 3600
        col = RED if urgent and self.blink(0.5) else (AMBER if rem < 6 * 3600 else GREEN)
        self.rect(1640, 12, 1904, 96, fill="#060f1d", outline=col, width=2)
        self.text(1772, 24, "T-MINUS  " + tgt.strftime("%a %d %b 19:00 ET").upper(), 10, DIM, anchor="center", fam=MONO)
        self.text(1772, 58, "%02d:%02d:%02d" % (h, m, sec), 36, col, anchor="center", fam=MONO)
        # progress sliver: seconds within minute
        frac = (now.second + now.microsecond / 1e6) / 60
        self.rect(1652, 86, 1652 + 240 * frac, 90, fill=col, outline="")

    def draw_pitches(self):
        x, y, w, h = 18, 122, 620, 470
        approved = sum(1 for p in PITCHES if p[3] == "APPROVED")
        x = self.panel(x, y, w, h, "SHOW PITCHES  //  RUNDOWN BOARD", NN_BLUE, right=f"{approved}/{len(PITCHES)} GREENLIT")
        row = y + 44
        for i, (slug, pitch, block, status) in enumerate(PITCHES):
            hi = (int(self.now_ts / 2.5) % len(PITCHES)) == i
            if hi:
                self.rect(x + 4, row - 3, x + w - 4, row + 32, fill=PANEL_HI, outline="")
                self.rect(x + 4, row - 3, x + 8, row + 32, fill=NN_CYAN, outline="")
            self.text(x + 14, row, slug, 13, WHITE)
            self.text(x + 14, row + 17, textwrap.shorten(pitch, 92, placeholder='...'), 10, DIM, weight="normal")
            self.text(x + 470, row + 1, block, 10, DIMMER, anchor="ne", fam=MONO)
            self.chip(x + w - 98, row + 2, status, status_color(status), w=86, size=10,
                      flash=status in ("HOLD", "PROMO") and hi)
            row += 35.5

    def draw_guests(self):
        x, y, w, h = 18, 604, 620, 396
        conf = sum(1 for g in GUESTS if g[4] == "CONFIRMED")
        x = self.panel(x, y, w, h, "GUEST AVAILABILITY  //  BOOKINGS", "#1e7bff", right=f"{conf} CONFIRMED")
        self.text(x + 14, y + 42, "BOOKING", 9, DIMMER, fam=MONO)
        self.text(x + 262, y + 42, "TOPIC", 9, DIMMER, fam=MONO)
        self.text(x + 352, y + 42, "LOCATION", 9, DIMMER, fam=MONO)
        self.text(x + 478, y + 42, "HIT", 9, DIMMER, fam=MONO)
        row = y + 60
        for name, topic, loc, hit, status in GUESTS:
            col = status_color(status)
            self.text(x + 14, row, name, 11, WHITE if status != "DROPPED" else DIMMER, weight="normal")
            if status == "DROPPED":
                self.line(x + 14, row + 8, x + 14 + len(name) * 6.4, row + 8, fill=RED, width=1)
            self.text(x + 262, row, topic, 10, NN_CYAN, fam=MONO)
            self.text(x + 352, row, loc, 10, DIM, fam=MONO)
            self.text(x + 478, row, hit, 10, WHITE, fam=MONO)
            flash = status in ("PENDING", "DROPPED", "TENTATIVE")
            self.chip(x + w - 98, row - 3, status, col, w=86, size=9, flash=flash)
            row += 27.5

    def draw_assignments(self):
        x, y, w, h = 652, 122, 618, 470
        x = self.panel(x, y, w, h, "ASSIGNMENT BOARD  //  CORRESPONDENTS", NN_BLUE, right="DESK: NYC")
        row = y + 46
        for i, (name, title, loc, story, status) in enumerate(ASSIGNMENTS):
            col = status_color(status)
            self.rect(x + 8, row - 4, x + w - 8, row + 37, fill="#081629" if i % 2 else PANEL, outline="")
            lit = status != "LIVE" or self.blink(0.6)
            self.oval(x + 16, row + 7, x + 28, row + 19, fill=col if lit else blend(col, BG, 0.7), outline="")
            self.text(x + 38, row - 1, name, 13, WHITE)
            self.text(x + 38, row + 18, title + " CORRESPONDENT" if title not in ("DC BUREAU CHIEF", "POLITICAL EDITOR", "SPECIAL") else title,
                      8, DIMMER, fam=MONO)
            self.text(x + 238, row - 1, loc, 11, NN_CYAN, fam=MONO)
            self.text(x + 238, row + 17, story, 10, DIM, weight="normal")
            ci = self.checkin[i]
            self.text(x + 498, row + 19, "CHK %d:%02d" % divmod(ci, 60), 8,
                      RED if ci > 540 and self.blink(0.6) else DIMMER, anchor="ne", fam=MONO)
            self.chip(x + w - 104, row + 2, status, col, w=90, size=10, flash=status == "EN ROUTE")
            row += 42

    def draw_urgent(self):
        x, y, w, h = 652, 604, 618, 396
        x = self.panel(x, y, w, h, "⚠ URGENT  //  ASSIGNMENT DESK FEED", RED, right="AUTO-REFRESH", alert=True)
        row = y + 44
        for tag, txt, born, stamp in self.feed[:10]:
            age = self.now_ts - born
            fresh = age < 3.5
            if fresh:
                flash = self.blink(0.25)
                self.rect(x + 6, row - 3, x + w - 6, row + 30, fill=RED_D if flash else "#2a0610", outline=RED)
            tcol = RED if tag in ("FLASH", "STANDARDS") else (AMBER if tag in ("DESK", "HILL", "LEGAL", "PROD") else NN_CYAN)
            self.text(x + 14, row + 1, stamp, 10, DIM, fam=MONO)
            self.chip(x + 84, row - 1, tag, tcol, w=82, size=9)
            col = WHITE if fresh or tag == "FLASH" else "#c9d6ea"
            for k, ln in enumerate(textwrap.wrap(txt, 58)[:2]):
                self.text(x + 176, row + 1 + k * 14, ln, 10, col)
            row += 34.5
        if self.now_ts < self.shake_until:
            self.text(x + w - 16, y + h - 14, "● NEW ITEM  //  ACK REQUIRED", 10, RED, anchor="e", fam=MONO)

    # ------------------------------------------------ live program
    def _click(self, e):
        x1, y1, x2, y2 = self.pgm_box
        if x1 <= e.x <= x2 and y1 <= e.y <= y2:
            self.open_live()

    def _find_chromium(self):
        cands = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge"]
        for c in cands:
            p = shutil.which(c)
            if p:
                return p
        for p in ("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                  os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
                  os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
                  os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe"),
                  os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe")):
            if os.path.exists(p):
                return p
        return None

    def open_live(self):
        """Open the live stream; with Chrome/Edge, as a chromeless window parked over the PGM tile."""
        self.live_opened = self.now_ts
        x1, y1, x2, y2 = self.pgm_box
        rx, ry = self.root.winfo_rootx(), self.root.winfo_rooty()
        exe = self._find_chromium()
        if exe and x2 > x1:
            try:
                subprocess.Popen([exe, "--app=" + LIVE_URL,
                                  "--window-position=%d,%d" % (rx + x1, ry + y1),
                                  "--window-size=%d,%d" % (x2 - x1, y2 - y1)],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return
            except OSError:
                pass
        webbrowser.open(LIVE_URL)

    def draw_feeds(self):
        x, y, w, h = 1284, 122, 618, 262
        x = self.panel(x, y, w, h, "PROGRAM  //  INCOMING FEEDS", NN_BLUE, right="RX 1-8")
        now = show_now()

        # ---- PGM confidence monitor (16:9)
        mx, my, mw, mh = x + 10, y + 42, 344, 194
        self.pgm_box = (int(self.X(mx)), int(self.Y(my)), int(self.X(mx + mw)), int(self.Y(my + mh)))
        self.rect(mx - 3, my - 3, mx + mw + 3, my + mh + 3, fill="", outline=RED, width=max(1, 3 * self.s))
        self.rect(mx, my, mx + mw, my + mh, fill="#020509", outline="")
        # studio-ish backdrop
        for k in range(12):
            self.rect(mx, my + k * mh / 12, mx + mw, my + (k + 1) * mh / 12,
                      fill=blend("#0a1d3d", "#030812", k / 11), outline="")
        for k in range(6):
            lx = mx + ((self.now_ts * 6 + k * 70) % (mw + 60)) - 30
            self.line(lx, my + 8, lx + 40, my + mh * 0.62, fill="#0e2a55", width=2)
        # burn-ins
        frames = int(now.microsecond / 1e6 * 29.97)
        self.rect(mx + 6, my + 6, mx + 40, my + 22, fill=RED, outline="")
        self.text(mx + 23, my + 14, "PGM", 9, WHITE, anchor="center", fam=MONO)
        self.text(mx + mw / 2, my + 14, now.strftime("%H:%M:%S") + ";%02d" % frames, 10, WHITE, anchor="center", fam=MONO)
        self.text(mx + mw - 8, my + 14, "NEWSNATION", 9, WHITE, anchor="e")
        # lower third
        l3 = [("BREAKING NEWS", "U.S. F-16 DOWN NEAR STRAIT OF HORMUZ; PILOT RESCUED"),
              ("DEVELOPING", "FOUR DEPUTIES SHOT IN STANDOFF NEAR CONROE, TEXAS"),
              ("SHUTDOWN SHOWDOWN", "FUNDING DEADLINE DEC. 11 AS IRAN WAR SPLITS CONGRESS"),
              ("JUST IN", "ARMY EXECUTES FORT HOOD GUNMAN NIDAL HASAN")][int(self.now_ts / 8) % 4]
        ly = my + mh - 52
        self.rect(mx + 10, ly, mx + 116, ly + 14, fill=RED, outline="")
        self.text(mx + 14, ly + 7, l3[0], 7, WHITE, anchor="w")
        self.rect(mx + 10, ly + 14, mx + mw - 10, ly + 36, fill=WHITE, outline="")
        self.text(mx + 16, ly + 25, l3[1], 9, "#06204f", anchor="w")
        self.rect(mx + 10, ly + 36, mx + mw - 10, ly + 42, fill=NN_BLUE_D, outline="")
        # embedded audio L/R
        for ch in range(2):
            lv = self.vu[ch * 5]
            bx = mx + mw - 16 + ch * 6
            top = my + 30 + (1 - lv) * 70
            self.rect(bx, my + 30, bx + 4, my + 100, fill="#0d1a2c", outline="")
            self.rect(bx, top, bx + 4, my + 100, fill=GREEN if lv < 0.85 else AMBER, outline="")
        recent = self.now_ts - getattr(self, "live_opened", -99) < 4
        self.text(mx + 8, my + mh - 6, ("OPENING LIVE STREAM..." if recent else "YOUTUBE TV  \u25b8  CLICK OR [L] FOR LIVE"),
                  7, AMBER if recent else DIM, anchor="sw", fam=MONO)

        # ---- compact router
        rx0 = mx + mw + 12
        self.text(rx0, y + 40, "RX  SOURCE", 8, DIMMER, fam=MONO)
        self.text(x + w - 92, y + 40, "Mbps", 8, DIMMER, anchor="ne", fam=MONO)
        self.text(x + w - 14, y + 40, "STATE", 8, DIMMER, anchor="ne", fam=MONO)
        row = y + 56
        short = {"LOCKED": "LOCK", "ACQUIRING": "ACQ", "STANDBY": "STBY", "RECONNECT": "RECON"}
        for i, (rx, src, path, fmt, _r, _l, state, tally) in enumerate(FEEDS):
            dropped = self.now_ts < self.feed_drop_until[i]
            st = "RECONNECT" if dropped else state
            live = st == "LOCKED"
            if tally:
                self.rect(rx0, row - 1, rx0 + 26, row + 12, fill=RED if tally == "PGM" else GREEN, outline="")
                self.text(rx0 + 13, row + 5, tally, 7, WHITE, anchor="center", fam=MONO)
            else:
                self.text(rx0 + 13, row + 5, "%02d" % rx, 9, DIM, anchor="center", fam=MONO)
            self.text(rx0 + 32, row - 1, src, 9, WHITE if state != "STANDBY" else DIM)
            self.text(rx0 + 32, row + 11, path + " " + ("%d ms" % self.feed_lat[i] if live else ""), 7,
                      AMBER if live and self.feed_lat[i] > 1300 else DIMMER, fam=MONO)
            rate = self.feed_rate[i]
            self.text(x + w - 92, row + 1, ("%.1f" % rate) if live else "--", 9, WHITE, anchor="ne", fam=MONO)
            q = 0 if not live else 5 if path == "FIBER" else max(1, min(5, int(rate / f_nom(FEEDS[i]) * 5 + 0.5)))
            if st == "ACQUIRING":
                q = int(self.now_ts * 3) % 4
            for k in range(5):
                bx = x + w - 84 + k * 5
                self.rect(bx, row + 10 - k * 2.2, bx + 3, row + 12,
                          fill=(GREEN if q >= 4 else AMBER if q >= 2 else RED) if k < q else "#16202f", outline="")
            sc = {"LOCKED": GREEN, "ACQUIRING": AMBER, "STANDBY": DIM, "RECONNECT": RED}[st]
            if st not in ("ACQUIRING", "RECONNECT") or self.blink(0.6):
                self.text(x + w - 14, row + 1, short[st], 9, sc, anchor="ne", fam=MONO)
            row += 23
        # program loudness (ATSC A/85 target -24 LKFS)
        by = y + h - 18
        self.text(x + 14, by, "PGM LOUDNESS", 8, DIMMER, anchor="w", fam=MONO)
        bx1, bx2 = x + 98, x + w - 150
        lo, hi = -40.0, -10.0

        def px(v):
            return bx1 + (bx2 - bx1) * (min(hi, max(lo, v)) - lo) / (hi - lo)
        self.rect(bx1, by - 4, bx2, by + 4, fill="#0d1a2c", outline="")
        sv = self.lkfs_short
        self.rect(bx1, by - 4, px(sv), by + 4, fill=GREEN if sv < -20 else (AMBER if sv < -16 else RED), outline="")
        self.line(px(-24), by - 8, px(-24), by + 8, fill=WHITE, width=1)
        self.text(x + w - 14, by, "I %.1f  S %.1f LKFS" % (self.lkfs, sv), 9, WHITE, anchor="e", fam=MONO)

    def draw_unconfirmed(self):
        x, y, w, h = 1284, 396, 618, 304
        x = self.panel(x, y, w, h, "UNCONFIRMED  //  BEING EFFORTED", AMBER, right="DO NOT AIR")
        row = y + 46
        dots = "." * (1 + int(self.now_ts * 3) % 3)
        for i, (claim, note, have, need, owner) in enumerate(UNCONFIRMED):
            self.text(x + 14, row, claim, 12, WHITE)
            self.text(x + 14, row + 17, note, 9, DIM, weight="normal")
            self.text(x + w - 14, row, owner, 9, NN_CYAN, anchor="ne", fam=MONO)
            # sources pips
            for k in range(need):
                px = x + w - 150 + k * 18
                self.rect(px, row + 18, px + 12, row + 28, fill=GREEN if k < have else "#1a2638",
                          outline=AMBER if k >= have and self.blink(0.9, phase=i * 0.13) else "")
            self.text(x + w - 106, row + 17, f"{have}/{need} SRC", 9, AMBER, fam=MONO)
            # effort bar
            p = self.unconf_prog[i]
            self.rect(x + 14, row + 33, x + w - 14, row + 37, fill="#16202f", outline="")
            self.rect(x + 14, row + 33, x + 14 + (w - 28) * p, row + 37,
                      fill=AMBER if self.blink(1.4, 0.8, i * 0.2) else AMBER_D, outline="")
            if i == 0:
                self.text(x + w - 160, row + 18, "EFFORTING" + dots, 8, AMBER, anchor="ne", fam=MONO)
            row += 42

    def draw_weather(self):
        x, y, w, h = 1284, 712, 618, 288
        x = self.panel(x, y, w, h, "NATIONAL WEATHER  //  HEADLINES", "#00a3c4", right="WPC / NWS")
        # radar
        cx, cy, r = x + w - 98, y + 150, 82
        self.oval(cx - r, cy - r, cx + r, cy + r, fill="#04140f", outline="#0d5a3a", width=2)
        for rr in (r * 0.33, r * 0.66):
            self.oval(cx - rr, cy - rr, cx + rr, cy + rr, outline="#0b3a28")
        self.line(cx - r, cy, cx + r, cy, fill="#0b3a28")
        self.line(cx, cy - r, cx, cy + r, fill="#0b3a28")
        ang = (self.now_ts * 2.2) % (2 * math.pi)
        for k in range(14):
            a = ang - k * 0.05
            self.line(cx, cy, cx + math.cos(a) * r, cy - math.sin(a) * r,
                      fill=blend("#2bff9a", "#04140f", k / 14), width=2)
        for a, d, life in self.blips:
            bx, by = cx + math.cos(a) * r * d, cy - math.sin(a) * r * d
            col = blend(RED if d < 0.5 else AMBER, "#04140f", 1 - life)
            self.oval(bx - 4, by - 4, bx + 4, by + 4, fill=col, outline="")
        self.text(cx, cy + r + 12, "DOPPLER // CONUS", 8, "#2bff9a", anchor="center", fam=MONO)

        icons = {"SNOW": ("❄", "#bfe6ff"), "WIND": ("≈", NN_CYAN), "ICE": ("◆", "#9fd8ff"),
                 "SEVERE": ("⚡", AMBER), "WARM": ("☀", "#ff8a3d"), "RAIN": ("☂", NN_CYAN),
                 "TRACK": ("➤", DIM)}
        row = y + 46
        for i, (kind, txt) in enumerate(WEATHER):
            ic, col = icons[kind]
            hl = (int(self.now_ts / 2) % len(WEATHER)) == i
            if kind == "SEVERE" and self.blink(0.7):
                col = RED
            self.text(x + 16, row, ic, 13, col)
            self.text(x + 40, row + 1, kind, 8, col, fam=MONO)
            self.text(x + 98, row, txt, 10, WHITE if hl else "#c4d2e6", weight="bold" if hl else "normal", width=self.X(x + 400) - self.X(x + 98))
            row += 29

    def draw_ticker(self):
        y = 1014
        self.rect(0, y, BASE_W, BASE_H, fill=NN_BLUE_D, outline="")
        self.rect(0, y, BASE_W, y + 3, fill=NN_CYAN, outline="")
        # scrolling text (measure once per scale)
        key = ("tick", self.s)
        if key not in self.fonts:
            tmp = self.text(0, 0, self.ticker_text, 22, WHITE, anchor="w")
            bb = self.c.bbox(tmp)
            self.fonts[key] = (bb[2] - bb[0]) / self.s if bb else 4000
        tw = self.fonts[key]
        if self.ticker_x < -tw:
            self.ticker_x += tw
        for k in range(3):
            self.text(260 + self.ticker_x + k * tw, y + 34, self.ticker_text, 22, WHITE, anchor="w")
        # label block on top
        self.rect(0, y, 250, BASE_H, fill=RED if self.blink(1.0, 0.5) else "#c0101f", outline="")
        self.text(125, y + 34, "BREAKING", 26, WHITE, anchor="center")
        # mask overflow outside design area for letterboxed windows
        cw, ch = self.c.winfo_width(), self.c.winfo_height()
        if self.ox > 0:
            self.c.create_rectangle(0, 0, self.ox, ch, fill=BG, outline="")
            self.c.create_rectangle(cw - self.ox, 0, cw, ch, fill=BG, outline="")


def main():
    root = tk.Tk()
    root.title("NEWSNATION // EP CONTROL")
    root.configure(bg=BG)
    root.geometry("1600x900")
    if "--full" in sys.argv:
        root.attributes("-fullscreen", True)
    Dashboard(root, sound="--sound" in sys.argv)
    root.mainloop()


if __name__ == "__main__":
    main()
