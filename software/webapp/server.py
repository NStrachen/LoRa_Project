"""
Web server: JSON API + the map page (static/).

Uses only Python's built-in libraries -- nothing to install.

    python server.py                 # opens http://localhost:8000 in your browser
    python server.py --no-browser    # don't open a browser (used on the Pi)

Settings (environment variables, all optional):
    MESHMAP_DB         path to the SQLite file        (default: ./data.db)
    MESHMAP_TITLE      title shown on the map page    (default: "Buoy Network")
    MESHMAP_INTERVAL   expected minutes between packets per node (default: 30)
                       -- used to flag buoys that have gone quiet
    MESHMAP_PORT       web port                       (default: 8000)
"""
import csv
import io
import json
import mimetypes
import os
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
COLLECTOR = os.path.join(os.path.dirname(HERE), "collector")
sys.path.insert(0, COLLECTOR)   # db.py and params.py are shared with the collector

import db                          # noqa: E402
from params import BY_KEY, PARAMS  # noqa: E402

import simulate                    # noqa: E402  (simulator settings + its database path)

STATUS_PATH = os.path.join(COLLECTOR, "collector_status.json")
SIM_STATUS_PATH = simulate.STATUS_PATH
SIM_DB = simulate.SIM_DB
OVERLAYS = os.path.join(HERE, "static", "overlays")
SETTINGS_PATH = os.path.join(HERE, "settings.json")
SETTINGS_DEFAULTS = {"lakes_enabled": False}

# Extra per-buoy info kept by the webapp (the collector never touches it), one table per database.
META_SQL = "CREATE TABLE IF NOT EXISTS node_meta (node_id TEXT PRIMARY KEY, lake TEXT)"
STATIC = os.path.join(HERE, "static")
TITLE = os.environ.get("MESHMAP_TITLE", "Buoy Network")
INTERVAL_MIN = int(os.environ.get("MESHMAP_INTERVAL", "30"))
PORT = int(os.environ.get("MESHMAP_PORT", "8000"))

# Windows sometimes maps these wrongly in the registry, which stops the page loading
for ext, typ in ((".js", "application/javascript"), (".css", "text/css"), (".html", "text/html"),
                 (".png", "image/png"), (".svg", "image/svg+xml")):
    mimetypes.add_type(typ, ext)


class HTTPError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code, self.msg = code, msg


def dbpath(q):
    """?src=sim reads the simulated database; anything else reads the real one."""
    return SIM_DB if (q or {}).get("src") == "sim" else db.DB_PATH


def con(q=None):
    c = sqlite3.connect(dbpath(q), timeout=30)
    c.row_factory = sqlite3.Row
    return c


def window(q):
    start, end = q.get("start"), q.get("end")
    return (int(start) if start else 0), (int(end) if end else int(time.time()) + 86400)


def depth_sql(q):
    """SQL fragment + args selecting one depth (or surface sensors when no depth given)."""
    d = q.get("depth")
    if not d:
        return "depth_m IS NULL", []
    return "ABS(depth_m - ?) < 0.01", [float(d)]


def need(q, name):
    if not q.get(name):
        raise HTTPError(400, f"missing '{name}'")
    return q[name]


def check_param(q):
    p = need(q, "param")
    if p not in BY_KEY:
        raise HTTPError(404, f"unknown parameter '{p}'")
    return p


# ---------------------------------------------------------------------------
# API endpoints: each takes the query dict and returns JSON-able data
_params_cache = {}


def api_config(q):
    return {"title": TITLE, "interval_min": INTERVAL_MIN,
            "default_source": "sim" if os.environ.get("MESHMAP_SIM_AUTOSTART") == "1" else "real"}


