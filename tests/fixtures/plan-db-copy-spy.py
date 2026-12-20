# Runs bin/plan-db with every file copy recorded (one JSON line per copy in $COPY_SPY_LOG), so a test can prove that a
# read-only context call never copies the canonical plan store (20.12: a 2.1 GB copy per call).
import json
import os
import runpy
import shutil
import sys

log = os.environ["COPY_SPY_LOG"]


def spy(name):
    original = getattr(shutil, name)

    def recorded(src, dst, *args, **kwargs):
        with open(log, "a") as f:
            f.write(json.dumps({"fn": name, "src": os.fspath(src)}) + "\n")
        return original(src, dst, *args, **kwargs)

    setattr(shutil, name, recorded)


for name in ("copyfile", "copy", "copy2"):
    spy(name)

plan_db = sys.argv[1]
sys.argv = [plan_db] + sys.argv[2:]
runpy.run_path(plan_db, run_name="__main__")
