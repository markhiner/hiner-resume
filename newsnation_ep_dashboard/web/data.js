// Content for the EP dashboard. Built from news reported Friday, Dec. 5, 2026.
// Edit freely; app.js reads these globals.

window.CONFIG = {
  displayDate: { y: 2026, m: 12, d: 5 },   // pinned show date; time-of-day is live NYC time
  targetHour: 19,                           // countdown to next weekday 19:00 ET
  liveUrl: "https://tv.youtube.com/watch/sljK5vlTcRk?vp=0gEEEgIwAQ%3D%3D",
  // PGM tile tries these in order, then falls back to a program slate
  pgmSources: [
    { label: "YOUTUBE TV", embed: "https://www.youtube.com/embed/sljK5vlTcRk" },
    { label: "NEWSNATION YT LIVE", embed: "https://www.youtube.com/embed/live_stream?channel=UCCjG8NtOig0USdrT5D1FpxQ" },
  ],
};

window.PITCHES = [
  ["HORMUZ JET DOWN", "USAF F-16 lost near Strait of Hormuz; pilot rescued. Shootdown vs. friendly fire?", "A-BLOCK LEAD", "APPROVED"],
  ["SHUTDOWN CLOCK", "Dec. 11 funding cliff; Dems push Iran war limits into stopgap talks", "A-BLOCK", "APPROVED"],
  ["FIRING SQUAD", "Army executes Fort Hood gunman Nidal Hasan; first military execution since 1961", "A-BLOCK", "APPROVED"],
  ["CONROE STANDOFF", "4 Montgomery Co. deputies shot in hostage standoff; gunman killed", "B-BLOCK", "APPROVED"],
  ["JOBS SHOCK", "Payrolls -6K vs. +86K est.; Nasdaq -2.4%, AI selloff erases week", "B-BLOCK", "PITCHED"],
  ["NVIDIA LATE FILING", "Shares -8% on delayed quarterly filing; Huang chip-smuggling testimony", "B-BLOCK", "HOLD"],
  ["BOLTON SENTENCED", "Fmr. NSA John Bolton gets 6 months in classified-docs case", "C-BLOCK", "APPROVED"],
  ["ISRAEL DEADLINE", "Dec. 6 coalition deadline; Knesset dissolution, Eisenkot vs. Netanyahu", "C-BLOCK", "APPROVED"],
  ["WALTZ TO PODIUM", "UN Amb. Mike Waltz named next WH press secretary, starting 2027", "C-BLOCK", "PITCHED"],
  ["LETTUCE OUTBREAK", "FDA: 12,883 Cyclospora cases in 21 states tied to iceberg lettuce", "D-BLOCK", "PITCHED"],
  ["KENNEDY CTR DARK", "Judge clears two-year Kennedy Center closure for renovation", "D-BLOCK", "HOLD"],
  ["UNDERWATER UFOs", "Promo: Reality Check w/ Ross Coulthart, Sat 8p ET", "TEASE", "PROMO"],
];

window.GUESTS = [
  ["Ret. USAF Lt. Gen. (fighter ops)", "HORMUZ", "REMOTE/DC", "19:06", "CONFIRMED"],
  ["Fmr. CENTCOM planner", "HORMUZ", "PHONER", "19:14", "HOLD"],
  ["Senate Armed Svcs. member (D)", "WAR PWRS", "CAP CAM", "19:22", "PENDING"],
  ["House Approps. member (R)", "SHUTDOWN", "STUDIO DC", "19:24", "CONFIRMED"],
  ["Fmr. Army JAG prosecutor", "HASAN", "REMOTE/TX", "19:31", "CONFIRMED"],
  ["Fort Hood survivors' attorney", "HASAN", "SKYPE", "19:33", "TENTATIVE"],
  ["Montgomery Co. Sheriff PIO", "CONROE", "PHONER", "19:38", "CONFIRMED"],
  ["Wall St. chief economist", "JOBS", "STUDIO NYC", "19:42", "CONFIRMED"],
  ["Semiconductor analyst", "NVIDIA", "REMOTE/SF", "19:45", "DROPPED"],
  ["Fmr. natsec official", "BOLTON", "REMOTE/VA", "19:48", "PENDING"],
  ["Israeli political analyst", "ISRAEL", "JERUSALEM", "19:51", "CONFIRMED"],
  ["Food-safety epidemiologist", "LETTUCE", "SKYPE", "19:55", "CONFIRMED"],
];

window.ASSIGNMENTS = [
  ["CORY SMITH", "WASHINGTON CORRESPONDENT", "PENTAGON", "F-16 down near Hormuz", "LIVE"],
  ["JOE KHALIL", "SR. WASHINGTON CORRESPONDENT", "CAPITOL HILL", "Shutdown / Iran war limits", "LIVE"],
  ["LIBBEY DEAN", "WHITE HOUSE CORRESPONDENT", "NORTH LAWN", "WH reax: Hormuz, Waltz pick", "STANDBY"],
  ["ROBERT SHERMAN", "INTERNATIONAL CORRESPONDENT", "TEL AVIV", "Israel govt deadline / Iran", "SAT 19:04"],
  ["BRIAN ENTIN", "SR. NATIONAL CORRESPONDENT", "CONROE, TX", "Deputies shot in standoff", "EN ROUTE"],
  ["ALI BRADLEY", "SR. BORDER CORRESPONDENT", "SAN ANTONIO, TX", "ICE pursuit shooting", "LIVE"],
  ["JESSICA KARTALIJA", "NATIONAL CORRESPONDENT", "KILLEEN, TX", "Hasan execution reax", "PKG CUT"],
  ["MIKE VIQUEIRA", "DC BUREAU CHIEF", "DC BUREAU", "Bolton sentencing", "TAPED"],
  ["CHRIS STIREWALT", "POLITICAL EDITOR", "DC STUDIO", "Shutdown math / 2027 House", "STUDIO"],
  ["ROSS COULTHART", "SPECIAL", "NYC", "Reality Check: Underwater UFOs", "PROMO"],
];

