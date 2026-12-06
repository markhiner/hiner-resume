#!/usr/bin/env python3
"""
NEWSNATION // EP CONTROL — browser dashboard launcher.

Serves ./web on localhost and opens it in your browser. Runs until Ctrl+C.

    python3 ep_dashboard.py            # opens in a Chrome/Edge app window (or default browser)
    python3 ep_dashboard.py --full     # kiosk / fullscreen
    python3 ep_dashboard.py --no-open  # just serve; open the printed URL yourself
    python3 ep_dashboard.py --port 9000

Dashboard keys: F fullscreen, Z enlarge PGM monitor, L open YouTube TV live, M PGM audio,
S alert tone, space fire alert. YouTube TV in the monitor needs chrome-helper/ (see README).
Standard library only.
"""

import functools
import http.server
import os
import shutil
import socketserver
import subprocess
import sys
import threading
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "web")


def arg_value(name, default):
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return default


def find_chromium():
    for c in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome", "msedge"):
        p = shutil.which(c)
        if p:
            return p
    for p in (
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%LocalAppData%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
    ):
        if os.path.exists(p):
            return p
    return None


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    if not os.path.isfile(os.path.join(WEB, "index.html")):
        sys.exit("Can't find %s\nKeep ep_dashboard.py next to its 'web' folder "
                 "(index.html, app.js, data.js, style.css)." % os.path.join(WEB, "index.html"))
    port = int(arg_value("--port", 8765))
    handler = functools.partial(QuietHandler, directory=WEB)
    try:
        httpd = Server(("127.0.0.1", port), handler)
    except OSError:
        httpd = Server(("127.0.0.1", 0), handler)
    url = "http://localhost:%d/" % httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    print("NEWSNATION EP CONTROL serving at", url, " (Ctrl+C to stop)")

    if "--no-open" not in sys.argv:
        exe = find_chromium()
        if exe:
            # Uses your normal browser profile, so a signed-in YouTube TV session carries over.
            cmd = [exe, "--app=" + url, "--window-size=1920,1080", "--autoplay-policy=no-user-gesture-required"]
            if "--full" in sys.argv:
                cmd.append("--start-fullscreen")
            subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            webbrowser.open(url)

    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        print("\nstopped")
        httpd.shutdown()


if __name__ == "__main__":
    main()
