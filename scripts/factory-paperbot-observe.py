#!/usr/bin/env python3
"""Snapshot narrowly scoped PaperBot RSS completion evidence; never writes to the VPS."""
from __future__ import annotations

import argparse
import ast
import datetime as dt
import json
import os
import re
import selectors
import subprocess
import tempfile
import time
from pathlib import Path

UNIT = "paperbot-v2-collect.service"
OK = "collect_all_rss_sources ok "
FAILED = "collect_all_rss_sources failed "
SCHEMA = "paperbot-journal-observation-1"
JOURNAL = (
    f"journalctl --system --unit={UNIT} --since='3 hours ago' "
    "--lines=300 --output=json --output-fields=MESSAGE,_SYSTEMD_UNIT --no-pager"
)
MAX_INPUT = 512 * 1024
MAX_RECORD = 32 * 1024
UTC = dt.timezone.utc


def read_bounded(command, *, timeout=18, limit=MAX_INPUT):
    """Bound both network wait and bytes; discard stderr (may contain private paths)."""
    deadline = time.monotonic() + timeout
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        try:
            result = bytearray()
            with selectors.DefaultSelector() as events:
                events.register(child.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not events.select(remaining):
                        raise TimeoutError
                    part = os.read(child.stdout.fileno(), min(4096, limit + 1 - len(result)))
                    if not part:
                        break
                    result.extend(part)
                    if len(result) > limit:
                        raise ValueError("oversize journal")
            if child.wait(timeout=max(0, deadline - time.monotonic())):
                raise OSError("journal command failed")
            return bytes(result)
        finally:
            if child.poll() is None:
                child.kill()


def snapshot(raw: bytes, start: dt.datetime, end: dt.datetime):
    entries = []
    for line in raw.splitlines():
        if len(line) > MAX_RECORD:
            raise ValueError("oversize journal record")
        record = json.loads(line)
        if not isinstance(record, dict):
            raise ValueError("invalid journal record")
        if record.get("_SYSTEMD_UNIT") != UNIT:
            continue
        msg = record.get("MESSAGE")
        if not isinstance(msg, str):
            continue
        if msg.startswith(OK):
            literal = msg[len(OK):].strip()
            if len(literal) > 512:
                raise ValueError("unrecognized RSS completion")
            expr = ast.parse(literal, mode="eval").body
            if not isinstance(expr, ast.Dict) or not 1 <= len(expr.keys) <= 12:
                raise ValueError("unrecognized RSS completion")
            keys = [key.value for key in expr.keys if isinstance(key, ast.Constant) and isinstance(key.value, str)]
            if len(keys) != len(expr.keys) or len(set(keys)) != len(keys):
                raise ValueError("unrecognized RSS completion")
            payload = ast.literal_eval(expr)
            ignored = ("skip", "dryrun", "dry-run", "dry_run", "error", "fail", "disabled", "paused")
            if any(any(marker in k.casefold() for marker in ignored) and v not in (False, None, "", 0)
                   for k, v in payload.items()):
                continue
            count = payload.get("count")
            degraded = payload.get("degraded", False)
            if type(count) is not int or not 0 <= count <= 10_000_000 or type(degraded) is not bool:
                raise ValueError("unrecognized RSS completion")
            msg = OK + repr({"count": count, "degraded": degraded})
        elif msg.startswith(FAILED):
            msg = FAILED + "CollectionError"
        else:
            continue
        ts = record.get("__REALTIME_TIMESTAMP")
        if not isinstance(ts, str) or not re.fullmatch(r"[0-9]{14,17}", ts):
            raise ValueError("invalid completion timestamp")
        entries.append({"_SYSTEMD_UNIT": UNIT, "MESSAGE": msg, "__REALTIME_TIMESTAMP": ts})
    # A single missing/empty journal does not prove coverage.
    return {
        "schema": SCHEMA, "captured_at": end.isoformat(),
        "window_started_at": (start - dt.timedelta(hours=3)).isoformat(), "entries": entries,
    }


def write_snapshot(target: Path, value):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, prefix=".paperbot-obs-", delete=False) as output:
        tmp = Path(output.name)
        try:
            json.dump(value, output, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--user", default="root")
    parser.add_argument("--identity", type=Path, default=Path.home() / ".ssh/id_ed25519")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,252}", args.host) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,63}", args.user):
        parser.error("host and user must be simple identifiers")
    start = dt.datetime.now(UTC)
    command = ["/usr/bin/ssh", "-F", "/dev/null", "-T", "-n", "-i", str(args.identity),
               "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
               "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=7",
               "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", f"{args.user}@{args.host}", JOURNAL]
    try:
        raw = read_bounded(command)
        value = snapshot(raw, start, dt.datetime.now(UTC))
        if not raw.strip():
            raise ValueError("empty journal")
        write_snapshot(args.output, value)
    except (OSError, TimeoutError, ValueError, SyntaxError, RecursionError, subprocess.TimeoutExpired):
        try:
            value = snapshot(b"", start, dt.datetime.now(UTC))
            value["unavailable"] = True
            write_snapshot(args.output, value)
        except OSError:
            print("PaperBot observation unavailable; could not write unavailability marker.")
            return 1
        print("PaperBot observation unavailable; last verified health evidence is retained by the collector.")
        return 0
    print(f"Saved {len(value['entries'])} normalized PaperBot collection events.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
