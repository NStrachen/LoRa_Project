#!/usr/bin/env python3
"""
Pi collector for the SWARM capstone.

Listens to the Meshtastic board on USB, parses the Y4000 and Weather text
messages sent by board 1 over LoRa, and writes them into data.db using the
schema the webapp reads:

  readings(node_id, ts, rx_ts, lat, lon, param, depth_m, value)
  nodes(node_id, name, lat, lon, last_seen, snr, rssi)

Also accepts binary buoy packets on PRIVATE_APP (port 256, buoy_payload.h)
through gateway.handle_packet, so either firmware format ends up on the map.

The radio's USB port is found automatically, and the collector keeps going if
the board is unplugged or resets: it just waits and reconnects.

The param keys match params.py (light from the weather station is stored
as `lux`).

Fake GPS drifts a few meters NE per reading so the map shows movement.

Usage:
  python3 collector.py                  # find the radio automatically
  python3 collector.py /dev/ttyACM0     # or name the port yourself
  python3 collector.py --list           # show the serial ports it can see
"""

import json
import os
import re
import sqlite3
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import db        # noqa: E402  (shared schema + database location)
import gateway   # noqa: E402  (decoder for binary PRIVATE_APP packets)

try:
    import meshtastic.serial_interface
    import serial.tools.list_ports
    from pubsub import pub
except ImportError:
    print("The meshtastic library is missing. Start Meshmap with the launcher "
          "(run.py / Start Meshmap) and it is installed for you.", file=sys.stderr)
    sys.exit(1)


DB_PATH = db.DB_PATH                      # same file the webapp reads
STATUS_PATH = os.path.join(HERE, "collector_status.json")

# -------------------- field -> params.py key, scale --------------------
# Y4000 "Y4000 DO=7.5 pH=7.81 T=22.0C Cond=420 Turb=2.6 Chl=2.1"
Y4000_FIELDS = [
    (r"DO=(-?\d+\.?\d*)",   "do_mgl",       1.0),
    (r"pH=(-?\d+\.?\d*)",   "ph",           1.0),
    (r"T=(-?\d+\.?\d*)",    "water_temp",   1.0),
    (r"Cond=(-?\d+\.?\d*)", "conductivity", 1.0),
    (r"Turb=(-?\d+\.?\d*)", "turbidity",    1.0),
    (r"Chl=(-?\d+\.?\d*)",  "chlorophyll",  1.0),
]

# Weather "Weather T=21.0C RH=57% P=98.8kPa L=1 Wind=0.0m/s@0"
WEATHER_FIELDS = [
    (r"T=(-?\d+\.?\d*)",    "air_temp",   1.0),
    (r"RH=(\d+\.?\d*)",     "humidity",   1.0),
    (r"P=(\d+\.?\d*)",      "pressure",  10.0),   # kPa -> hPa
    (r"L=(\d+)",            "lux",        1.0),   # light intensity, lux
]

# -------------------- fake GPS drift (NE from Madison, WI) --------------------
DEFAULT_LAT = 43.07295
DEFAULT_LON = -89.40123
LAT_STEP    = 0.00002   # ~2.2 m north per reading
LON_STEP    = 0.00002   # ~1.6 m east per reading

# -------------------- radio auto-detection --------------------
# USB vendor IDs, best guess first. Boards with native USB (RAK4631, RAK11300,
# ESP32-S3) rank highest; plain USB-serial chips rank lower because RS485
# adapters use the same chips and we don't want to grab one of those.
RADIO_VIDS = {
    0x239A: (3, "RAK4631 / nRF52"),
    0x2E8A: (3, "RAK11300 / RP2040"),
    0x303A: (3, "ESP32-S3"),
    0x10C4: (2, "CP210x (Heltec, T-Beam)"),
    0x1A86: (1, "CH34x USB-serial"),
    0x0403: (0, "FTDI USB-serial (often an RS485 adapter)"),
}
SKIP_WORDS = ("bluetooth", "debug-console", "wlan")
CONNECT_TIMEOUT = 20    # seconds to wait for a board to answer
RESCAN_EVERY = 5        # seconds between scans while no radio is found


