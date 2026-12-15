"""
Simulated buoy network on Lake Mendota (Madison, WI), for building and demoing
the map before the real buoys are deployed.

Five moored buoys, each carrying the real project's three sensors:

  * Yosemitech Y4000 sonde (~1 m deep): dissolved oxygen, pH, temperature,
    conductivity, turbidity, chlorophyll, blue-green algae (cells/mL),
    oil-in-water (ppb)
  * 7-in-1 ultrasonic weather station: wind speed & direction, air temperature,
    humidity, pressure, light (lux), rainfall
  * Temperature string at fixed depths down to the bottom at that buoy

Values follow the season, time of day, passing weather systems and each buoy's
location (e.g. the Yahara inlet is shallower, saltier in winter and muddier
after rain), and are clipped to each sensor's range and resolution.

Simulated data goes into its OWN database (sim.db), never into the real
data.db the collector writes. Every reading goes through payload.encode() ->
payload.decode() -> db.store_packet(), the path real binary packets take.

Settings live in sim_config.json (the webapp's Simulator panel edits it; the
live simulator re-reads it every cycle):

  random    true  -> pseudo-random: seeded from the clock when the simulator
                     starts, so every run looks different (the seed is printed,
                     so a run can be reproduced)
            false -> repeatable: uses `seed`, and the same timestamp always
                     gives exactly the same reading, for verifying things
  season    "today" or a fixed time of year (summer, bloom, fall, ice ...)
  weather   calm / normal / stormy      bloom, noise   strength multipliers
  loss      % of packets lost on the mesh   buoys      which buoys are on

    python simulate.py --history       # add history (days/interval from the config)
    python simulate.py --live          # keep sending live packets
    python simulate.py --clear         # empty the simulated database
    python simulate.py --history --if-empty --live   # what demo mode runs
"""
import argparse
import json
import math
import os
import random
import time

import db
import payload
from params import BY_KEY

HERE = os.path.dirname(os.path.abspath(__file__))
SIM_DB = os.environ.get("MESHMAP_SIM_DB", os.path.join(HERE, "sim.db"))
CONFIG_PATH = os.path.join(HERE, "sim_config.json")
STATUS_PATH = os.path.join(HERE, "simulator_status.json")

SEASONS = {   # name: (label, day of year) -- "today" follows the real date
    "today": ("Today's date", None), "ice": ("Under ice (Jan 20)", 20), "spring": ("Spring mixing (Apr 20)", 110),
    "summer": ("Summer layering (Jun 25)", 176), "bloom": ("Algae bloom (Aug 5)", 217),
    "fall": ("Fall turnover (Oct 30)", 303),
}
DEFAULTS = {"random": True, "seed": 12345, "every": 30, "days": 14, "interval": 30, "season": "today",
            "weather": "normal", "bloom": 1.0, "noise": 1.0, "loss": 3, "buoys": None}
SESSION_SEED = int(time.time() * 1000) % 1_000_000_000      # pseudo-random mode: from the clock


def load_config():
    cfg = dict(DEFAULTS)
    try:
        with open(CONFIG_PATH) as f:
            cfg.update({k: v for k, v in json.load(f).items() if k in DEFAULTS})
    except (OSError, ValueError):
        pass
    if not cfg["buoys"]:
        cfg["buoys"] = [b[0] for b in BUOYS]
    return cfg


def active_seed(cfg):
    return SESSION_SEED if cfg["random"] else int(cfg["seed"])

# node_id, name, anchor lat, anchor lon, water depth (m), exposure (wind), salt/runoff (inlet influence)
BUOYS = [
    ("!sim00001", "Buoy 1 - Central",       43.0990, -89.4050, 24.0, 1.10, 0.0),
    ("!sim00002", "Buoy 2 - Picnic Point",  43.0930, -89.4250, 12.0, 0.95, 0.1),
    ("!sim00003", "Buoy 3 - North",         43.1250, -89.4200, 18.0, 1.05, 0.2),
    ("!sim00004", "Buoy 4 - West",          43.1070, -89.4520, 14.0, 1.00, 0.1),
    ("!sim00005", "Buoy 5 - Yahara Inlet",  43.1360, -89.3990,  6.0, 0.80, 1.0),
]
STRING_DEPTHS = [0.5, 1, 2, 3, 4, 6, 8, 10, 12, 15, 20]
LAKE_CENTER = (43.1080, -89.4180)
GATEWAY = (43.0766, -89.4000)       # shore base station near Memorial Union
UTC_OFFSET_H = -6                    # Madison standard time

