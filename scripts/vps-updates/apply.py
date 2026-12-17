#!/usr/bin/env python3
"""Apply ONE update Noam said yes to, on the VPS (TASK-1866). Never run without his yes on that item's card.

    ssh <host> systemd-run --quiet --wait --pipe --collect --unit vps-update-<n> python3 - <mode> <base64 payload> < apply.py

modes: docker | apt | snapshot. Every mode prints one JSON result line. Order for docker and apt:
back up -> record how things answer now -> update -> check they answer as before -> if not, roll back by itself and
check again. Running inside a systemd unit keeps it going if the SSH connection drops. One apply at a time (flock).
"""
import base64
import fcntl
import glob
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

STAMP = time.strftime('%Y%m%d-%H%M')
BACKUPS = '/var/backups/vps-updates'
log = []


def run(args, timeout=900, env=None, quiet=False):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, env=env)
    if not quiet:  # the health polling is left out, so the log shows what changed
        log.append({'cmd': ' '.join(args)[:300], 'code': p.returncode, 'err': p.stderr.strip()[-300:]})
    return p


def probe_http(port):
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/', timeout=8) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0  # nothing answered


def running_services():
    p = run(['systemctl', 'list-units', '--type=service', '--state=running', '--no-legend', '--plain'], timeout=30, quiet=True)
    return sorted(line.split()[0] for line in p.stdout.splitlines() if line.strip())


def running_containers():
    p = run(['docker', 'ps', '--format', '{{.Names}}'], timeout=30, quiet=True)
    return sorted(p.stdout.split())


def snapshot():
    return {'services': running_services(), 'containers': running_containers()}


def missing(before, after):
    return {k: sorted(set(before[k]) - set(after[k])) for k in before}


# ---------- docker ----------

def container_state(name):
    p = run(['docker', 'inspect', '-f', '{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.RestartCount}}|{{.Image}}', name], timeout=30, quiet=True)
    if p.returncode != 0:
        return {'running': False, 'health': '', 'restarts': -1, 'image': ''}
    running, health, restarts, image = p.stdout.strip().split('|')
    return {'running': running == 'true', 'health': health, 'restarts': int(restarts or 0), 'image': image}


def docker_health(pl):
    st = container_state(pl['container'])
    ports = {p['host_port']: probe_http(p['host_port']) for p in pl.get('ports', []) if p.get('host_ip') in ('', '0.0.0.0', '127.0.0.1')}
    return {**st, 'http': ports}


def answers_as_before(before, now):
    if not now['running']:
        return False, 'the container is not running'
    if before.get('health') == 'healthy' and now.get('health') != 'healthy':
        return False, f"health is {now.get('health') or 'none'}, was healthy"
    for port, code in before.get('http', {}).items():
        if 0 < code < 500 and not (0 < now['http'].get(port, 0) < 500):
            return False, f'port {port} answered {code} before and {now["http"].get(port, 0)} now'
    return True, 'answers as before'


def wait_healthy(pl, before, seconds=150):
    good, why, now = 0, 'not checked', {}
    start_restarts = None
    end = time.time() + seconds
    while time.time() < end:
        time.sleep(6)
        now = docker_health(pl)
        if start_restarts is None:
            start_restarts = now['restarts']
        ok, why = answers_as_before(before, now)
        if ok and now['restarts'] != start_restarts:
            ok, why = False, 'the container keeps restarting'
        good = good + 1 if ok else 0
        if good >= 3:  # three good checks in a row (about 18 seconds)
            return True, why, now
    return False, why, now


def compose(pl, *args):
    cmd = ['docker', 'compose', '--project-directory', pl['compose_dir']]
    for f in [x for x in (pl.get('compose_files') or '').split(',') if x]:
        cmd += ['-f', f]
    return run(cmd + list(args), timeout=900)


