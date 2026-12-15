#!/usr/bin/env python3
"""
Meshmap launcher: starts the collector (radio -> database) and the webapp
(database -> map + dashboard) together, and opens the browser.

Normally you don't run this directly: double-click
    Start Meshmap.command   (Mac)
    Start Meshmap.bat       (Windows)
    start.sh / the Meshmap desktop icon   (Raspberry Pi / Linux)

First run sets itself up (creates .venv and installs the meshtastic library),
which takes a minute or two and needs internet once. After that it starts
straight away.

Options:
    --radio PORT     use this serial port instead of finding the radio itself
    --no-browser     don't open a browser (e.g. when started over SSH)
    --web-only       only the webapp, no collector
    --simulate       demo mode: also start the simulated Lake Mendota buoys (they
                     write to the separate simulated database) and open the page
                     on Simulated. The collector still runs for the real radio.
    --web-port N     webapp port (default 8000)
"""
import argparse
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, ".venv")
VENV_PY = os.path.join(VENV, "Scripts", "python.exe") if os.name == "nt" else os.path.join(VENV, "bin", "python")
REQUIREMENTS = os.path.join(HERE, "requirements.txt")


def say(msg=""):
    print(msg, flush=True)


# ---------------------------------------------------------------- setup
def in_venv():
    return os.path.abspath(sys.prefix) == os.path.abspath(VENV)


def have_meshtastic(py):
    return subprocess.call([py, "-c", "import meshtastic, serial"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0


def setup_and_reexec():
    """Make sure .venv exists with the meshtastic library, then restart inside it."""
    if in_venv():
        return
    if not os.path.exists(VENV_PY):
        say("First-time setup: creating a private Python environment (.venv) ...")
        if subprocess.call([sys.executable, "-m", "venv", VENV]) != 0:
            say("Could not create .venv. On a Raspberry Pi run:  sudo apt install -y python3-venv")
            say("Continuing without the collector (map only).")
            return
    if not have_meshtastic(VENV_PY):
        say("Installing the meshtastic library (one time, needs internet, ~1-2 min) ...")
        # Some Macs have pip set to "user installs" globally, which breaks installs into .venv
        pip_env = dict(os.environ, PIP_USER="0", PIP_REQUIRE_VIRTUALENV="0")
        pip_env.pop("PYTHONUSERBASE", None)
        subprocess.call([VENV_PY, "-m", "pip", "install", "-q", "--upgrade", "pip"], env=pip_env)
        if subprocess.call([VENV_PY, "-m", "pip", "install", "-q", "-r", REQUIREMENTS], env=pip_env) != 0:
            say("Couldn't install the meshtastic library (see the error above). Starting the map only;")
            say("the collector needs it. Fix the problem and start Meshmap again.")
    os.execv(VENV_PY, [VENV_PY, os.path.abspath(__file__)] + sys.argv[1:])


# ---------------------------------------------------------------- helpers
def lan_addresses():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))           # no packet is sent; just picks the outgoing interface
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    return sorted(ips)


def server_answers(port, timeout=1.0):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/config", timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


def pump(proc, tag):
    for line in iter(proc.stdout.readline, ""):
        line = line.rstrip()
        if line:
            say(f"{tag} {line}")


class Child:
    """A program we keep running, restarting it if it crashes."""

    def __init__(self, tag, cmd, env):
        self.tag, self.cmd, self.env, self.proc = tag, cmd, env, None

    def start(self):
        self.proc = subprocess.Popen(self.cmd, cwd=HERE, env=self.env, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, bufsize=1)
        threading.Thread(target=pump, args=(self.proc, self.tag), daemon=True).start()

    def check(self):
        if self.proc and self.proc.poll() is not None:
            say(f"{self.tag} stopped unexpectedly (code {self.proc.returncode}); restarting in 5 s")
            time.sleep(5)
            self.start()

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(5)
            except subprocess.TimeoutExpired:
                self.proc.kill()


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser(description="Start the Meshmap collector and webapp")
    ap.add_argument("--radio", help="serial port of the RAK board (default: find it)")
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--web-only", action="store_true")
    ap.add_argument("--simulate", action="store_true")
    ap.add_argument("--web-port", type=int, default=int(os.environ.get("MESHMAP_PORT", "8000")))
    args = ap.parse_args()

    if not args.web_only:
        setup_and_reexec()
    py = sys.executable
    env = dict(os.environ, PYTHONUNBUFFERED="1", MESHMAP_PORT=str(args.web_port))
    if args.radio:
        env["MESHMAP_RADIO_PORT"] = args.radio
    if args.simulate:
        env["MESHMAP_SIM_AUTOSTART"] = "1"

    say("=" * 60)
    say(" Meshmap: buoy collector + map")
    say("=" * 60)

    if server_answers(args.web_port):
        say(f"Meshmap is already running on this computer (port {args.web_port}).")
        say("If it's the background service, see the radio log with:  journalctl -u meshmap -f")
        if not args.no_browser:
            webbrowser.open(f"http://localhost:{args.web_port}")
        return


    children = [Child("[web]      ", [py, os.path.join("webapp", "server.py"), "--no-browser"], env)]
    if not args.web_only:
        if have_meshtastic(py):
            children.append(Child("[collector]", [py, os.path.join("collector", "collector.py")], env))
        else:
            say("[collector] meshtastic library missing: running the map only.")
    for c in children:
        c.start()

    for _ in range(50):
        if server_answers(args.web_port, 0.3):
            break
        time.sleep(0.2)
    say("")
    say(f" Map & dashboard on this computer:  http://localhost:{args.web_port}")
    for ip in lan_addresses():
        say(f" From other devices on the network: http://{ip}:{args.web_port}")
    say(" Radio packets (and [sim] simulator lines) show up below.")
    say(" Press Ctrl+C (or close this window) to stop.")
    say("")
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(f"http://localhost:{args.web_port}")).start()

    try:
        while True:
            time.sleep(2)
            for c in children:
                c.check()
    except KeyboardInterrupt:
        say("\nStopping ...")
    finally:
        for c in children:
            c.stop()
        say("Stopped.")


if __name__ == "__main__":
    main()