P = {k: v["id"] for k, v in BY_KEY.items()}
TAU = 2 * math.pi


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def dist_km(a, b):
    return math.hypot((a[0] - b[0]) * 111.0, (a[1] - b[1]) * 111.0 * math.cos(math.radians(a[0])))


def bearing(a, b):
    """Compass bearing in degrees from a to b."""
    dy = (b[0] - a[0]) * 111.0
    dx = (b[1] - a[1]) * 111.0 * math.cos(math.radians(a[0]))
    return math.degrees(math.atan2(dx, dy)) % 360


# ---------------------------------------------------------------- lake-wide conditions
def clock(t):
    lt = t + UTC_OFFSET_H * 3600
    g = time.gmtime(lt)
    return g.tm_yday, g.tm_hour + g.tm_min / 60, g.tm_wday      # wday: Mon=0


def synoptic(t):
    """Passing weather systems: storm 0..1 and a warm/cold anomaly, smooth over days."""
    d = t / 86400
    a = math.sin(TAU * d / 3.7) + 0.6 * math.sin(TAU * d / 5.9 + 1.3) + 0.4 * math.sin(TAU * d / 2.3 + 0.7)
    storm = clamp((a - 0.4) / 1.4, 0, 1) ** 1.3
    warm = 4.5 * math.sin(TAU * d / 4.6 + 0.4) + 2.0 * math.sin(TAU * d / 9.3)
    veer = 65 * math.sin(TAU * d / 3.7 - 0.9)
    return storm, warm, veer


def sun_elevation(t, lat=43.1, lon=-89.4):
    doy, hour, _ = clock(t)
    decl = math.radians(23.44) * math.sin(TAU * (284 + doy) / 365)
    solar_hour = hour + (lon + 90) / 15            # offset from the time-zone meridian
    ha = math.radians(15 * (solar_hour - 12))
    la = math.radians(lat)
    return math.degrees(math.asin(math.sin(la) * math.sin(decl) + math.cos(la) * math.cos(decl) * math.cos(ha)))


def season(doy):
    air = 8.0 - 15.5 * math.cos(TAU * (doy - 17) / 365)          # Jan ~ -7 C, Jul ~ 23 C
    surf = clamp(13.8 - 12.8 * math.cos(TAU * (doy - 25) / 365), 0.2, 30)   # lake surface
    bloom = math.exp(-((doy - 218) / 34.0) ** 2)                  # cyanobacteria peak in early Aug
    winter = clamp((math.cos(TAU * (doy - 20) / 365) - 0.2) / 0.8, 0, 1)    # road-salt season
    return air, surf, bloom, winter


def water_profile(doy, surf, depths, sun):
    """Temperature at each depth: summer thermocline, fall mixing, winter inverse layering."""
    hypo = 4.0 + 7.0 * clamp((doy - 95) / 140, 0, 1)            # bottom water warms slowly in spring
    out = []
    for z in depths:
        if surf >= 4.0 and surf > hypo + 0.5 and 110 < doy < 300:
            zt = 5.0 + 7.0 * clamp((doy - 150) / 100, 0, 1)        # thermocline deepens through summer
            temp = hypo + (surf - hypo) / (1 + math.exp((z - zt) / 1.3))
        elif surf >= 4.0:
            temp = surf - 0.04 * z                                 # mixed (spring/fall turnover)
        else:
            temp = surf + (min(4.0, surf + 3.2) - surf) * (1 - math.exp(-z / 4.0))   # under-ice style
        temp += 0.5 * sun * clamp(surf / 25, 0, 1) * math.exp(-z / 1.2)            # afternoon skin warming
        out.append((z, temp))
    return out