conn = None
cur  = None
db_lock = threading.Lock()
drift_counter = 0
status = {"state": "starting", "port": None, "board": None, "packets": 0,
          "last_packet": None, "message": ""}


def save_status(**changes):
    status.update(changes, updated=int(time.time()))
    tmp = STATUS_PATH + ".tmp"
    try:
        with open(tmp, "w") as f:
            json.dump(status, f)
        os.replace(tmp, STATUS_PATH)
    except OSError:
        pass


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def next_position():
    global drift_counter
    drift_counter += 1
    return (DEFAULT_LAT + drift_counter * LAT_STEP,
            DEFAULT_LON + drift_counter * LON_STEP)


def parse_message(text):
    """Return list of (param_key, value) from a text message."""
    parts = []
    if text.startswith("Y4000"):
        for pat, key, scale in Y4000_FIELDS:
            m = re.search(pat, text)
            if m:
                parts.append((key, float(m.group(1)) * scale))
    elif text.startswith("Weather"):
        for pat, key, scale in WEATHER_FIELDS:
            m = re.search(pat, text)
            if m:
                parts.append((key, float(m.group(1)) * scale))
        m = re.search(r"Wind=(-?\d+\.?\d*)m/s@(\d+)", text)
        if m:
            parts.append(("wind_speed", float(m.group(1))))
            parts.append(("wind_dir",   float(m.group(2))))
    return parts


