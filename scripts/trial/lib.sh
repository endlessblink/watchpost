# One-week trial (Noam 12.12.2026): the factory narrowed to two problems, regressions and lost work.
# Every guard below writes one line per event to the trial log, so at the end of the week there is a plain answer to
# "did it catch or prevent anything real?" (scripts/trial/report.js reads it).
# Test runs (vitest) never write to the real log unless they name one.
if [ -n "${VITEST:-}" ] && [ -z "${WATCHPOST_TRIAL_LOG:-}" ]; then WATCHPOST_TRIAL_LOG=/dev/null; fi
TRIAL_LOG="${WATCHPOST_TRIAL_LOG:-${XDG_STATE_HOME:-$HOME/.local/state}/watchpost-trial/events.jsonl}"
# trial_log KIND [key value]...   never fails the caller
trial_log() {
  local kind="$1"; shift
  mkdir -p "$(dirname "$TRIAL_LOG")" 2>/dev/null || return 0
  node -e '
    const [kind, ...kv] = process.argv.slice(1); const o = { at: new Date().toISOString(), kind };
    for (let i = 0; i + 1 < kv.length; i += 2) o[kv[i]] = kv[i + 1];
    require("fs").appendFileSync(process.env.TRIAL_LOG, JSON.stringify(o) + "\n");
  ' "$kind" "$@" 2>/dev/null || true
}
export TRIAL_LOG