# ---------------------------------------------------------------- one packet
def sample(idx, buoy, t, cfg, seed):
    """One packet from one buoy at time t. Every random draw comes from a generator
    seeded by (seed, buoy, t), so in repeatable mode the same time gives the same reading."""
    node_id, name, alat, alon, depth, exposure, inlet = buoy
    rng = random.Random(seed * 10**12 + idx * 10**10 + int(t))
    noise = float(cfg["noise"])
    N = lambda s: rng.gauss(0, s * noise)            # sensor noise, scaled by the noise setting
    doy, hour, wday = clock(t)
    if SEASONS.get(cfg["season"], (0, None))[1]:
        doy = SEASONS[cfg["season"]][1]
    storm, warm, veer = synoptic(t)
    storm = {"calm": storm * 0.25, "stormy": 0.4 + 0.6 * storm}.get(cfg["weather"], storm)
    air_s, surf_s, bloom_s, winter = season(doy)
    elev = sun_elevation(t, alat, alon)
    sun = clamp(math.sin(math.radians(max(0.0, elev))), 0, 1)

    # --- weather station ------------------------------------------------------
    cloud = clamp(0.2 + 0.8 * storm + N(0.05), 0, 1)
    diurnal = math.cos(TAU * (hour - 15) / 24)
    air = air_s + warm + (4.0 - 2.5 * cloud) * diurnal + N(0.25) + 0.3 * inlet
    rh = clamp(70 + 22 * storm - 9 * diurnal + N(1.5), 15, 99)
    pres_kpa = 98.65 - 1.4 * storm - 0.06 * warm + N(0.05)   # station pressure at 259 m
    ws = (3.2 + 8.0 * storm + 1.2 * max(0.0, diurnal)) * exposure * (1 + N(0.12))
    ws = 0.0 if ws < 0.5 else clamp(ws, 0, 40)                          # 0.5 m/s start-up speed
    wdir = (250 + 50 * math.cos(TAU * (doy - 15) / 365) + veer + N(9)) % 360   # NW winter, SW summer
    lux = 125000 * sun ** 1.15 * (1 - 0.78 * cloud) * (1 + N(0.04))
    lux = clamp(round(lux), 0, 200000)
    rain_mm = 0.0
    if storm > 0.62 and air > 0.5 and rng.random() < 0.7:
        rate = clamp(0.01 + 0.35 * (storm - 0.62) / 0.38 * rng.random(), 0, 4)   # mm/min (sensor max 4)
        rain_mm = round(rate * 30 * rng.uniform(0.3, 1.0), 1)

    # --- temperature string -----------------------------------------------------
    depths = [z for z in STRING_DEPTHS if z <= depth - 1]
    prof = water_profile(doy, surf_s + 1.2 * inlet * (1 - winter) - 0.6 * inlet * winter, depths, sun)
    prof = [(z, max(0.0, v + N(0.04))) for z, v in prof]

    # --- sonde (~1 m) -----------------------------------------------------------
    wt = max(0.0, dict(prof).get(1, prof[0][1]) + N(0.03))
    dosat = 14.62 - 0.3898 * wt + 0.006969 * wt ** 2 - 0.00005897 * wt ** 3
    bloom = bloom_s * clamp(wt / 20, 0.2, 1.2) * float(cfg["bloom"])
    downwind = math.cos(math.radians(bearing(LAKE_CENTER, (alat, alon)) - (wdir + 180)))  # scum piles up downwind
    patch = clamp(1 + 0.55 * downwind + 0.25 * math.sin(t / 86400 * TAU / 2.8 + alon * 50), 0.3, 2.0)
    do = dosat * (0.97 + bloom * (0.16 * sun - 0.07) + 0.02 * (ws / 10)) + N(0.05)
    ph = 7.85 + 0.55 * bloom + 0.2 * bloom * sun - 0.12 * inlet + N(0.015)
    cond = 430 + inlet * (70 + 160 * winter) - inlet * 40 * storm + N(2.5)
    resusp = 0.12 * max(0.0, ws - 5) ** 1.5 * (12 / depth)
    turb = clamp(1.4 + 3 * bloom * patch + resusp + inlet * storm * 30 + N(0.15), 0, 1000)
    chl = clamp(2.5 + 24 * bloom * patch + 3 * inlet + N(0.4), 0, 400)
    bga = clamp(400 + 42000 * bloom ** 1.6 * patch + N(150), 0, 300000)
    boating = (1 - winter) * (1.0 if wday >= 5 else 0.35) * clamp(sun * 2, 0, 1) * (1.4 if alat < 43.10 else 0.6)
    oil = clamp(0.6 + 7 * boating + 10 * inlet * storm + abs(N(0.3)), 0, 500)

    # --- power + radio --------------------------------------------------------
    panel = round(6.4 * clamp(lux / 45000, 0, 1) ** 0.45, 2) if lux > 300 else round(abs(rng.gauss(0.05, 0.03)), 2)
    daylen = clamp(math.cos(math.radians(abs(elev))) if elev > 0 else 0, 0, 1)
    batt = 3.72 + 0.28 * (0.55 + 0.45 * (1 - winter)) + 0.08 * math.sin(TAU * (hour - 17) / 24) * (1 - winter * 0.5)
    batt = clamp(batt + 0.02 * daylen + N(0.008), 3.45, 4.2)

    # moored: the buoy swings downwind of its anchor on a short chain
    swing = 12 + 2.5 * ws
    to = math.radians((wdir + 180) % 360)
    lat = alat + (swing * math.cos(to) + N(2.5)) / 111000
    lon = alon + (swing * math.sin(to) + N(2.5)) / (111000 * math.cos(math.radians(alat)))

    km = dist_km(GATEWAY, (alat, alon))
    rssi = int(round(-68 - 24 * math.log10(max(km, 0.2)) + N(2.5)))
    snr = round(9.5 - 3.2 * km + N(1.2), 1)

    r = lambda x, n: round(x, n)                                     # sensor resolution
    readings = [
        (P["do_mgl"], None, r(clamp(do, 0, 20), 2)), (P["ph"], None, r(clamp(ph, 0, 14), 2)),
        (P["water_temp"], None, r(wt, 2)), (P["conductivity"], None, r(cond, 1)),
        (P["turbidity"], None, r(turb, 1)), (P["chlorophyll"], None, r(chl, 1)),
        (P["bga"], None, round(bga)), (P["oil"], None, r(oil, 1)),
        (P["air_temp"], None, r(clamp(air, -40, 80), 1)), (P["humidity"], None, r(rh, 1)),
        (P["pressure"], None, r(pres_kpa * 10, 1)),                 # kPa -> hPa, like the collector
        (P["wind_speed"], None, r(ws, 1)), (P["wind_dir"], None, float(int(wdir))),
        (P["lux"], None, float(lux)), (P["rain"], None, rain_mm),
        (P["battery_v"], None, r(batt, 2)), (P["solar_v"], None, panel),
    ] + [(P["string_temp"], z, r(v, 2)) for z, v in prof]
    lost = rng.random() < float(cfg["loss"]) / 100        # dropped on the mesh
    return lat, lon, readings, snr, rssi, lost


