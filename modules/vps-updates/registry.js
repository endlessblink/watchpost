'use strict';
// Read-only lookups for the weekly VPS update check (TASK-1866): what an image tag points to today in its registry,
// which newer version tags exist, and what the release notes say. Anonymous pulls only; nothing is downloaded but
// manifests, one config blob and release notes. `fetchImpl` is injectable so tests never touch the network.

const ACCEPT = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

// "searxng/searxng:latest" -> { registry: 'registry-1.docker.io', repo: 'searxng/searxng', tag: 'latest' }
function parseRef(ref) {
    let rest = String(ref || '').split('@')[0];
    let registry = 'registry-1.docker.io';
    const first = rest.split('/')[0];
    if (rest.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost')) {
        registry = first;
        rest = rest.slice(first.length + 1);
    }
    let tag = 'latest';
    const colon = rest.lastIndexOf(':');
    if (colon > 0) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
    if (registry === 'registry-1.docker.io' && !rest.includes('/')) rest = `library/${rest}`;
    if (registry === 'docker.io') registry = 'registry-1.docker.io';
    return { registry, repo: rest, tag };
}

// The digest the image was pulled with, from RepoDigests ("repo@sha256:..."), matched to this ref's repository.
function localDigest(container) {
    const { registry, repo } = parseRef(container.image_ref);
    const names = new Set([repo, repo.replace(/^library\//, ''), `${registry}/${repo}`, `docker.io/${repo}`]);
    for (const d of container.repo_digests || []) {
        const [name, digest] = d.split('@');
        if (names.has(name) || names.has(name.replace(/^docker\.io\//, ''))) return digest;
    }
    return '';
}

class Registry {
    constructor({ fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
        this.fetch = fetchImpl;
        this.timeoutMs = timeoutMs;
        this.tokens = new Map();
    }

    async get(url, headers = {}) {
        return this.fetch(url, { headers, signal: AbortSignal.timeout(this.timeoutMs) });
    }

    // Registries answer 401 with a WWW-Authenticate Bearer challenge; an anonymous token from that realm reads public repos.
    async authed(registry, repo, path, headers = {}) {
        const url = `https://${registry}/v2/${repo}/${path}`;
        const key = `${registry}/${repo}`;
        const withToken = () => (this.tokens.get(key) ? { ...headers, Authorization: `Bearer ${this.tokens.get(key)}` } : headers);
        let res = await this.get(url, withToken());
        if (res.status !== 401) return res;
        const ch = String(res.headers.get('www-authenticate') || '');
        const realm = /realm="([^"]+)"/.exec(ch);
        if (!realm) return res;
        const q = new URLSearchParams();
        const service = /service="([^"]+)"/.exec(ch);
        if (service) q.set('service', service[1]);
        q.set('scope', `repository:${repo}:pull`);
        const tr = await this.get(`${realm[1]}?${q}`);
        if (!tr.ok) return res;
        const tj = await tr.json();
        this.tokens.set(key, tj.token || tj.access_token || '');
        res = await this.get(url, withToken());
        return res;
    }

    // What the tag points to now: its digest, plus version and build date read from the amd64 image's config.
    async latest(ref) {
        const { registry, repo, tag } = parseRef(ref);
        const res = await this.authed(registry, repo, `manifests/${tag}`, { Accept: ACCEPT });
        if (!res.ok) throw new Error(`${registry}/${repo}:${tag} answered ${res.status}`);
        const digest = res.headers.get('docker-content-digest') || '';
        let manifest = await res.json();
        if (Array.isArray(manifest.manifests)) {
            const pick = manifest.manifests.find(m => m.platform && m.platform.os === 'linux' && m.platform.architecture === 'amd64')
                || manifest.manifests[0];
            const r2 = await this.authed(registry, repo, `manifests/${pick.digest}`, { Accept: ACCEPT });
            if (!r2.ok) return { digest, version: '', created: '' };
            manifest = await r2.json();
        }
        let version = '', created = '';
        if (manifest.config && manifest.config.digest) {
            const r3 = await this.authed(registry, repo, `blobs/${manifest.config.digest}`);
            if (r3.ok) {
                const cfg = await r3.json();
                created = cfg.created || '';
                version = ((cfg.config || {}).Labels || {})['org.opencontainers.image.version'] || '';
            }
        }
        return { digest, version, created };
    }

    // Every tag of the repository (paged), for pinned images: is there a newer release than the pinned one?
    async tags(ref, { max = 5000 } = {}) {
        const { registry, repo } = parseRef(ref);
        const all = [];
        let path = 'tags/list?n=1000';
        while (path && all.length < max) {
            const res = await this.authed(registry, repo, path);
            if (!res.ok) throw new Error(`${registry}/${repo} tags answered ${res.status}`);
            const j = await res.json();
            all.push(...(j.tags || []));
            const link = /<([^>]+)>;\s*rel="next"/.exec(String(res.headers.get('link') || ''));
            path = link ? link[1].replace(/^\/v2\/[^?]+\//, '') : '';
        }
        return all;
    }

    // Release notes between two versions from a GitHub source repo, newest first (title, body, url).
    async releaseNotes(source) {
        const m = /github\.com\/([^/]+\/[^/#?]+)/.exec(String(source || ''));
        if (!m) return null;
        const res = await this.get(`https://api.github.com/repos/${m[1].replace(/\.git$/, '')}/releases?per_page=30`,
            { Accept: 'application/vnd.github+json', 'User-Agent': 'watchpost-update-check' });
        if (!res.ok) return null;
        return (await res.json()).map(r => ({ tag: r.tag_name, name: r.name || r.tag_name, body: r.body || '', url: r.html_url,
            published: r.published_at }));
    }
}

module.exports = { Registry, parseRef, localDigest, ACCEPT };
