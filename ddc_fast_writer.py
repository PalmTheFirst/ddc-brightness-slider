#!/usr/bin/env python3
"""
Persistent, lightweight DDC/CI brightness writer for Linux /dev/i2c-* buses.

Protocol (line-oriented over stdin/stdout):
  Request:  <req_id> <bus>:<value> [<bus>:<value> ...]\n
  Response: OK <req_id>\n
            FAIL <req_id> <bus1>,<bus2>\n

Uses standard VESA DDC/CI Set VCP Feature (opcode 0x03, VCP 0x10 = Brightness)
packets sent in parallel across buses via a reusable thread pool.
"""

import concurrent.futures
import errno
import fcntl
import os
import sys
import threading
import time

I2C_SLAVE = 0x0703
DDC_CI_ADDR = 0x37
DDC_DEST_WRITE = 0x6E  # 0x37 << 1
DDC_HOST_ADDR = 0x51
VCP_SET_OPCODE = 0x03
VCP_BRIGHTNESS = 0x10

# Minimum interval (seconds) between consecutive writes to the SAME bus
# per VESA DDC/CI timing guidance so a monitor MCU never drops packets.
MIN_BUS_INTERVAL_S = 0.040
RETRY_DELAY_S = 0.040

_bus_locks = {}
_bus_locks_guard = threading.Lock()
_bus_last_write = {}


def _get_bus_lock(bus):
    with _bus_locks_guard:
        lock = _bus_locks.get(bus)
        if lock is None:
            lock = threading.Lock()
            _bus_locks[bus] = lock
        return lock


def build_setvcp_brightness_packet(value):
    """Build a 7-byte VESA DDC/CI Set VCP Feature (0x10) packet."""
    val = max(0, min(0xFFFF, int(value)))
    hi = (val >> 8) & 0xFF
    lo = val & 0xFF
    payload = (DDC_HOST_ADDR, 0x84, VCP_SET_OPCODE, VCP_BRIGHTNESS, hi, lo)
    checksum = DDC_DEST_WRITE
    for b in payload:
        checksum ^= b
    return bytes((*payload, checksum))


def write_bus_brightness(bus, value):
    """Write brightness to a single /dev/i2c-<bus>. Returns True on success."""
    packet = build_setvcp_brightness_packet(value)
    dev_path = f"/dev/i2c-{bus}"
    lock = _get_bus_lock(bus)

    with lock:
        last = _bus_last_write.get(bus, 0.0)
        elapsed = time.monotonic() - last
        if elapsed < MIN_BUS_INTERVAL_S:
            time.sleep(MIN_BUS_INTERVAL_S - elapsed)

        for attempt in range(2):
            fd = -1
            try:
                fd = os.open(dev_path, os.O_RDWR)
                fcntl.ioctl(fd, I2C_SLAVE, DDC_CI_ADDR)
                written = os.write(fd, packet)
                if written != len(packet):
                    raise OSError(errno.EIO, "Short I2C write")
                _bus_last_write[bus] = time.monotonic()
                return True
            except OSError as exc:
                # Non-transient errors: fail immediately so caller can fall back
                if exc.errno in (errno.EACCES, errno.EPERM, errno.ENOENT, errno.ENOTTY, errno.EINVAL):
                    return False
                if attempt == 0:
                    time.sleep(RETRY_DELAY_S)
                    continue
                return False
            finally:
                if fd >= 0:
                    try:
                        os.close(fd)
                    except OSError:
                        pass

    return False


def handle_line(executor, line):
    parts = line.strip().split()
    if len(parts) < 2:
        return None

    req_id = parts[0]
    jobs = []
    for token in parts[1:]:
        if ":" not in token:
            continue
        bus_s, val_s = token.split(":", 1)
        try:
            bus = int(bus_s)
            val = int(val_s)
        except ValueError:
            continue
        if bus >= 0:
            jobs.append((bus, val))

    if not jobs:
        return f"OK {req_id}\n"

    if len(jobs) == 1:
        bus, val = jobs[0]
        ok = write_bus_brightness(bus, val)
        return f"OK {req_id}\n" if ok else f"FAIL {req_id} {bus}\n"

    futures = {
        executor.submit(write_bus_brightness, bus, val): bus
        for bus, val in jobs
    }
    failed = []
    for fut, bus in futures.items():
        try:
            if not fut.result():
                failed.append(str(bus))
        except Exception:
            failed.append(str(bus))

    if failed:
        return f"FAIL {req_id} {','.join(failed)}\n"
    return f"OK {req_id}\n"


def main():
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as executor:
        for raw_line in sys.stdin:
            if not raw_line.strip():
                continue
            reply = handle_line(executor, raw_line)
            if reply is not None:
                sys.stdout.write(reply)
                sys.stdout.flush()


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
