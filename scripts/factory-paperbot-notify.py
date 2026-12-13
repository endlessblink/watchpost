#!/usr/bin/env python3
"""Deliver at most one local desktop warning per sustained PaperBot incident."""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import uuid


def stamp(value):
    try:
        t = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return t.astimezone(timezone.utc) if t.tzinfo else None
    except (AttributeError, ValueError, OverflowError):
        return None


def pending(data, sent, now, *, mark_current=False):
    if data.get("schema") != "paperbot-collection-health-1" or data.get("state") not in {"degraded", "overdue"}:
        return None
    incident = data.get("incident")
    if not isinstance(incident, dict) or incident.get("state") != "open":
        return None
    incident_id = incident.get("id")
    try:
        if str(uuid.UUID(incident_id)) != incident_id or incident_id == sent:
            return None
    except (ValueError, TypeError, AttributeError):
        return None
    opened, captured = stamp(incident.get("opened_at")), stamp(data.get("capture_at"))
    if not opened or not captured or not timedelta(0) <= now-captured <= timedelta(minutes=30):
        return None
    if not mark_current and captured - opened < timedelta(minutes=14):
        return None
    return incident_id


def read_json(p):
    try:
        fd = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return {}
            raw = f.read(64*1024 + 1)
        data = json.loads(raw) if len(raw) <= 64*1024 else None
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError, RecursionError):
        return {}


def save(p, value):
    with tempfile.NamedTemporaryFile(mode="w", dir=p.parent, prefix=".paperbot-notify-", delete=False) as f:
        tmp = Path(f.name)
        try:
            json.dump({"last_notified": value}, f)
            f.flush()
            os.fsync(f.fileno())
            tmp.replace(p)
        finally:
            tmp.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("data_dir", type=Path)
    parser.add_argument("state_dir", type=Path)
    parser.add_argument("--mark-current", action="store_true", help="deduplicate an incident communicated separately; do not send")
    args = parser.parse_args()
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    store = args.state_dir / "last-desktop-warning.json"
    fd = os.open(args.state_dir / ".lock", os.O_CREAT | os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "rb") as lock:
        if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
            return 1
        fcntl.flock(lock, fcntl.LOCK_EX)
        health = read_json(args.data_dir / "paperbot-collection-health.json")
        incident = pending(health, read_json(store).get("last_notified"), datetime.now(timezone.utc), mark_current=args.mark_current)
        if not incident:
            return 0
        if not args.mark_current:
            body = ("No recent RSS collection has completed."
                    if health["state"] == "overdue" else "RSS collection is still reporting a partial result.")
            completed = stamp(health.get("last_completed_at"))
            last = completed.astimezone().strftime("%d %b, %H:%M %Z") if completed else "not observed"
            try:
                subprocess.run(
                    ["/usr/bin/notify-send", "--app-name=Watchpost", "PaperBot needs attention",
                     f"{body} Last completion: {last}. See Watchpost → Health."],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    timeout=4, check=True,
                )
            except (OSError, subprocess.SubprocessError):
                return 0  # logged-in desktop may be absent; retry at next collection
        save(store, incident)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
