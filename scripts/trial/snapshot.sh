#!/bin/bash
# Never lose unsaved work (trial, Noam 12.12.2026). Watchpost runs straight from its working folder, where several
# agents leave unsaved changes side by side; one `git checkout .`, `reset --hard`, `clean -f` or `stash` by any agent
# wipes the others' work. A snapshot copies every unsaved change (and new files up to 20 MB) of a working folder into
# a hidden git ref, refs/watchpost-snapshots/<folder>/<time>, WITHOUT touching the folder, the index or any branch:
# it builds the copy in a private index file. Nothing is ever blocked; at worst the work comes back from a snapshot.
#
#   snapshot.sh snap REPO [WHY]        snapshot every working folder (worktree) of REPO that has unsaved changes
#   snapshot.sh tree DIR               print the id of the code that would run from DIR now (for "tested == started")
#   snapshot.sh list REPO              list snapshots, newest first, with how to get a file back
#   snapshot.sh prune REPO [DAYS]      drop snapshots older than DAYS (default 14)
#   snapshot.sh restore DIR REF PATH... put PATHs back in DIR as they were in snapshot REF (snapshots DIR first)
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
. "$HERE/lib.sh"
MAX_BYTES="${WATCHPOST_SNAPSHOT_MAX_BYTES:-20971520}"
NS=refs/watchpost-snapshots

# Fill a private index with DIR's HEAD plus its unsaved changes; print the tree id. $2 = all | code.
build_tree() {
  local dir="$1" what="$2" idx; idx="$(mktemp)"
  (
    cd "$dir" || exit 1
    export GIT_INDEX_FILE="$idx"
    if git rev-parse -q --verify HEAD >/dev/null; then git read-tree HEAD; else git read-tree --empty; fi
    git add -u . >/dev/null 2>&1
    # New (untracked, not ignored) files: everything up to MAX_BYTES for a snapshot, only code files for "tree".
    git ls-files -o --exclude-standard -z | while IFS= read -r -d '' f; do
      [ -f "$f" ] && [ ! -L "$f" ] || continue
      if [ "$what" = code ]; then case "$f" in *.js|*.mjs|*.cjs|*.html|*.css|*.sh) ;; *) continue ;; esac; fi
      [ "$(stat -c %s "$f" 2>/dev/null || echo 0)" -le "$MAX_BYTES" ] && printf '%s\0' "$f"
    done | git add --pathspec-from-file=- --pathspec-file-nul -f >/dev/null 2>&1
    if [ "$what" = code ]; then
      # Files the server rewrites while it runs are not code.
      git rm -q --cached --ignore-unmatch projects.json >/dev/null 2>&1
    fi
    git write-tree
  )
  local rc=$?; rm -f "$idx"; return $rc
}

slug() { local d="$1" main="$2"; [ "$d" = "$main" ] && echo main || basename "$d" | tr -c 'A-Za-z0-9._\n-' '_'; }

snap_one() { # DIR MAIN WHY
  local dir="$1" main="$2" why="$3" name tree head last lasttree commit ref
  [ -n "$(git -C "$dir" status --porcelain 2>/dev/null)" ] || return 0
  name="$(slug "$dir" "$main")"
  tree="$(build_tree "$dir" all)" || { echo "snapshot of $dir failed" >&2; return 1; }
  last="$(git -C "$main" for-each-ref --sort=-refname --count=1 --format='%(objectname)' "$NS/$name/")"
  if [ -n "$last" ]; then lasttree="$(git -C "$main" rev-parse "$last^{tree}" 2>/dev/null)"; [ "$lasttree" = "$tree" ] && { echo "unchanged $name (already in a snapshot)"; return 0; }; fi
  head="$(git -C "$dir" rev-parse -q --verify HEAD)"
  commit="$(git -C "$dir" -c user.name='Watchpost snapshot' -c user.email='snapshot@localhost' commit-tree "$tree" ${head:+-p "$head"} -m "snapshot of unsaved work in $dir ($why)")" || return 1
  ref="$NS/$name/$(date +%Y%m%d-%H%M%S)"
  git -C "$main" update-ref "$ref" "$commit" || return 1
  local files; files="$(git -C "$dir" diff --name-only "${head:-4b825dc642cb6eb9a060e54bf8d69288fbee4904}" "$commit" | wc -l)"
  trial_log snapshot folder "$name" ref "$ref" files "$files" why "$why"
  echo "$ref ($files files)"
}

case "${1:-}" in
  snap)
    REPO="${2:?snapshot.sh snap REPO [WHY]}"; WHY="${3:-timer}"
    MAIN="$(cd "$REPO" && cd "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")" && pwd)" || exit 1
    rc=0
    while IFS= read -r line; do
      case "$line" in worktree\ *) d="${line#worktree }"; [ -d "$d" ] && { snap_one "$d" "$MAIN" "$WHY" || rc=1; } ;; esac
    done < <(git -C "$MAIN" worktree list --porcelain)
    exit $rc ;;
  tree) build_tree "${2:?snapshot.sh tree DIR}" code ;;
  list)
    git -C "${2:?snapshot.sh list REPO}" for-each-ref --sort=-refname --format='%(refname) %(contents:subject)' "$NS/" | head -${3:-30}
    echo
    echo "get a file back:   git checkout <ref> -- <path>      see what is in one:   git show --stat <ref>" ;;
  prune)
    REPO="${2:?snapshot.sh prune REPO [DAYS]}"; DAYS="${3:-14}"; cut="$(date -d "-$DAYS days" +%Y%m%d-%H%M%S)"
    git -C "$REPO" for-each-ref --format='%(refname)' "$NS/" | while read -r r; do
      [ "${r##*/}" \< "$cut" ] && git -C "$REPO" update-ref -d "$r"
    done; exit 0 ;;
  restore)
    DIR="${2:?snapshot.sh restore DIR REF PATH...}"; REF="${3:?REF}"; shift 3; [ $# -gt 0 ] || { echo "name the files to bring back" >&2; exit 2; }
    "$0" snap "$DIR" "before restore from $REF" >/dev/null
    git -C "$DIR" restore --source="$REF" --worktree -- "$@" && trial_log restored ref "$REF" files "$*" && echo "restored $# path(s) from $REF" ;;
  *) sed -n '2,14p' "$0"; exit 2 ;;
esac