DEFAULT_LAKE = "Lake Mendota"


def tag_lakes(con):
    """Give simulated buoys a lake (only if the webapp hasn't assigned one already)."""
    con.execute("CREATE TABLE IF NOT EXISTS node_meta (node_id TEXT PRIMARY KEY, lake TEXT)")
    with con:
        con.executemany("INSERT OR IGNORE INTO node_meta (node_id, lake) VALUES (?, ?)",
                        [(b[0], DEFAULT_LAKE) for b in BUOYS])


def send(con, idx, buoy, t, cfg, seed):
    """Store one packet; returns (bytes, readings) or None if this buoy is off or the packet was lost."""
    if buoy[0] not in cfg["buoys"]:
        return None
    lat, lon, readings, snr, rssi, lost = sample(idx, buoy, t, cfg, seed)
    if lost:
        return None
    buf = payload.encode(t, lat, lon, readings, gps_ok=True)
    db.store_packet(con, buoy[0], payload.decode(buf), name=buoy[1], snr=snr, rssi=rssi, rx_ts=t)
    return len(buf), readings


def write_status(**kw):
    kw.update(updated=int(time.time()))
    try:
        with open(STATUS_PATH + ".tmp", "w") as f:
            json.dump(kw, f)
        os.replace(STATUS_PATH + ".tmp", STATUS_PATH)
    except OSError:
        pass


