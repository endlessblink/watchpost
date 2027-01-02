#!/usr/bin/env python3
"""Read-only facts about this server for Watchpost's health check (Noam 30.12.2026). Runs on the server as root.

It changes nothing. It prints one JSON object and judges nothing (judge.js does). Each part that could not be read is
named in "unread", so a part that failed never looks healthy. With --logs it adds what the weekly scan reads.
"""
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CGROUPS = '/sys/fs/cgroup'


def run(args, timeout=30):
    p = subprocess.run(args, capture_output=True, text=True, timeout=timeout, errors='replace')
    if p.returncode != 0:
        raise RuntimeError('%s: %s' % (args[0], (p.stderr or 'exit %d' % p.returncode).strip()[:200]))
    return p.stdout


def system():
    mem = {}
    with open('/proc/meminfo') as f:
        for line in f:
            k, v = line.split(':')
            mem[k] = int(v.split()[0])
    with open('/proc/loadavg') as f:
        load = [float(x) for x in f.read().split()[:3]]
    return {'load': load, 'cpus': os.cpu_count(), 'mem_total_kb': mem['MemTotal'], 'mem_available_kb': mem['MemAvailable']}


def disks():
    out = []
    lines = run(['df', '-P', '-k', '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'overlay', '-x', 'squashfs', '-x', 'efivarfs']).splitlines()[1:]
    for line in lines:
        mount = line.split(None, 5)[5]
        s = os.statvfs(mount)
        used = s.f_blocks - s.f_bfree
        out.append({'mount': mount, 'used_pct': round(100 * used / max(1, used + s.f_bavail)),
                    'inode_pct': round(100 * (s.f_files - s.f_ffree) / s.f_files) if s.f_files else 0})
    return out


def boot():
    with open('/proc/stat') as f:
        at = next(int(x.split()[1]) for x in f if x.startswith('btime'))
    # Newest first. A stop in order leaves a "shutdown" line right before the boot; a crash or a hard reset does not.
    lines = [x for x in run(['last', '-x', '-n', '20', 'reboot', 'shutdown']).splitlines() if x.startswith(('reboot', 'shutdown'))]
    while lines and not lines[0].startswith('reboot'):
        lines.pop(0)
    return {'at': at, 'clean': lines[1].startswith('shutdown') if len(lines) > 1 else None}


def failed_units():
    out = run(['systemctl', 'list-units', '--state=failed', '--no-legend', '--plain', '--no-pager'])
    return [x.split()[0] for x in out.splitlines() if x.strip()]


def units(names):
    out = {}
    for name in names:
        full = name if '.' in name else name + '.service'
        p = subprocess.run(['systemctl', 'is-active', full], capture_output=True, text=True, timeout=15)
        state = p.stdout.strip()
        if not state:
            raise RuntimeError('systemctl: ' + p.stderr.strip()[:200])
        out[full] = state
    return out


def containers():
    ids = run(['docker', 'ps', '-aq', '--no-trunc']).split()
    if not ids:
        return []
    out = []
    for c in json.loads(run(['docker', 'inspect'] + ids, timeout=60)):
        s, h = c['State'], c['HostConfig']
        out.append({'id': c['Id'], 'name': c['Name'].lstrip('/'), 'state': s['Status'], 'health': (s.get('Health') or {}).get('Status', ''),
                    'restart': (h.get('RestartPolicy') or {}).get('Name', ''), 'restarts': c.get('RestartCount', 0),
                    'exit': s.get('ExitCode'), 'oom': bool(s.get('OOMKilled')), 'started': s.get('StartedAt'), 'finished': s.get('FinishedAt')})
    return out


def cpu_limits():
    """Everything that has a CPU limit, and how many of its time slots the limit cut short (since it started)."""
    out = []
    root = os.path.join(CGROUPS, 'system.slice')
    for file in glob.glob(root + '/**/cpu.max', recursive=True):
        try:
            with open(file) as f:
                quota, period = f.read().split()
            if quota == 'max':
                continue
            with open(os.path.join(os.path.dirname(file), 'cpu.stat')) as f:
                stat = dict(x.split() for x in f)
        except (OSError, ValueError):  # it stopped while we looked
            continue
        folder = os.path.dirname(file)
        out.append({'group': os.path.basename(folder), 'inode': os.stat(folder).st_ino, 'cpus': round(int(quota) / int(period), 2),
                    'periods': int(stat.get('nr_periods', 0)), 'throttled': int(stat.get('nr_throttled', 0))})
    return out


def newest(path, depth=3):
    """Newest non-empty file, by time. None when there is none."""
    best = None
    base = path.rstrip('/').count('/')
    for folder, subs, files in os.walk(path):
        if folder.count('/') - base >= depth:
            subs[:] = []
        for name in files:
            try:
                s = os.lstat(os.path.join(folder, name))
            except OSError:
                continue
            if s.st_size and (best is None or s.st_mtime > best):
                best = s.st_mtime
    return best


def backups(places):
    return [{'key': b['key'], 'newest': newest(b['path'])} for b in places]


def watchdog(w):
    """Compares only. Of the settings file, which holds private values, only the one field is ever looked at."""
    try:
        with open(w['file'], 'rb') as f:
            actual = hashlib.sha256(f.read()).hexdigest()
    except FileNotFoundError:
        return {'state': 'missing'}
    with open(w['expected_in']) as f:
        for line in f:
            m = re.match(r'\s*(?:export\s+)?%s=["\']?([0-9a-fA-F]{64})["\']?\s*$' % re.escape(w['field']), line)
            if m:
                return {'state': 'same' if m.group(1).lower() == actual else 'changed'}
    return {'state': 'no-expected'}


def logs():
    """For the weekly scan: how many errors each service logged, and over how many days. No log text: bots write private things there."""
    out = run(['journalctl', '--since', '-7 days', '-p', 'err', '-o', 'json', '--output-fields=_SYSTEMD_UNIT,SYSLOG_IDENTIFIER', '--no-pager'], timeout=180)
    count = {}
    for line in out.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        name = str(e.get('_SYSTEMD_UNIT') or e.get('SYSLOG_IDENTIFIER') or '?')
        name = re.sub(r'^session-.*\.scope$', 'session.scope', name)
        count[name] = count.get(name, 0) + 1
    top = sorted(count.items(), key=lambda x: -x[1])[:40]
    kernel = run(['journalctl', '--since', '-7 days', '-k', '-p', 'warning', '-o', 'cat', '--no-pager'], timeout=180)
    kinds = ['Out of memory', 'oom-kill', 'I/O error', 'EXT4-fs error', 'soft lockup', 'hung_task', 'blocked for more than', 'segfault', 'Call Trace', 'Hardware Error']
    # The journal has a size limit, so it may hold less than a week.
    with subprocess.Popen(['journalctl', '-o', 'short-unix', '--no-pager', '-q'], stdout=subprocess.PIPE, text=True, errors='replace') as p:
        first = p.stdout.readline().split()
        p.kill()
    days = min(7, round((time.time() - float(first[0])) / 86400, 1)) if first else 0
    return {'days_covered': days, 'errors_per_service': [{'name': n, 'count': c} for n, c in top], 'kernel': {k: kernel.count(k) for k in kinds if k in kernel}}


def updates():
    sim = run(['apt-get', '-s', '-o', 'Debug::NoLocking=1', 'upgrade'], timeout=300)
    inst = [x for x in sim.splitlines() if x.startswith('Inst ')]
    sec = sorted({x.split()[1] for x in inst if re.search(r'-security\b', x)})
    return {'waiting': len(inst), 'security': sec[:60], 'reboot_required': os.path.exists('/var/run/reboot-required'), 'running_kernel': os.uname().release}


def sshd():
    want = ('permitrootlogin', 'passwordauthentication', 'kbdinteractiveauthentication')
    return {k: v for k, v in (x.split(None, 1) for x in run(['sshd', '-T']).splitlines() if ' ' in x) if k in want}


def listening():
    """Programs that answer from outside this machine (not loopback)."""
    out = set()
    for line in run(['ss', '-Hltnp']).splitlines():
        p = line.split()
        addr, port = p[3].rsplit(':', 1)
        if re.match(r'^(127\.|\[::1\]|\[::ffff:127\.)', addr):
            continue
        prog = re.search(r'\("([^"]+)"', line)
        out.add((int(port), addr, prog.group(1) if prog else '?'))
    return [{'port': a, 'address': b, 'program': c} for a, b, c in sorted(out)]


def main():
    with open(os.path.join(HERE, 'policy.json')) as f:
        policy = json.load(f)
    with open(os.path.join(HERE, '../../vps/bots.json')) as f:
        bots = json.load(f)
    names = list(policy['expect_units'])
    for b in bots:
        names += [b[k] for k in ('systemdService', 'systemdServiceSecondary') if b.get(k)]
    parts = {'system': system, 'disks': disks, 'boot': boot, 'failed': failed_units, 'units': lambda: units(sorted(set(names))),
             'containers': containers, 'cpu': cpu_limits, 'backups': lambda: backups(policy['backups']), 'watchdog': lambda: watchdog(policy['watchdog'])}
    if '--logs' in sys.argv:
        parts.update({'logs': logs, 'updates': updates, 'sshd': sshd, 'listening': listening})
    facts = {'at': int(time.time()), 'unread': {}}
    for name, read in parts.items():
        try:
            facts[name] = read()
        except Exception as e:
            facts[name] = None
            facts['unread'][name] = str(e)[:200]
    print(json.dumps(facts))


if __name__ == '__main__':
    main()
