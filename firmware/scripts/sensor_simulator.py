#!/usr/bin/env python3
"""
Dual Modbus RTU slave simulator for the SWARM capstone project.

Pretends to be both of these devices on the same RS485 bus:
  - Yosemitech Y4000 water sonde                 @ addr 0x01
  - DFRobot SEN0657 ultrasonic 7-in-1 weather    @ addr 0x02

Values drift realistically over time — DO responds to temp, light tracks
time-of-day, wind has gusts, pressure wanders slowly, etc. — so your
database/mesh pipeline sees changing data instead of flat lines.

Wiring (laptop ↔ RAK board):
  USB-RS485 A    ─── RAK5802 A
  USB-RS485 B    ─── RAK5802 B
  USB-RS485 GND  ─── RAK19001 GND (through the base board)

Requires: pip install pyserial

Usage:
  python3 sensor_simulator.py --list
  python3 sensor_simulator.py --port /dev/cu.usbserial-XXXX
  python3 sensor_simulator.py --port /dev/cu.usbserial-XXXX --scenario rainy
"""

import argparse
import math
import random
import struct
import sys
import time
from datetime import datetime

try:
    import serial
    import serial.tools.list_ports
except ImportError:
    print("pip install pyserial", file=sys.stderr)
    sys.exit(1)


# ================================================================
#  Modbus helpers
# ================================================================

def crc16(data: bytes) -> int:
    crc = 0xFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return crc


def with_crc(body: bytes) -> bytes:
    c = crc16(body)
    return body + bytes([c & 0xFF, (c >> 8) & 0xFF])


def hexdump(data: bytes, max_bytes: int = 64) -> str:
    if len(data) <= max_bytes:
        return " ".join(f"{b:02X}" for b in data)
    head = " ".join(f"{b:02X}" for b in data[:max_bytes])
    return f"{head} ... ({len(data) - max_bytes} more bytes)"


# ================================================================
#  Y4000 sonde state — 11 floats, DCBA byte order
# ================================================================

class Y4000State:
    """Simulated Yosemitech Y4000 sonde reading water parameters."""

    # Order MUST match the register layout at 0x2600:
    # [DO, Turbidity, Conductivity, pH, Temp, ORP,
    #  Chlorophyll, OIW/BGA, Salinity, TDS, DO%]
    PARAM_NAMES = [
        "DO_mgL", "Turbidity_NTU", "Conductivity_uScm", "pH",
        "Temp_C", "ORP_mV", "Chlorophyll_ugL", "OIW_BGA",
        "Salinity_ppt", "TDS_ppm", "DO_fraction",
    ]

    def __init__(self, scenario="normal"):
        self.scenario = scenario
        self.t0 = time.time()
        self._init_scenario()

    def _init_scenario(self):
        if self.scenario == "clean":
            self.base = dict(temp=18.0, pH=7.4, DO=9.0, turb=0.5,
                             cond=250, orp=180, chl=0.8, sal=0.0, tds=180)
        elif self.scenario == "polluted":
            self.base = dict(temp=24.0, pH=6.5, DO=4.0, turb=25.0,
                             cond=1200, orp=50, chl=30.0, sal=0.3, tds=800)
        elif self.scenario == "brackish":
            self.base = dict(temp=22.0, pH=8.1, DO=7.0, turb=3.0,
                             cond=15000, orp=200, chl=5.0, sal=8.5, tds=11000)
        else:  # "normal" — healthy freshwater
            self.base = dict(temp=22.0, pH=7.8, DO=7.5, turb=2.5,
                             cond=420, orp=220, chl=2.0, sal=0.1, tds=280)

    def read_all(self):
        """Return the 11 float values in register order."""
        t = time.time() - self.t0

        # Slow sinusoidal drift + small noise so values look alive
        def jitter(base, slow_amp, noise_amp, slow_period=600):
            return base + slow_amp * math.sin(t / slow_period) + \
                   random.uniform(-noise_amp, noise_amp)

        temp = jitter(self.base["temp"], 1.5, 0.08, 1800)
        pH   = jitter(self.base["pH"],   0.2, 0.02, 900)
        do   = jitter(self.base["DO"],   0.5, 0.05, 600)
        turb = max(0, jitter(self.base["turb"], 0.5, 0.1, 400))
        cond = max(0, jitter(self.base["cond"], 20, 2, 1200))
        orp  = jitter(self.base["orp"],  20, 1, 800)
        chl  = max(0, jitter(self.base["chl"], 0.5, 0.05, 500))
        oiw  = max(0, jitter(0.0, 0.02, 0.01, 300))
        sal  = max(0, jitter(self.base["sal"], 0.05, 0.005, 1200))
        tds  = max(0, jitter(self.base["tds"], 20, 2, 1200))

        # DO% as a FRACTION (real sonde returns 0.87 for 87%)
        # Rough approximation: DO sat ≈ 8-10 mg/L at these temps
        do_pct_fraction = do / 9.5

        return [do, turb, cond, pH, temp, orp, chl, oiw, sal, tds, do_pct_fraction]

    def build_response(self, start_reg: int, qty: int) -> bytes:
        """Build a Modbus response for 'read holding registers'."""
        # Pack all 22 registers (11 floats × 4 bytes DCBA)
        values = self.read_all()
        all_bytes = b"".join(struct.pack("<f", v) for v in values)  # DCBA = LE
        # 44 bytes total. Slice based on what was requested.
        byte_start = (start_reg - 0x2600) * 2
        byte_end   = byte_start + qty * 2
        if byte_start < 0 or byte_end > len(all_bytes):
            return None   # out of range → ignore
        data = all_bytes[byte_start:byte_end]
        body = bytes([0x01, 0x03, len(data)]) + data
        return with_crc(body)

    def debug_line(self) -> str:
        v = self.read_all()
        return (f"Y4000  DO={v[0]:5.2f} pH={v[3]:4.2f} T={v[4]:5.2f}C "
                f"Cond={v[2]:6.1f} Turb={v[1]:5.2f} Chl={v[6]:5.2f}")