def apply_docker(pl):
    ref = pl['image_ref']
    repo = ref.rsplit(':', 1)[0] if ':' in ref.split('/')[-1] else ref
    backup = f'{repo}:before-{STAMP}'
    before = docker_health(pl)
    res = {'backup': backup, 'before': before}
    if run(['docker', 'tag', before['image'] or pl['image_id'], backup], timeout=60).returncode != 0:
        return {**res, 'ok': False, 'stage': 'backup', 'why': 'could not keep the current image, nothing was changed'}
    if compose(pl, 'pull', pl['service']).returncode != 0:
        return {**res, 'ok': False, 'stage': 'pull', 'why': 'download of the new image failed, nothing was changed'}
    new_id = run(['docker', 'image', 'inspect', '-f', '{{.Id}}', ref], timeout=60).stdout.strip()
    if new_id == before['image']:
        return {**res, 'ok': True, 'stage': 'nothing', 'why': 'the newest image is the one already running'}
    if compose(pl, 'up', '-d', '--no-deps', pl['service']).returncode == 0:
        ok, why, after = wait_healthy(pl, before)
        if ok:
            return {**res, 'ok': True, 'stage': 'updated', 'why': why, 'after': after, 'new_image': new_id}
    else:
        ok, why, after = False, 'starting the new version failed', {}
    # Roll back: the old image gets its name back and the service starts from it again.
    run(['docker', 'tag', backup, ref], timeout=60)
    compose(pl, 'up', '-d', '--no-deps', '--pull', 'never', pl['service'])
    back_ok, back_why, back_state = wait_healthy(pl, before)
    return {**res, 'ok': False, 'stage': 'rolled-back' if back_ok else 'rollback-failed', 'why': why, 'after': after,
            'rollback_check': back_why, 'rollback_state': back_state}


# ---------- apt ----------

def apply_apt(pl):
    os.makedirs(BACKUPS, exist_ok=True)
    pkgs = pl['packages']
    listing = f'{BACKUPS}/dpkg-{STAMP}.txt'
    with open(listing, 'w') as f:
        f.write(run(['dpkg-query', '-W', '-f', '${Package}=${Version}\n'], timeout=60).stdout)
    debs = f'{BACKUPS}/debs-{STAMP}'
    os.makedirs(debs, exist_ok=True)
    saved = []
    for p in pkgs:
        if p.get('rollback_ok'):
            r = subprocess.run(['apt-get', 'download', f"{p['name']}={p['from']}"], cwd=debs, capture_output=True, text=True, timeout=300)
            if r.returncode == 0:
                saved.append(p['name'])
    before = snapshot()
    env = {**os.environ, 'DEBIAN_FRONTEND': 'noninteractive', 'NEEDRESTART_MODE': 'a'}
    up = run(['apt-get', 'install', '--only-upgrade', '-y', '-o', 'Dpkg::Options::=--force-confold',
              '-o', 'Dpkg::Options::=--force-confdef'] + [p['name'] for p in pkgs], timeout=3600, env=env)
    res = {'listing': listing, 'saved_for_rollback': len(saved), 'packages': len(pkgs), 'before': before}
    gone = {}
    for _ in range(12):  # up to two minutes for services to settle
        time.sleep(10)
        gone = missing(before, snapshot())
        if not any(gone.values()):
            break
    if up.returncode == 0 and not any(gone.values()):
        return {**res, 'ok': True, 'stage': 'updated', 'why': 'every service and container that ran before runs now'}
    why = 'the upgrade itself failed' if up.returncode != 0 else f'stopped after the update: {gone}'
    files = glob.glob(f'{debs}/*.deb')
    if files:
        run(['dpkg', '-i', '--force-confold'] + files, timeout=1800, env=env)
    for svc in gone.get('services', []):
        run(['systemctl', 'restart', svc], timeout=120)
    for c in gone.get('containers', []):
        run(['docker', 'start', c], timeout=120)
    time.sleep(20)
    still = missing(before, snapshot())
    not_back = [p['name'] for p in pkgs if p['name'] not in saved]
    return {**res, 'ok': False, 'stage': 'rolled-back' if not any(still.values()) else 'rollback-failed', 'why': why,
            'still_missing': still, 'could_not_roll_back': not_back}


def main():
    mode = sys.argv[1]
    payload = json.loads(base64.b64decode(sys.argv[2]).decode()) if len(sys.argv) > 2 else {}
    if mode == 'snapshot':
        print(json.dumps(snapshot()))
        return
    lock = open(os.environ.get('VPS_UPDATE_LOCK', '/run/vps-update.lock'), 'w')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print(json.dumps({'ok': False, 'stage': 'busy', 'why': 'another update is running now; nothing was changed'}))
        return
    try:
        result = apply_docker(payload) if mode == 'docker' else apply_apt(payload) if mode == 'apt' else {'ok': False, 'why': f'unknown mode {mode}'}
    except Exception as e:  # report, never die silently
        result = {'ok': False, 'stage': 'error', 'why': str(e)[:300]}
    result['log'] = log[-30:]
    print(json.dumps(result))


if __name__ == '__main__':
    main()