def api_params(q):
    """Every known parameter, with the depths that actually have data."""
    key = dbpath(q)
    cache = _params_cache.setdefault(key, {"t": 0, "data": None, "ver": None})
    with con(q) as c:                       # refresh whenever rows were added or removed
        ver = tuple(c.execute("SELECT MAX(id), COUNT(*) > 0 FROM readings").fetchone())
    if cache["ver"] != ver or time.time() - cache["t"] > 300:
        cache["ver"] = ver
        with con(q) as c:
            rows = c.execute("SELECT param, depth_m FROM readings GROUP BY param, depth_m").fetchall()
        have = {}
        for r in rows:
            have.setdefault(r["param"], []).append(r["depth_m"])
        out = []
        for pid in sorted(PARAMS):
            p = dict(BY_KEY[PARAMS[pid][0]])
            depths = have.get(p["key"])
            p["has_data"] = depths is not None
            p["depths"] = sorted(d for d in (depths or []) if d is not None)
            p["surface"] = depths is not None and None in depths
            out.append(p)
        cache.update(t=time.time(), data=out)
    return cache["data"]


def api_nodes(q):
    day_ago = int(time.time()) - 86400
    with con(q) as c:
        c.execute(META_SQL)
        rows = c.execute("""
            SELECT n.*, m.lake,
              (SELECT MAX(ts) FROM readings r WHERE r.node_id = n.node_id) AS last_ts,
              (SELECT value FROM readings r WHERE r.node_id = n.node_id AND param = 'battery_v'
                 ORDER BY ts DESC LIMIT 1) AS battery_v,
              (SELECT COUNT(DISTINCT ts) FROM readings r WHERE r.node_id = n.node_id
                 AND ts >= ?) AS pkts_24h
            FROM nodes n LEFT JOIN node_meta m ON m.node_id = n.node_id
            ORDER BY COALESCE(n.name, n.node_id)""", (day_ago,)).fetchall()
    return [dict(r) for r in rows]


def api_points(q):
    """Readings of one parameter with their positions. latest=true -> newest per buoy."""
    param = check_param(q)
    t0, t1 = window(q)
    dsql, dargs = depth_sql(q)
    base = f"param = ? AND {dsql} AND ts BETWEEN ? AND ? AND lat IS NOT NULL"
    args = [param, *dargs, t0, t1]
    with con(q) as c:
        if q.get("latest") in ("true", "1"):
            sql = f"""SELECT r.node_id, r.ts, r.lat, r.lon, r.value FROM readings r
                      JOIN (SELECT node_id, MAX(ts) mt FROM readings WHERE {base} GROUP BY node_id) m
                        ON r.node_id = m.node_id AND r.ts = m.mt
                      WHERE r.param = ? AND {dsql.replace('depth_m', 'r.depth_m')}"""
            rows = c.execute(sql, args + [param, *dargs]).fetchall()
        else:
            rows = c.execute(f"SELECT node_id, ts, lat, lon, value FROM readings WHERE {base} ORDER BY ts",
                             args).fetchall()
    return [[r["node_id"], r["ts"], round(r["lat"], 6), round(r["lon"], 6), round(r["value"], 4)] for r in rows]


def api_tracks(q):
    """Drift path of each buoy: one position per packet."""
    t0, t1 = window(q)
    with con(q) as c:
        rows = c.execute("""SELECT node_id, ts, MIN(lat) lat, MIN(lon) lon FROM readings
                            WHERE ts BETWEEN ? AND ? AND lat IS NOT NULL
                            GROUP BY node_id, ts ORDER BY node_id, ts""", (t0, t1)).fetchall()
    out = {}
    for r in rows:
        out.setdefault(r["node_id"], []).append([r["ts"], round(r["lat"], 6), round(r["lon"], 6)])
    return out


def api_packet(q):
    """Everything one buoy sent in one transmission."""
    node_id, ts = need(q, "node_id"), int(need(q, "ts"))
    with con(q) as c:
        rows = c.execute("""SELECT param, depth_m, value, lat, lon FROM readings
                            WHERE node_id = ? AND ts = ? ORDER BY param, depth_m""", (node_id, ts)).fetchall()
    if not rows:
        raise HTTPError(404, "no such packet")
    return {"node_id": node_id, "ts": ts, "lat": rows[0]["lat"], "lon": rows[0]["lon"],
            "values": [[r["param"], r["depth_m"], r["value"]] for r in rows]}


