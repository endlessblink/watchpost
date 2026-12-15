#!/usr/bin/env python3
"""Read-only facts about the VPS for the weekly update check (Noam 15.12.2026, TASK-1866).

Run on the server as `ssh <host> python3 - < collect.py`. It changes nothing: it only lists containers and their
images, the waiting apt upgrades (a dry run), whether a reboot is pending, and a few runtime versions. It prints one
JSON object; all the judging happens on the PC (modules/vps-updates/), where it can be tested.
"""
import json
import os
import re
import subprocess
import time


def run(args, timeout=120):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except Exception as e:  # a missing tool is a fact, not a crash
        return 127, '', str(e)


def containers(errors):
    code, out, err = run(['docker', 'ps', '-q'])
    if code != 0:
        errors.append('docker ps: ' + err.strip()[:200])
        return []
    ids = out.split()
    if not ids:
        return []
    code, out, err = run(['docker', 'inspect'] + ids)
    if code != 0:
        errors.append('docker inspect: ' + err.strip()[:200])
        return []
    images = {}
    res = []
    for c in json.loads(out):
        image_id = c.get('Image', '')
        if image_id not in images:
            c2, o2, _ = run(['docker', 'image', 'inspect', image_id])
            images[image_id] = json.loads(o2)[0] if c2 == 0 else {}
        img = images[image_id]
        labels = (c.get('Config') or {}).get('Labels') or {}
        img_labels = (img.get('Config') or {}).get('Labels') or {}
        ports = []
        for p, binds in ((c.get('HostConfig') or {}).get('PortBindings') or {}).items():
            for b in binds or []:
                if b.get('HostPort'):
                    ports.append({'container': p, 'host_ip': b.get('HostIp') or '', 'host_port': b['HostPort']})
        state = c.get('State') or {}
        res.append({
            'name': c.get('Name', '').lstrip('/'),
            'image_ref': (c.get('Config') or {}).get('Image', ''),
            'image_id': image_id,
            'repo_tags': img.get('RepoTags') or [],
            'repo_digests': img.get('RepoDigests') or [],
            'image_created': img.get('Created', ''),
            'image_version': img_labels.get('org.opencontainers.image.version', ''),
            'image_source': img_labels.get('org.opencontainers.image.source', ''),
            'compose_dir': labels.get('com.docker.compose.project.working_dir', ''),
            'compose_files': labels.get('com.docker.compose.project.config_files', ''),
            'compose_service': labels.get('com.docker.compose.service', ''),
            'running': bool(state.get('Running')),
            'health': (state.get('Health') or {}).get('Status', ''),
            'ports': ports,
        })
    return res


INST = re.compile(r'^Inst (\S+) \[([^\]]+)\] \((\S+) (.+?) \[[^\]]+\]\)')


def apt(errors):
    code, out, err = run(['apt-get', '-s', '-o', 'Debug::NoLocking=1', 'upgrade'], timeout=300)
    if code != 0:
        errors.append('apt-get -s upgrade: ' + err.strip()[:200])
        return {'upgrades': [], 'kept_back': []}
    ups = []
    for line in out.splitlines():
        m = INST.match(line)
        if m:
            ups.append({'name': m.group(1), 'from': m.group(2), 'to': m.group(3), 'origins': m.group(4)})
    kept = []
    lines = out.splitlines()
    for i, line in enumerate(lines):
        if line.startswith('The following packages have been kept back'):
            for nxt in lines[i + 1:]:
                if not nxt.startswith(' '):
                    break
                kept += nxt.split()
    # Can the version installed now still be fetched again (for a rollback)? apt-cache policy lists every version
    # it knows with its sources; a version known only from /var/lib/dpkg/status cannot be reinstalled.
    names = [u['name'] for u in ups]
    sources = {}
    if names:
        _, out, _ = run(['apt-cache', 'policy'] + names, timeout=120)
        cur, cur_ver = None, None
        for line in out.splitlines():
            if line and not line.startswith(' '):
                cur, cur_ver = line.rstrip(':'), None
                sources[cur] = {}
                continue
            m = re.match(r'^\s+(?:\*\*\*\s+)?(\S+)\s+-?\d+$', line)
            if m and cur and not line.strip().startswith(('Installed', 'Candidate', 'Version')):
                cur_ver = m.group(1)
                sources[cur].setdefault(cur_ver, [])
                continue
            m = re.match(r'^\s+-?\d+\s+(\S+)', line)
            if m and cur and cur_ver:
                sources[cur][cur_ver].append(m.group(1))
    for u in ups:
        known = sources.get(u['name'], {}).get(u['from'], [])
        u['rollback_ok'] = any(s != '/var/lib/dpkg/status' for s in known)
    return {'upgrades': ups, 'kept_back': kept}


def reboot():
    path = '/var/run/reboot-required'
    if not os.path.exists(path):
        return {'required': False}
    pkgs = []
    try:
        with open(path + '.pkgs') as f:
            pkgs = sorted(set(x.strip() for x in f if x.strip()))
    except OSError:
        pass
    return {'required': True, 'since': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(os.path.getmtime(path))),
            'packages': pkgs}


def versions():
    out = {}
    for name, args in {'node': ['node', '-v'], 'docker': ['docker', 'version', '--format', '{{.Server.Version}}'],
                       'python': ['python3', '-V']}.items():
        code, o, _ = run(args, timeout=20)
        if code == 0 and o.strip():
            out[name] = o.strip().split()[-1].lstrip('v')
    code, o, _ = run(['uptime', '-s'], timeout=10)
    if code == 0:
        out['booted'] = o.strip()
    _, o, _ = run(['apt-config', 'dump', 'APT::Periodic::Unattended-Upgrade'], timeout=10)
    out['unattended_upgrades'] = '"1"' in o
    return out


def main():
    errors = []
    facts = {
        'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'host': os.uname().nodename,
        'containers': containers(errors),
        'apt': apt(errors),
        'reboot': reboot(),
        'versions': versions(),
        'errors': errors,
    }
    print(json.dumps(facts))


if __name__ == '__main__':
    main()