window.TALENT = [["VITTERT", true], ["VARGAS", true], ["PAVLICH", true], ["WEBER", true],
                 ["McSHANE", true], ["BERLIE", true], ["M. MARTIN", false]];

window.URGENT_POOL = [
  ["FLASH", "CENTCOM: F-16 PILOT RECOVERED NEAR HORMUZ - CAUSE UNDER INVESTIGATION"],
  ["DESK", "PENTAGON SOURCE SAYS LIKELY IRANIAN MISSILE - NEED 2ND SOURCE BEFORE AIR"],
  ["STANDARDS", "DO NOT CALL HORMUZ A 'SHOOTDOWN' ON AIR UNTIL CONFIRMED"],
  ["WIRE", "ARMY: NIDAL HASAN PRONOUNCED DEAD 13:17 - FULL STATEMENT IN SYSTEM"],
  ["DESK", "MONTGOMERY CO. SO: 4 DEPUTIES SHOT NEAR CONROE, SUSPECT DEAD - PRESSER TBD"],
  ["FEED", "SAT TRUCK 3 RE-ROUTED TO CONROE - WINDOW 18:30-19:30 ET"],
  ["HILL", "LEADERSHIP AIDES: STOPGAP TALKS 'ONGOING' AHEAD OF DEC 11 DEADLINE"],
  ["DESK", "SAN ANTONIO: MAN WOUNDED IN ICE PURSUIT SHOOTING - BRADLEY ON SCENE"],
  ["WIRE", "NVIDIA EXPECTS TO FILE WITHIN SEC 5-DAY EXTENSION (DEC 9)"],
  ["LEGAL", "BOLTON SENTENCING SOT CLEARED TO AIR"],
  ["GFX", "JOBS FULLSCREEN UPDATED: -6K ACTUAL / +86K EST"],
  ["FOREIGN", "ISRAEL: DEC 6 COALITION DEADLINE - KNESSET DISSOLUTION WATCH"],
  ["WIRE", "CHINA TUNNEL FIRE: DEATH TOLL RISES TO 26"],
  ["WIRE", "RUSSIA: EXPLOSION AT NUCLEAR RESEARCH CENTER, 5 KILLED"],
  ["WX", "WPC: HEAVY SNOW INTER-MOUNTAIN WEST / FRONT RANGE THRU SUNDAY"],
  ["WIRE", "OECD RAISES 2026 GLOBAL GROWTH FORECAST TO 3.2%"],
  ["DESK", "WH: WALTZ TO TAKE PODIUM IN 2027 - TIMING OF HANDOFF UNCLEAR, EFFORTING"],
  ["FEED", "TEL AVIV POOL FEED UP ON RX 7 - SHERMAN HIT CONFIRMED 19:04"],
  ["FLASH", "IRAN STATE MEDIA CLAIMS SECOND U.S. JET HIT - UNCONFIRMED"],
  ["PROD", "A-BLOCK HEAVY BY 0:45 - TRIM CONROE VO/SOT TO 0:30"],
];

window.UNCONFIRMED = [
  ["F-16 brought down by Iranian missile", "US official via WaPo; CENTCOM silent", 1, 2, "C. SMITH"],
  ["Friendly-fire engagement over Hormuz", "Single mil. source, not authorized", 1, 2, "PENTAGON"],
  ["Second U.S. aircraft struck", "Iranian state claim only", 0, 2, "INTL DESK"],
  ["Stopgap deal caps Iran ops funding", "Senate aide; leadership denies", 1, 2, "J. KHALIL"],
  ["Conroe gunman identified", "Scanner chatter only - HOLD", 0, 2, "B. ENTIN"],
  ["Fed hike locked for Dec. 9", "Street chatter, no Fed source", 0, 2, "BIZ DESK"],
];

window.WEATHER = [
  ["SNOW", "Heavy snow: Inter-Mountain West & Front Range through Sunday"],
  ["SNOW", "Colorado's northern mountains: up to a foot by Sunday afternoon"],
  ["WIND", "Nebraska: rain, gusts to 45 mph; changing to snow in the west"],
  ["ICE", "Red River Valley: freezing rain / snow mix Sat night into Sun"],
  ["SEVERE", "Severe thunderstorm risk across the Southeast on Sunday"],
  ["WARM", "Super El Niño warmth: Boston near 60°F Saturday"],
  ["RAIN", "Upper Midwest: rain, not snow - polar jet stays north"],
  ["TRACK", "Storm exits the East Coast Monday, Dec. 7"],
];

window.TICKER = [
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
];

window.FEEDS = [
  // rx, source, path, nominal Mbps, nominal latency ms, state, tally
  [1, "STUDIO B NYC", "FIBER", 145.0, 12, "LOCKED", "PGM"],
  [2, "DC BUREAU CAM 2", "FIBER", 145.0, 18, "LOCKED", "PVW"],
  [3, "PENTAGON POOL", "FIBER", 50.0, 22, "LOCKED", ""],
  [4, "CAPITOL HILL LU-12", "BONDED", 6.5, 1100, "LOCKED", ""],
  [5, "SAN ANTONIO LU-07", "BONDED", 5.0, 1400, "LOCKED", ""],
  [6, "CONROE SNG-3", "KU SAT", 18.0, 620, "ACQUIRING", ""],
  [7, "TEL AVIV POOL", "IP/SRT", 20.0, 280, "LOCKED", ""],
  [8, "WH NORTH LAWN", "FIBER", 50.0, 15, "STANDBY", ""],
];