def api_series(q):
    node_id, param = need(q, "node_id"), check_param(q)
    t0, t1 = window(q)
    dsql, dargs = depth_sql(q)
    with con(q) as c:
        rows = c.execute(f"""SELECT ts, value FROM readings WHERE node_id = ? AND param = ?
                             AND {dsql} AND ts BETWEEN ? AND ? ORDER BY ts""",
                         [node_id, param, *dargs, t0, t1]).fetchall()
    return [[r["ts"], round(r["value"], 4)] for r in rows]


def export_csv(q):
    """One row per transmission, one column per parameter/depth. Opens in Excel."""
    t0, t1 = window(q)
    with con(q) as c:
        names = {r["node_id"]: r["name"] for r in c.execute("SELECT node_id, name FROM nodes")}
        rows = c.execute("""SELECT node_id, ts, lat, lon, param, depth_m, value FROM readings
                            WHERE ts BETWEEN ? AND ? ORDER BY ts, node_id""", (t0, t1)).fetchall()
    order = {PARAMS[i][0]: i for i in PARAMS}
    cols, packets = {}, {}
    for r in rows:
        p = BY_KEY.get(r["param"])
        if p is None:
            continue
        unit = f" ({p['unit']})" if p["unit"] else ""
        col = p["label"] + (f" @ {r['depth_m']:g} m" if r["depth_m"] is not None else "") + unit
        cols[col] = (order[r["param"]], r["depth_m"] if r["depth_m"] is not None else -1)
        pk = packets.setdefault((r["ts"], r["node_id"]), {"lat": r["lat"], "lon": r["lon"]})
        pk[col] = r["value"]
    colnames = sorted(cols, key=cols.get)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["time_utc", "node_id", "name", "latitude", "longitude", *colnames])
    for (ts, nid), pk in packets.items():
        w.writerow([time.strftime("%Y-%m-%d %H:%M:%S", time.gmtime(ts)), nid, names.get(nid) or "",
                    pk["lat"], pk["lon"], *[("" if pk.get(cn) is None else round(pk[cn], 4)) for cn in colnames]])
    return buf.getvalue()


DASH_POINTS = 180    # max points per line in dashboard charts


