# Test-only clock: run the real CLI, store and locks at one logical lease instant.
# Each concurrent wave finishes before its caller advances to the next instant.
import runpy
import sys
import time

instant = float(sys.argv[1])
plan_db = sys.argv[2]
sys.argv = [plan_db] + sys.argv[3:]
time.time = lambda: instant
runpy.run_path(plan_db, run_name="__main__")