# ================================================================
#  SEN0657 weather sensor state — big-endian u16 registers
# ================================================================

class WeatherState:
    """Simulated DFRobot SEN0657 7-in-1 weather sensor."""

    def __init__(self, scenario="normal"):
        self.scenario = scenario
        self.t0 = time.time()
        self.rain_accumulator = 0.0
        self._wind_target = 0.0
        self._wind_actual = 0.0
        self._wind_dir_angle = 0

    def _time_of_day_phase(self) -> float:
        """Returns -1 at midnight, +1 at noon (sinusoidal)."""
        hour = (time.time() % 86400) / 3600.0
        return math.sin((hour - 6) * math.pi / 12)

    def _update(self):
        t = time.time() - self.t0
        day = self._time_of_day_phase()

        # --- Wind: gusts occasionally, decays otherwise ---
        if self.scenario == "storm":
            if random.random() < 0.3:
                self._wind_target = random.uniform(8, 20)
                self._wind_dir_angle = random.randint(0, 359)
        else:
            if random.random() < 0.02:
                self._wind_target = random.uniform(1, 6)
                self._wind_dir_angle = (self._wind_dir_angle +
                                         random.randint(-45, 45)) % 360
        # Smooth toward target
        self._wind_actual += (self._wind_target - self._wind_actual) * 0.1
        self._wind_target *= 0.95
        if self._wind_actual < 0.05:
            self._wind_actual = 0

        # --- Temperature: tracks sun, warmer in day ---
        if self.scenario == "cold":
            base_temp = 5.0
        elif self.scenario == "hot":
            base_temp = 32.0
        else:
            base_temp = 22.0
        self.temp_c = base_temp + 5.0 * day + random.uniform(-0.3, 0.3)

        # --- Humidity: inverse of temp pattern ---
        self.humidity = max(10, min(95,
            55 - 15 * day + random.uniform(-2, 2)))
        if self.scenario in ("storm", "rainy"):
            self.humidity = min(95, self.humidity + 25)

        # --- Pressure: slow drift; drops in storms ---
        base_press = 98.8
        if self.scenario == "storm":
            base_press = 96.5
        self.pressure_kpa = base_press + \
            0.4 * math.sin(t / 900) + random.uniform(-0.05, 0.05)

        # --- Light: strongly tracks day/night ---
        if day > 0:
            self.light_lux = int(300 + 60000 * day + random.uniform(-200, 200))
        else:
            self.light_lux = max(0, int(random.uniform(0, 5)))
        if self.scenario == "rainy":
            self.light_lux = int(self.light_lux * 0.3)

        # --- Rainfall: rare drizzle in "normal", constant in "rainy"/"storm" ---
        if self.scenario in ("rainy", "storm"):
            self.rain_accumulator += random.uniform(0.02, 0.1)
        elif random.random() < 0.0005:
            self.rain_accumulator += random.uniform(0.1, 0.5)
        else:
            # Evaporation
            self.rain_accumulator = max(0, self.rain_accumulator - 0.001)

    def get_register(self, reg: int) -> int:
        """Return the u16 value at a given register, per the SEN0657 wiki map."""
        if reg == 0x01F4:  # Wind speed, /10 m/s
            return int(self._wind_actual * 10)
        elif reg == 0x01F5:  # unused
            return 0
        elif reg == 0x01F6:  # Wind dir gear (0-7 = N..NW)
            if self._wind_actual < 0.1:
                return 0
            return (self._wind_dir_angle // 45) % 8
        elif reg == 0x01F7:  # Wind dir angle (°)
            return self._wind_dir_angle if self._wind_actual >= 0.1 else 0
        elif reg == 0x01F8:  # Humidity, /10 %RH
            return int(self.humidity * 10)
        elif reg == 0x01F9:  # Temperature, /10 °C (signed on real device)
            v = int(self.temp_c * 10)
            if v < 0:
                v = v + 0x10000
            return v & 0xFFFF
        elif reg == 0x01FA:  # Undocumented but real sensor returns this
            return 300
        elif reg == 0x01FD:  # Pressure, /10 kPa
            return int(self.pressure_kpa * 10)
        elif reg == 0x01FE:  # Light high word
            return (self.light_lux >> 16) & 0xFFFF
        elif reg == 0x01FF:  # Light low word
            return self.light_lux & 0xFFFF
        elif reg == 0x0201:  # Rainfall, /10 mm
            return int(self.rain_accumulator * 10) & 0xFFFF
        else:
            return 0

    def build_response(self, start_reg: int, qty: int) -> bytes:
        self._update()
        data = b""
        for i in range(qty):
            data += struct.pack(">H", self.get_register(start_reg + i))
        body = bytes([0x02, 0x03, len(data)]) + data
        return with_crc(body)

    def debug_line(self) -> str:
        return (f"Weather T={self.temp_c:5.1f}C RH={self.humidity:5.1f}% "
                f"P={self.pressure_kpa:5.2f}kPa Lux={self.light_lux:>6} "
                f"Wind={self._wind_actual:4.1f}m/s @ {self._wind_dir_angle:>3}° "
                f"Rain={self.rain_accumulator:4.2f}mm")


# ================================================================
#  Modbus RTU slave loop
# ================================================================

def read_frame(ser):
    """
    Read one Modbus read-holding-registers request (always 8 bytes).
    Returns the parsed frame or None.
    """
    # Byte-by-byte read with inter-byte timeout
    frame = ser.read(1)
    if len(frame) == 0:
        return None
    # Got first byte, now grab the rest quickly
    rest = ser.read(7)
    frame += rest
    if len(frame) != 8:
        return None
    # CRC check
    body = frame[:6]
    rx_crc = frame[6] | (frame[7] << 8)
    if crc16(body) != rx_crc:
        return {"raw": frame, "bad_crc": True}
    return {
        "raw":   frame,
        "addr":  frame[0],
        "fn":    frame[1],
        "start": (frame[2] << 8) | frame[3],
        "qty":   (frame[4] << 8) | frame[5],
    }


def main():
    ap = argparse.ArgumentParser(
        description="Dual Modbus RTU slave simulator (Y4000 + SEN0657)")
    ap.add_argument("--port", "-p", help="USB-RS485 port")
    ap.add_argument("--baud", "-b", type=int, default=9600)
    ap.add_argument("--list", "-l", action="store_true")
    ap.add_argument("--scenario", choices=["normal", "clean", "polluted",
                                           "brackish", "rainy", "storm",
                                           "cold", "hot"],
                    default="normal",
                    help="scenario affects both sensors' baseline values")
    ap.add_argument("--quiet", "-q", action="store_true",
                    help="don't log every request")
    ap.add_argument("--status-every", type=float, default=30.0,
                    help="print current simulated readings every N seconds")
    args = ap.parse_args()

    if args.list:
        for p in serial.tools.list_ports.comports():
            print(f"  {p.device:<28}  {p.description}")
        return

    if not args.port:
        print("error: --port required (use --list to see ports)", file=sys.stderr)
        sys.exit(1)

    y4000   = Y4000State(scenario=args.scenario)
    weather = WeatherState(scenario=args.scenario)

    ser = serial.Serial(
        port=args.port, baudrate=args.baud,
        bytesize=serial.EIGHTBITS, parity=serial.PARITY_NONE,
        stopbits=serial.STOPBITS_ONE,
        timeout=0.05,          # 50 ms — quick poll for frames
        inter_byte_timeout=0.01)

    print(f"Dual Modbus slave simulator")
    print(f"  Port:     {args.port} @ {args.baud} 8N1")
    print(f"  Y4000:    addr 0x01, reg 0x2600, 22 regs (11 DCBA floats)")
    print(f"  Weather:  addr 0x02, reg 0x01F4-0x0201, u16 big-endian")
    print(f"  Scenario: {args.scenario}")
    print(f"  Status print every {args.status_every:.0f}s. Ctrl+C to stop.")
    print()

    last_status = time.time()
    y4000_requests = 0
    weather_requests = 0
    unknown_requests = 0
    bad_crc = 0

    try:
        while True:
            # Periodic status with current sensor values
            if time.time() - last_status >= args.status_every:
                y4000._init_scenario()  # noop refresh, harmless
                weather._update()
                ts = datetime.now().strftime("%H:%M:%S")
                print(f"[{ts}] "
                      f"{y4000.debug_line()}  |  {weather.debug_line()}  "
                      f"[y4000={y4000_requests} weather={weather_requests} "
                      f"bad_crc={bad_crc} unk={unknown_requests}]")
                last_status = time.time()

            req = read_frame(ser)
            if req is None:
                continue
            if req.get("bad_crc"):
                bad_crc += 1
                if not args.quiet:
                    print(f"  ! bad CRC on incoming: {hexdump(req['raw'])}")
                continue

            addr  = req["addr"]
            fn    = req["fn"]
            start = req["start"]
            qty   = req["qty"]

            if addr == 0x00:
                # broadcast — don't respond
                continue

            if not args.quiet:
                ts = datetime.now().strftime("%H:%M:%S.%f")[:-3]
                print(f"[{ts}] RX {hexdump(req['raw'])}  "
                      f"(addr=0x{addr:02X} fn=0x{fn:02X} "
                      f"reg=0x{start:04X} qty={qty})")

            resp = None
            if addr == 0x01 and fn == 0x03:
                resp = y4000.build_response(start, qty)
                if resp:
                    y4000_requests += 1
            elif addr == 0x02 and fn == 0x03:
                resp = weather.build_response(start, qty)
                if resp:
                    weather_requests += 1
            else:
                unknown_requests += 1
                continue

            if resp:
                # Small gap so the master can switch to RX on its side
                time.sleep(0.003)
                ser.write(resp)
                ser.flush()
                if not args.quiet:
                    print(f"           TX {hexdump(resp)}")

    except KeyboardInterrupt:
        print(f"\n\nStopped. Totals: y4000={y4000_requests} "
              f"weather={weather_requests} bad_crc={bad_crc} unk={unknown_requests}")
    finally:
        ser.close()


if __name__ == "__main__":
    main()