def api_dashboard(q):
    """Everything the dashboard needs in one go: downsampled series per buoy,
    latest value per buoy, and min/avg/max for the chosen period."""
    t0, t1 = window(q)
    with con(q) as c:
        first = c.execute("SELECT MIN(ts) FROM readings WHERE ts BETWEEN ? AND ?", (t0, t1)).fetchone()[0]
        if first is None:
            return {"start": t0, "end": t1, "series": {}, "latest": {}, "stats": {}}
        last = min(t1, int(time.time()))
        bucket = max(1, (last - max(t0, first)) // DASH_POINTS)
        rows = c.execute("""
            SELECT node_id, param, depth_m, ts / ? AS b, MAX(ts) AS t, AVG(value) AS v
            FROM readings WHERE ts BETWEEN ? AND ? AND param != 'wind_dir'
            GROUP BY node_id, param, depth_m, b ORDER BY t""", (bucket, t0, t1)).fetchall()
        # angles can't be averaged (350 and 10 would give 180), so take the last value
        wind = c.execute("""
            SELECT node_id, param, depth_m, ts / ? AS b, MAX(ts) AS t, value AS v
            FROM readings WHERE ts BETWEEN ? AND ? AND param = 'wind_dir'
            GROUP BY node_id, b ORDER BY t""", (bucket, t0, t1)).fetchall()
        latest = c.execute("""
            SELECT r.node_id, r.param, r.depth_m, r.ts, r.value FROM readings r
            JOIN (SELECT node_id, param, COALESCE(depth_m, -1) d, MAX(ts) mt FROM readings
                  WHERE ts BETWEEN ? AND ? GROUP BY node_id, param, d) m
              ON r.node_id = m.node_id AND r.param = m.param
             AND COALESCE(r.depth_m, -1) = m.d AND r.ts = m.mt""", (t0, t1)).fetchall()
        stats = c.execute("""
            SELECT node_id, param, depth_m, MIN(value) lo, MAX(value) hi, SUM(value) s, COUNT(*) n
            FROM readings WHERE ts BETWEEN ? AND ? GROUP BY node_id, param, depth_m""", (t0, t1)).fetchall()

    def key(param, depth):
        return param if depth is None else f"{param}@{depth:g}"

    series, lat, st = {}, {}, {}
    for r in list(rows) + list(wind):
        series.setdefault(key(r["param"], r["depth_m"]), {}).setdefault(r["node_id"], []).append(
            [r["t"], round(r["v"], 4)])
    for r in latest:
        lat.setdefault(key(r["param"], r["depth_m"]), {})[r["node_id"]] = [r["ts"], round(r["value"], 4)]
    for r in stats:
        st.setdefault(key(r["param"], r["depth_m"]), {})[r["node_id"]] = [
            round(r["lo"], 4), round(r["hi"], 4), round(r["s"], 4), r["n"]]
    return {"start": t0, "end": t1, "bucket": bucket, "series": series, "latest": lat, "stats": st}


def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _db_summary(path):
    try:
        c = sqlite3.connect(path, timeout=10)
        n, last = c.execute("SELECT COUNT(*), MAX(rx_ts) FROM readings").fetchone()
        c.close()
        return {"readings": n, "last_rx": last}
    except sqlite3.Error:
        return {"readings": 0, "last_rx": None}


def api_status(q):
    """Collector + radio state, simulator state, and a summary of both databases."""
    now = int(time.time())
    col = _read_json(STATUS_PATH) or {"state": "not_running", "message": "Collector is not running"}
    if col.get("state") not in ("stopped", "not_running") and now - col.get("updated", 0) > 45:
        col = dict(col, state="not_running", message="Collector is not running")
    sim = _read_json(SIM_STATUS_PATH)
    sim = {"running": SIM.running(), "generating": SIM.generating, "packets": sim.get("packets", 0),
           "seed": sim.get("seed"), "random": sim.get("random"), "every": sim.get("every"),
           "message": SIM.message}
    return {"now": now, "collector": col, "sim": sim, "real": _db_summary(db.DB_PATH), "simdb": _db_summary(SIM_DB)}


# ---------------------------------------------------------------- simulator control
class SimManager:
    """Runs collector/simulate.py as a child process so the page can start/stop it."""

    def __init__(self):
        self.proc, self.generating, self.message = None, False, ""
        self.lock = threading.Lock()

    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def _spawn(self, args):
        p = subprocess.Popen([sys.executable, os.path.join(COLLECTOR, "simulate.py"), *args], cwd=COLLECTOR,
                             stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        threading.Thread(target=self._pump, args=(p,), daemon=True).start()
        return p

    def _pump(self, p):
        for line in iter(p.stdout.readline, ""):
            line = line.rstrip()
            if line:
                self.message = line
                print(f"[sim] {line}", flush=True)

    def start(self):
        with self.lock:
            if not self.running():
                self.proc = self._spawn(["--live"])
        return {"ok": True}

    def stop(self):
        with self.lock:
            if self.running():
                self.proc.terminate()
                try:
                    self.proc.wait(5)
                except subprocess.TimeoutExpired:
                    self.proc.kill()
            self.proc = None
        return {"ok": True}

    def generate(self, days=None, interval=None, clear=False):
        if self.generating:
            return {"ok": False, "detail": "already generating"}
        args = ["--history"] + (["--clear"] if clear else [])
        if days:
            args += ["--days", str(float(days))]
        if interval:
            args += ["--interval", str(float(interval))]
        self.generating = True

        def run():
            try:
                self._spawn(args).wait()
            finally:
                self.generating = False
        threading.Thread(target=run, daemon=True).start()
        return {"ok": True}

    def clear(self):
        was = self.running()
        self.stop()
        c = db.connect(SIM_DB)
        with c:
            c.execute("DELETE FROM readings")
            c.execute("DELETE FROM nodes")
        c.execute("VACUUM")
        c.close()
        _params_cache.pop(SIM_DB, None)
        if was:
            self.start()
        return {"ok": True}


SIM = SimManager()


def api_sim_config(q, body=None):
    cfg = simulate.load_config()
    if body is not None:
        def num(k, lo, hi):
            if k in body:
                cfg[k] = max(lo, min(hi, float(body[k])))
        if "random" in body:
            cfg["random"] = bool(body["random"])
        if "seed" in body:
            cfg["seed"] = int(abs(int(body["seed"]))) % 1_000_000_000
        num("every", 2, 3600); num("days", 0.1, 120); num("interval", 1, 240)
        num("bloom", 0, 4); num("noise", 0, 4); num("loss", 0, 90)
        if body.get("season") in simulate.SEASONS:
            cfg["season"] = body["season"]
        if body.get("weather") in ("calm", "normal", "stormy"):
            cfg["weather"] = body["weather"]
        if isinstance(body.get("buoys"), list):
            ids = {b[0] for b in simulate.BUOYS}
            cfg["buoys"] = [b for b in body["buoys"] if b in ids]
        tmp = simulate.CONFIG_PATH + ".tmp"
        with open(tmp, "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(tmp, simulate.CONFIG_PATH)
    return dict(cfg, all_buoys=[{"id": b[0], "name": b[1]} for b in simulate.BUOYS],
                seasons=[{"id": k, "label": v[0]} for k, v in simulate.SEASONS.items()])


def api_overlays(q):
    """GeoJSON files dropped into webapp/static/overlays/ become map overlays."""
    try:
        names = sorted(f for f in os.listdir(OVERLAYS) if f.lower().endswith((".geojson", ".json")))
    except OSError:
        names = []
    return [{"file": f"/static/overlays/{n}", "name": os.path.splitext(n)[0].replace("_", " ").replace("-", " ")}
            for n in names]


def api_settings(q, body=None):
    cfg = dict(SETTINGS_DEFAULTS)
    cfg.update(_read_json(SETTINGS_PATH))
    if body is not None:
        if "lakes_enabled" in body:
            cfg["lakes_enabled"] = bool(body["lakes_enabled"])
        with open(SETTINGS_PATH + ".tmp", "w") as f:
            json.dump(cfg, f, indent=2)
        os.replace(SETTINGS_PATH + ".tmp", SETTINGS_PATH)
    return cfg


def api_set_lake(q, body):
    """Assign a buoy to a lake (empty lake = unassigned), in the database ?src picks."""
    nid = str(body.get("node_id") or "")
    lake = str(body.get("lake") or "").strip()[:80]
    if not nid:
        raise HTTPError(400, "missing node_id")
    with con(q) as c:
        c.execute(META_SQL)
        if lake:
            c.execute("INSERT INTO node_meta (node_id, lake) VALUES (?, ?) "
                      "ON CONFLICT(node_id) DO UPDATE SET lake = excluded.lake", (nid, lake))
        else:
            c.execute("DELETE FROM node_meta WHERE node_id = ?", (nid,))
    return {"ok": True}


POST_ROUTES = {
    "/api/settings": lambda q, b: api_settings(q, b),
    "/api/lake": api_set_lake,
    "/api/sim/start": lambda q, b: SIM.start(),
    "/api/sim/stop": lambda q, b: SIM.stop(),
    "/api/sim/clear": lambda q, b: SIM.clear(),
    "/api/sim/generate": lambda q, b: SIM.generate(b.get("days"), b.get("interval"), bool(b.get("clear"))),
    "/api/sim/config": lambda q, b: api_sim_config(q, b),
}


ROUTES = {
    "/api/config": api_config, "/api/params": api_params, "/api/nodes": api_nodes,
    "/api/points": api_points, "/api/tracks": api_tracks, "/api/packet": api_packet,
    "/api/series": api_series,
    "/api/dashboard": api_dashboard, "/api/status": api_status,
    "/api/sim/config": api_sim_config, "/api/overlays": api_overlays, "/api/settings": api_settings,
}


# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):   # keep the terminal quiet
        pass

    def send(self, code, body, ctype, extra=None):
        data = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlparse(self.path)
        q = {k: v[-1] for k, v in parse_qs(url.query).items()}
        try:
            if url.path in ROUTES:
                self.send(200, json.dumps(ROUTES[url.path](q)), "application/json")
            elif url.path == "/api/export.csv":
                fname = f"buoy-data-{time.strftime('%Y%m%d')}.csv"
                self.send(200, export_csv(q), "text/csv; charset=utf-8",
                          {"Content-Disposition": f'attachment; filename="{fname}"'})
            elif url.path in ("/", "/index.html"):
                self.static("index.html")
            elif url.path.startswith("/static/"):
                self.static(url.path[len("/static/"):])
            else:
                raise HTTPError(404, "not found")
        except HTTPError as e:
            self.send(e.code, json.dumps({"detail": e.msg}), "application/json")
        except (ValueError, TypeError) as e:
            self.send(400, json.dumps({"detail": str(e)}), "application/json")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        url = urlparse(self.path)
        q = {k: v[-1] for k, v in parse_qs(url.query).items()}
        try:
            if url.path not in POST_ROUTES:
                raise HTTPError(404, "not found")
            n = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
            self.send(200, json.dumps(POST_ROUTES[url.path](q, body)), "application/json")
        except HTTPError as e:
            self.send(e.code, json.dumps({"detail": e.msg}), "application/json")
        except (ValueError, TypeError) as e:
            self.send(400, json.dumps({"detail": str(e)}), "application/json")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def static(self, rel):
        path = os.path.realpath(os.path.join(STATIC, rel))
        if not path.startswith(os.path.realpath(STATIC) + os.sep) or not os.path.isfile(path):
            raise HTTPError(404, "not found")
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "text/javascript"):
            ctype += "; charset=utf-8"
        with open(path, "rb") as f:
            self.send(200, f.read(), ctype)


def purge_sim_from_real():
    """Older versions wrote simulated buoys (ids "!sim...") into the real database.
    Real radios never use those ids, so remove them once."""
    c = db.connect()
    n = c.execute("SELECT COUNT(*) FROM readings WHERE node_id LIKE '!sim%'").fetchone()[0]
    if n:
        with c:
            c.execute("DELETE FROM readings WHERE node_id LIKE '!sim%'")
            c.execute("DELETE FROM nodes WHERE node_id LIKE '!sim%'")
        print(f"Removed {n:,} old simulated readings from the real database "
              "(simulated data now lives in collector/sim.db).", flush=True)
    c.close()


def main():
    db.connect().close()          # make sure both database files + tables exist
    db.connect(SIM_DB).close()
    purge_sim_from_real()
    os.makedirs(OVERLAYS, exist_ok=True)

    def shutdown(*_):
        SIM.stop()
        raise KeyboardInterrupt
    signal.signal(signal.SIGTERM, shutdown)
    try:
        server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    except OSError:
        print(f"Port {PORT} is already in use -- the map may already be running.")
        print(f"Open http://localhost:{PORT} in your browser, or close the other window first.")
        sys.exit(1)
    url = f"http://localhost:{PORT}"
    print(f"Map running at {url}")
    print("Leave this window open. Press Ctrl+C (or close the window) to stop.")
    if os.environ.get("MESHMAP_SIM_AUTOSTART") == "1":     # demo mode from the launcher
        def demo():
            if not _db_summary(SIM_DB)["readings"]:
                SIM.generate()
                while SIM.generating:
                    time.sleep(0.5)
            SIM.start()
        threading.Thread(target=demo, daemon=True).start()
    if "--no-browser" not in sys.argv:
        threading.Timer(1.0, lambda: webbrowser.open_new(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        SIM.stop()
        print("\nStopped.")


if __name__ == "__main__":
    main()
