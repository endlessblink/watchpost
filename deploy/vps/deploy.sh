#!/bin/bash
# Put a Watchpost version live on the VPS hub, check it, and go back by itself if it is not healthy.
#   deploy.sh REF        e.g. deploy.sh main  or  deploy.sh factory/vps-intake
#   deploy.sh --rollback go back to the release that was live before
# Releases: /opt/watchpost/releases/<sha>, live = /opt/watchpost/current. Factory state is in /var/lib/watchpost/factory.
set -euo pipefail
ROOT=/opt/watchpost; REPO=https://github.com/endlessblink/watchpost.git
mkdir -p "$ROOT/releases" /var/lib/watchpost/factory /etc/watchpost
chown -R endlessblink:endlessblink /var/lib/watchpost; chmod 700 /var/lib/watchpost /var/lib/watchpost/factory /etc/watchpost

# The hub runs on its own Node 24 (LTS) in /opt/watchpost/node; the system Node (20, past support) is left alone.
NODE_VERSION=${NODE_VERSION:-24}
if ! /opt/watchpost/node/bin/node -v 2>/dev/null | grep -q "^v$NODE_VERSION\."; then
  arch=$(uname -m); case $arch in x86_64) arch=x64;; aarch64) arch=arm64;; esac
  base=https://nodejs.org/dist/latest-v$NODE_VERSION.x
  file=$(curl -fsS "$base/SHASUMS256.txt" | awk -v a="linux-$arch.tar.xz" '$2 ~ a"$" {print $2}')
  curl -fsSo "/tmp/$file" "$base/$file"
  (cd /tmp && curl -fsS "$base/SHASUMS256.txt" | grep " $file\$" | sha256sum -c -)
  rm -rf /opt/watchpost/node.new && mkdir -p /opt/watchpost/node.new && tar -xJf "/tmp/$file" -C /opt/watchpost/node.new --strip-components=1
  rm -rf /opt/watchpost/node && mv /opt/watchpost/node.new /opt/watchpost/node && rm -f "/tmp/$file"
fi
export PATH=/opt/watchpost/node/bin:$PATH

# Healthy = the inbox answers AND the hub still looks right (Noam 21.12.2026): the main page is the old look with the
# icon rail, and the Projects list answers with at least one project. Either one missing rolls the release back.
looks_right() {
  curl -fsS -m 10 http://127.0.0.1:6011/ | grep -q 'class="rail"' || { echo "smoke: main page has no icon rail"; return 1; }
  curl -fsS -m 30 http://127.0.0.1:6011/api/projects/enriched \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const n=JSON.parse(s).length;console.log("smoke: "+n+" projects");process.exit(n>0?0:1)})' \
    || { echo "smoke: projects list is empty or fails"; return 1; }
}
healthy() { for _ in $(seq 1 20); do curl -fsS -m 5 http://127.0.0.1:6011/api/factory/inbox/how >/dev/null 2>&1 && { looks_right; return; }; sleep 3; done; return 1; }
switch_to() { ln -sfn "$1" "$ROOT/current.new" && mv -Tf "$ROOT/current.new" "$ROOT/current"; systemctl restart watchpost-hub; }

if [ "${1:-}" = "--rollback" ]; then
  prev=$(cat "$ROOT/previous" 2>/dev/null) || { echo "no previous release"; exit 1; }
  cur=$(readlink -f "$ROOT/current"); switch_to "$prev"; echo "$cur" > "$ROOT/previous"
  healthy && { echo "rolled back to $prev"; exit 0; } || { echo "rolled back to $prev but it is not healthy"; exit 1; }
fi

REF=${1:?usage: deploy.sh REF | --rollback}
tmp=$(mktemp -d "$ROOT/releases/.new-XXXX")
git clone -q --depth 1 --branch "$REF" "$REPO" "$tmp"
sha=$(git -C "$tmp" rev-parse --short=12 HEAD); dir="$ROOT/releases/$sha"
if [ -d "$dir" ]; then rm -rf "$tmp"; else mv "$tmp" "$dir"; fi
chmod 755 "$dir"   # mktemp made it 700; the hub runs as endlessblink and must read it
cd "$dir"
npm ci --no-audit --no-fund --silent
chmod -R a+rX "$dir"
# The inbox's own tests must pass on this machine before it goes live.
node node_modules/vitest/vitest.mjs run tests/unit/factory-inbox.test.js >/tmp/watchpost-deploy-tests.log 2>&1 \
  || { echo "inbox tests failed, nothing changed (log: /tmp/watchpost-deploy-tests.log)"; exit 1; }
install -m 644 deploy/vps/watchpost-hub*.service deploy/vps/watchpost-hub*.timer /etc/systemd/system/
chmod +x deploy/vps/*.sh
systemctl daemon-reload
prev=""; [ -L "$ROOT/current" ] && prev=$(readlink -f "$ROOT/current")   # empty on a first install
switch_to "$dir"
systemctl enable -q watchpost-hub watchpost-hub-check.timer watchpost-hub-backup.timer
systemctl start watchpost-hub-check.timer watchpost-hub-backup.timer
if healthy; then
  [ -n "$prev" ] && [ "$prev" != "$dir" ] && echo "$prev" > "$ROOT/previous"
  for old in $(ls -1dt "$ROOT"/releases/*/ | tail -n +6); do   # keep the 5 newest releases, never live or previous
    old=${old%/}; [ "$old" = "$dir" ] || [ "$old" = "$(cat "$ROOT/previous" 2>/dev/null)" ] || rm -rf "$old"; done
  echo "live: $sha"
else
  echo "new release $sha is not healthy"; journalctl -u watchpost-hub -n 30 --no-pager || true
  if [ -n "$prev" ]; then switch_to "$prev"; echo "went back to $prev"; fi
  exit 1
fi
