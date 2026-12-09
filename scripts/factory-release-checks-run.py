#!/usr/bin/env python3
"""AI Work Factory: run a queue of release checks (JSON lines {"name","cmd","strict"}) N at a time, never stopping at the
first failure, then run each failed check once more ALONE. A check passes if it passed, or if that lone rerun passed (it is
then named as one that needed the rerun). A "strict" check (one the factory repeats on purpose, e.g. the Desk's ring check
x3) runs alone, after the others, and gets no rerun: every one of its runs must pass. Exit 0 only when every check passed.
8.12.2026 Desk: on unchanged live code a check timed out under four parallel jobs, while the change's real failures failed
the same way alone; the Desk's own runner stops at the first failure, which hid the rest.
usage: factory-release-checks-run.py QUEUE LOGS JOBS"""
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


# The Desk refuses heavy checks while one of its own releases runs ("REFUSED: the release of X runs since T; nothing heavy
# beside it (wait for FILE to go)"). That says nothing about the change: wait for FILE to go and run the check again.
# (8.12.2026: a release started by another session mid-check refused four checks of attempt 6.)
BUSY = re.compile(r"REFUSED: the release of \S+ runs since .*\(wait for (\S+) to go\)")
BUSY_WAIT_SECONDS = int(os.environ.get("FACTORY_BUSY_WAIT_SECONDS", str(3 * 3600)))


def run(entry, logs, suffix=""):
    log = logs / f"factory-{entry['name']}{suffix}.log"
    deadline = time.monotonic() + BUSY_WAIT_SECONDS
    while True:
        with log.open("wb") as out:
            rc = subprocess.call(entry["cmd"], stdout=out, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                 start_new_session=True, preexec_fn=lambda: os.nice(10))
        busy = BUSY.search(log.read_text(errors="replace")) if rc else None
        if not busy or time.monotonic() > deadline:
            return entry, rc, log
        while Path(busy.group(1)).exists() and time.monotonic() < deadline:
            time.sleep(float(os.environ.get("FACTORY_BUSY_POLL_SECONDS", "20")))


def tail(log, n=5):
    return "\n".join(log.read_text(errors="replace").splitlines()[-n:])


def main(argv):
    queue, logs, jobs = Path(argv[0]), Path(argv[1]), max(1, int(argv[2]))
    entries = [json.loads(line) for line in queue.read_text().splitlines() if line.strip()]
    # Strict checks run alone, one after another, after the rest: on a busy machine the Desk's ring check timed out even on
    # unchanged live code among four parallel jobs (8.12.2026), so only a lone run says anything about the change.
    loose = [e for e in entries if not e.get("strict")]
    with ThreadPoolExecutor(max_workers=jobs) as pool:
        results = list(pool.map(lambda e: run(e, logs), loose))
    results += [run(e, logs) for e in entries if e.get("strict")]
    failed, rerun_ok = [], []
    for entry, rc, log in results:
        if rc == 0:
            continue
        if entry.get("strict"):
            failed.append((entry["name"], log))
            continue
        _, rc2, log2 = run(entry, logs, "-alone")
        if rc2 == 0:
            rerun_ok.append(entry["name"])
        else:
            failed.append((entry["name"], log2))
    if rerun_ok:
        print(f"passed only when run again alone (failed once among {jobs} parallel jobs): {', '.join(rerun_ok)}", flush=True)
    for name, log in failed:
        print(tail(log), flush=True)
        print(f"check '{name}' failed: {log}", flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
