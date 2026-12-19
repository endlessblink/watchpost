import { describe, it, expect, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const express = require('express');
const { mountWorkingHereProxy, target, DEFAULT_TARGET } = require('../../modules/working-here-proxy.js');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const servers = [];
afterAll(() => servers.forEach((s) => s.close()));

async function setup(env) {
  const app = express();
  mountWorkingHereProxy(app, { env, timeoutMs: 2000 });
  const srv = http.createServer(app); servers.push(srv);
  return `http://127.0.0.1:${await listen(srv)}`;
}

describe('working-here proxy (19.12)', () => {
  it('defaults to the service port and reads WORKING_HERE_URL', () => {
    expect(target({})).toBe(DEFAULT_TARGET);
    expect(target({ WORKING_HERE_URL: 'http://x:1/' })).toBe('http://x:1');
  });

  it('forwards state reads and takeover writes with their body', async () => {
    const seen = [];
    const svc = http.createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body: b });
        res.writeHead(req.method === 'POST' ? 409 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.method === 'POST' ? { error: 'active' } : { claims: [], issues: [] }));
      });
    });
    servers.push(svc);
    const base = await setup({ WORKING_HERE_URL: `http://127.0.0.1:${await listen(svc)}` });
    const s = await fetch(`${base}/api/working-here/state`);
    expect(s.status).toBe(200);
    expect(await s.json()).toEqual({ claims: [], issues: [] });
    const t = await fetch(`${base}/api/working-here/takeover`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ claim_id: 'C-1' }) });
    expect(t.status).toBe(409);
    expect(seen[1]).toEqual({ method: 'POST', url: '/api/working-here/takeover', body: '{"claim_id":"C-1"}' });
  });

  it('answers 502 with a Hebrew message when the service is down', async () => {
    const base = await setup({ WORKING_HERE_URL: 'http://127.0.0.1:9' });
    const r = await fetch(`${base}/api/working-here/state`);
    expect(r.status).toBe(502);
    expect((await r.json()).message_he).toMatch(/לא עונה/);
  });

  it('is mounted in server.js after the write guard', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8');
    const guard = src.indexOf('writeGuard.mount(app)');
    const proxy = src.indexOf('mountWorkingHereProxy(app)');
    expect(guard).toBeGreaterThan(-1);
    expect(proxy).toBeGreaterThan(guard);
  });

  it('the page tells "not connected" (404) apart from "not answering"', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../home/app.js'), 'utf8');
    expect(src).toMatch(/e\.status === 404 \? null : \{ down: true \}/);
    expect(src).toMatch(/הכלי לא עונה כרגע/);
  });
});