def upsert_node(node_id, name, lat, lon, snr, rssi, now):
    cur.execute(
        "INSERT OR REPLACE INTO nodes "
        "(node_id, name, lat, lon, last_seen, snr, rssi) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (node_id, name, lat, lon, now, snr, rssi))


def insert_reading(node_id, ts, rx_ts, lat, lon, param, value):
    cur.execute(
        "INSERT OR IGNORE INTO readings "
        "(node_id, ts, rx_ts, lat, lon, param, depth_m, value) "
        "VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
        (node_id, ts, rx_ts, lat, lon, param, value))


def counted():
    save_status(packets=status["packets"] + 1, last_packet=int(time.time()))


def on_receive(packet, interface):
    if "decoded" not in packet:
        return
    d = packet["decoded"]

    # Binary buoy packets (buoy_payload.h on port 256)
    if d.get("portnum") == "PRIVATE_APP":
        with db_lock:
            stored = gateway.handle_packet(conn, packet, interface)
        if stored:
            counted()
        return

    if d.get("portnum") != "TEXT_MESSAGE_APP":
        return
    text = d.get("text", "")
    if not (text.startswith("Y4000") or text.startswith("Weather")):
        return

    from_num = packet.get("from", 0)
    node_id  = f"!{from_num:08x}"
    snr      = packet.get("rxSnr")
    rssi     = packet.get("rxRssi")
    now      = int(time.time())

    # Friendly name from mesh node DB if we have it
    name = node_id
    try:
        nodes_by_num = getattr(interface, "nodesByNum", {}) or {}
        n = nodes_by_num.get(from_num)
        if n and "user" in n:
            name = n["user"].get("longName") or node_id
    except Exception:
        pass

    parts = parse_message(text)
    if not parts:
        log(f"unparsed: {text}")
        return

    lat, lon = next_position()
    with db_lock:
        upsert_node(node_id, name, lat, lon, snr, rssi, now)
        for key, value in parts:
            insert_reading(node_id, now, now, lat, lon, key, value)
        conn.commit()
    counted()

    summary = ", ".join(f"{k}={v:g}" for k, v in parts)
    log(f"{name}  ({lat:.6f},{lon:.6f})  {summary}")


# -------------------- finding and holding the radio --------------------
def candidate_ports():
    """Serial ports that might be a Meshtastic board, best first."""
    found = []
    for p in serial.tools.list_ports.comports():
        text = f"{p.device} {p.description or ''} {p.manufacturer or ''} {p.product or ''}".lower()
        if any(w in text for w in SKIP_WORDS):
            continue
        if p.vid is None:
            # Linux built-in UARTs (ttyS0, ttyAMA0) have no USB id: never a USB radio
            continue
        score, board = RADIO_VIDS.get(p.vid, (1, p.description or "USB serial"))
        if "rak" in text or "meshtastic" in text:
            score = max(score, 3)
        if "acm" in text or "usbmodem" in text:     # native-USB boards show up like this
            score += 0.5
        found.append((score, p.device, board))
    found.sort(key=lambda x: -x[0])
    return found


def open_radio(port_arg):
    """Connect to the given port, or try the candidates in order. Returns (iface, port, board)."""
    if port_arg:
        tries = [(9, port_arg, "chosen port")]
    else:
        # rank-0 ports (FTDI) are usually RS485 adapters: only used if named explicitly
        tries = [c for c in candidate_ports() if c[0] >= 1]
    for _, port, board in tries:
        log(f"trying {port} ({board}) ...")
        save_status(state="connecting", port=port, board=board, message=f"Trying {port}")
        try:
            iface = meshtastic.serial_interface.SerialInterface(port, timeout=CONNECT_TIMEOUT)
            return iface, port, board
        except Exception as e:
            msg = str(e) or e.__class__.__name__
            if "lock" in msg.lower() or "busy" in msg.lower():
                msg += "  (another program has the radio open; close it)"
            log(f"  no Meshtastic radio on {port}: {msg}")
    return None, None, None


def main():
    global conn, cur
    import signal
    # the launcher stops us with SIGTERM: treat it like Ctrl+C so the status file says "stopped"
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    args = [a for a in sys.argv[1:] if not a.startswith("-")]
    if "--list" in sys.argv:
        for score, port, board in candidate_ports():
            print(f"{port:28} {board}  (rank {score})")
        return
    port_arg = args[0] if args else os.environ.get("MESHMAP_RADIO_PORT")

    db.connect(DB_PATH).close()           # creates the tables on a fresh install
    # meshtastic calls on_receive from its own thread, hence check_same_thread=False
    conn = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row        # gateway.handle_packet reads rows by name
    cur  = conn.cursor()

    lost = threading.Event()
    pub.subscribe(on_receive, "meshtastic.receive")
    pub.subscribe(lambda interface=None: lost.set(), "meshtastic.connection.lost")

    log(f"Collector writing to {DB_PATH}")
    save_status(state="searching", message="Looking for the radio")
    waiting_said = False
    try:
        while True:
            iface, port, board = open_radio(port_arg)
            if not iface:
                if not waiting_said:
                    log("No radio found yet. Plug in the RAK board; I'll keep looking.")
                    waiting_said = True
                save_status(state="searching", port=None, board=None,
                            message="No radio found. Plug in the RAK board.")
                time.sleep(RESCAN_EVERY)
                continue
            waiting_said = False
            lost.clear()
            me = ""
            try:
                me = iface.getLongName() or ""
            except Exception:
                pass
            log(f"connected to radio on {port}{'  (' + me + ')' if me else ''}. Listening...")
            save_status(state="connected", port=port, board=board, radio_name=me,
                        message=f"Listening on {port}")
            while not lost.wait(10):
                save_status()                       # heartbeat for the webapp
            log("lost the radio (unplugged or reset). Reconnecting...")
            save_status(state="searching", message="Radio disconnected. Reconnecting.")
            try:
                iface.close()
            except Exception:
                pass
            time.sleep(2)
    except KeyboardInterrupt:
        log("Stopped.")
    finally:
        save_status(state="stopped", message="Collector stopped")
        try:
            conn.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