def clear(con):
    with con:
        con.execute("DELETE FROM readings")
        con.execute("DELETE FROM nodes")
    con.execute("VACUUM")


def history(con, cfg, days=None, interval=None):
    seed = active_seed(cfg)
    step = int((interval or cfg["interval"]) * 60)
    now = int(time.time()) // step * step
    t, n, size = now - int((days or cfg["days"]) * 86400), 0, 0
    while t <= now:
        for i, b in enumerate(BUOYS):
            r = send(con, i, b, t, cfg, seed)
            if r:
                size, n = max(size, r[0]), n + 1
        t += step
    mode = "pseudo-random" if cfg["random"] else "repeatable"
    print(f"Stored {n} packets of history ({mode}, seed {seed}, largest {size} bytes) -> {SIM_DB}", flush=True)


def live(con, every_override=None):
    import signal
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    sent = 0
    cfg = load_config()
    print(f"Live simulation, seed {active_seed(cfg)} "
          f"({'pseudo-random' if cfg['random'] else 'repeatable'}). Ctrl+C to stop.", flush=True)
    try:
        while True:
            cfg = load_config()                       # settings can change while running
            seed, t, last = active_seed(cfg), int(time.time()), None
            for i, b in enumerate(BUOYS):
                r = send(con, i, b, t, cfg, seed)
                if r:
                    sent += 1
                    last = r[1]
            every = float(every_override or cfg["every"])
            write_status(state="running", packets=sent, seed=seed, random=cfg["random"], every=every)
            if last:
                v = {BY_KEY_BY_ID[i]: val for i, d, val in last if d is None}
                print(f"[{time.strftime('%H:%M:%S')}] sent · water {v['water_temp']:.1f} °C · air {v['air_temp']:.1f} °C · "
                      f"wind {v['wind_speed']:.1f} m/s from {int(v['wind_dir'])}° · DO {v['do_mgl']:.2f} · pH {v['ph']:.2f}",
                      flush=True)
            time.sleep(max(1.0, every))
    except KeyboardInterrupt:
        pass
    finally:
        write_status(state="stopped", packets=sent, seed=active_seed(cfg), random=cfg["random"])
        print("Simulator stopped.", flush=True)


def main():
    ap = argparse.ArgumentParser(description="Simulated Lake Mendota buoy network (writes to sim.db)")
    ap.add_argument("--history", action="store_true", help="add history (days/interval from the config)")
    ap.add_argument("--days", type=float, help="override the configured days of history")
    ap.add_argument("--interval", type=float, help="override the configured minutes between history packets")
    ap.add_argument("--if-empty", action="store_true", help="only add history if the database is empty")
    ap.add_argument("--live", action="store_true", help="keep sending live packets")
    ap.add_argument("--every", type=float, help="override seconds between live packets")
    ap.add_argument("--clear", "--reset", action="store_true", help="empty the simulated database first")
    a = ap.parse_args()
    if not (a.history or a.live or a.clear):
        a.history = True                              # plain "python simulate.py" = add history

    con = db.connect(SIM_DB)
    tag_lakes(con)
    cfg = load_config()
    if a.clear:
        clear(con)
        print(f"Cleared {SIM_DB}", flush=True)
    if a.history:
        if a.if_empty and con.execute("SELECT 1 FROM readings LIMIT 1").fetchone():
            print("Simulated database already has data; not adding history.", flush=True)
        else:
            write_status(state="generating")
            history(con, cfg, a.days, a.interval)
            write_status(state="stopped")
    if a.live:
        live(con, a.every)


BY_KEY_BY_ID = {v["id"]: k for k, v in BY_KEY.items()}

if __name__ == "__main__":
    main()
