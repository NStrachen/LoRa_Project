#!/usr/bin/env python3
"""
rs485_probe.py -- identify a single Modbus RTU sensor on a USB-RS485 cable.

Connect ONE sensor at a time (A->A, B->B, plus power). Then run:

  python3 rs485_probe.py /dev/tty.usbserial-XXXX
  python3 rs485_probe.py /dev/tty.usbserial-XXXX --all        # try multiple bauds
  python3 rs485_probe.py /dev/tty.usbserial-XXXX --addr 0x01  # skip the scan

The script will:
  1. Scan addresses 1-247 at 9600 8N1 (standard for both sensors).
  2. For every address that responds, dump the raw bytes and try to identify
     it as a Yosemitech Y4000 or a DFRobot SEN0657.
  3. Print a summary you can paste back so we can verify the config matches
     what the RAK board's firmware expects.

Dependencies: just pyserial.  pip3 install pyserial
"""

import sys
import time
import argparse
import serial


BAUDS       = [9600, 4800, 19200, 38400, 115200]
DEFAULT_BAUD = 9600
RESP_TIMEOUT = 0.20   # seconds per attempt; raise if adapter is slow


# -------------------- raw Modbus RTU --------------------
def crc16(data: bytes) -> bytes:
    crc = 0xFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0xA001
            else:
                crc >>= 1
    return bytes([crc & 0xFF, (crc >> 8) & 0xFF])


def build_read(addr: int, reg: int, qty: int) -> bytes:
    body = bytes([addr, 0x03,
                  (reg >> 8) & 0xFF, reg & 0xFF,
                  (qty >> 8) & 0xFF, qty & 0xFF])
    return body + crc16(body)


def read_response(ser, want_bytes: int) -> bytes:
    deadline = time.time() + RESP_TIMEOUT
    buf = bytearray()
    while time.time() < deadline and len(buf) < want_bytes:
        chunk = ser.read(want_bytes - len(buf))
        if chunk:
            buf.extend(chunk)
            deadline = time.time() + 0.03   # inter-byte grace
    return bytes(buf)


def valid_reply(resp: bytes, addr: int, byte_count: int) -> bool:
    if len(resp) < 5:
        return False
    if resp[0] != addr:
        return False
    if resp[1] == 0x83:          # exception
        return False
    if resp[1] != 0x03:
        return False
    if resp[2] != byte_count:
        return False
    return resp[-2:] == crc16(resp[:-2])


def try_read(ser, addr: int, reg: int, qty: int):
    ser.reset_input_buffer()
    frame = build_read(addr, reg, qty)
    ser.write(frame)
    ser.flush()
    want = 5 + qty * 2            # addr + func + bytecount + data + crc
    resp = read_response(ser, want)
    if valid_reply(resp, addr, qty * 2):
        return resp
    return None


# -------------------- sensor probes --------------------
def probe_y4000(ser, addr: int):
    """Yosemitech Y4000: 22 float regs at 0x2600 (measurement block)."""
    print(f"  Y4000 probe (read 2 regs @ 0x2600): ", end="", flush=True)
    resp = try_read(ser, addr, 0x2600, 2)
    if resp:
        print(f"OK  raw={resp.hex(' ')}")
        return True
    print("no response")
    return False


def probe_sen0657(ser, addr: int):
    """DFRobot SEN0657 7-in-1 weather: 14 u16 regs at 0x01F4."""
    print(f"  SEN0657 probe (read 14 regs @ 0x01F4): ", end="", flush=True)
    resp = try_read(ser, addr, 0x01F4, 14)
    if resp:
        data = resp[3:-2]
        print(f"OK  raw={resp.hex(' ')}")
        if len(data) >= 28:
            u16 = lambda p: (data[p] << 8) | data[p + 1]
            s16 = lambda p: u16(p) if u16(p) < 32768 else u16(p) - 65536
            print(f"    wind_speed  = {u16(0)   * 0.1:6.1f} m/s   (reg 0x01F4)")
            print(f"    wind_gear   = {u16(4):6d}             (reg 0x01F6)")
            print(f"    wind_angle  = {u16(6):6d} deg          (reg 0x01F7)")
            print(f"    humidity    = {u16(8)   * 0.1:6.1f} %RH         (reg 0x01F8)")
            print(f"    temperature = {s16(10)  * 0.1:6.1f} C           (reg 0x01F9)")
            print(f"    pressure    = {u16(18)  * 0.1:6.1f} kPa         (reg 0x01FD)")
            lux = (u16(20) << 16) | u16(22)
            print(f"    light       = {lux:6d} lux         (regs 0x01FE/FF)")
            print(f"    rainfall    = {u16(26)  * 0.1:6.1f} mm          (reg 0x0201)")
        return True
    print("no response")
    return False


def probe_device_id(ser, addr: int):
    """Modbus function 0x11 (Report Slave ID). Some devices support it."""
    ser.reset_input_buffer()
    body = bytes([addr, 0x11])
    ser.write(body + crc16(body))
    ser.flush()
    resp = read_response(ser, 32)
    if len(resp) >= 5 and resp[0] == addr and resp[1] == 0x11:
        print(f"  Report Slave ID (0x11): {resp.hex(' ')}")


# -------------------- address scan --------------------
def scan_addresses(ser):
    """Sweep 1-247, probing each with Y4000 and SEN0657 identifying registers."""
    hits = []
    probes = [("Y4000",   0x2600, 1),
              ("SEN0657", 0x01F4, 1)]
    for addr in range(1, 248):
        if addr % 32 == 0:
            print(f"    ...scanning {addr}/247", flush=True)
        for _, reg, qty in probes:
            resp = try_read(ser, addr, reg, qty)
            if resp:
                hits.append(addr)
                print(f"  +-- address 0x{addr:02X} ({addr}) responded "
                      f"at reg 0x{reg:04X}")
                break
    return hits


# -------------------- main --------------------
def run_at_baud(port, baud, fixed_addr=None):
    print(f"\n==== {port} @ {baud} baud, 8N1 ====")
    with serial.Serial(port, baud,
                       bytesize=8, parity='N', stopbits=1,
                       timeout=RESP_TIMEOUT) as ser:
        time.sleep(0.2)   # let adapter settle

        if fixed_addr is not None:
            addrs = [fixed_addr]
            print(f"Skipping scan, probing 0x{fixed_addr:02X} directly")
        else:
            print("Scanning Modbus addresses 1-247 ...")
            addrs = scan_addresses(ser)
            if not addrs:
                print("  no devices responded at this baud")
                return False

        for addr in addrs:
            print(f"\n---- device @ 0x{addr:02X} ({addr}) ----")
            probe_device_id(ser, addr)
            probe_y4000(ser, addr)
            probe_sen0657(ser, addr)
        return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("port")
    ap.add_argument("--all",  action="store_true",
                    help="sweep multiple baud rates")
    ap.add_argument("--addr", type=lambda s: int(s, 0),
                    help="skip scan, probe this address (e.g. --addr 0x01)")
    args = ap.parse_args()

    bauds = BAUDS if args.all else [DEFAULT_BAUD]
    for baud in bauds:
        if run_at_baud(args.port, baud, args.addr):
            break
    else:
        print("\nNo devices responded on any tried baud rate.")
        print("Check: A/B polarity, sensor power, and that only ONE sensor is on the bus.")


if __name__ == "__main__":
    main()
