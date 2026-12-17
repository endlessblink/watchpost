'use strict';
// Isolated real-browser fixture: no running Watchpost, VPS, journal, or live state.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { chromium } = require(require.resolve('playwright', { paths: [
    path.join(__dirname, '../../'), path.join(__dirname, '../../../termfleet')
]}));
const { mountPaperbotHealth } = require('../../health/paperbot-api');

const root = path.resolve(__dirname, '../..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'paperbot-health-'));
const observation = path.join(data, 'paperbot-collection-observation.json');
const receipt = path.join(data, 'paperbot-collection-health.json');
const collector = path.resolve(root, '../brainiac/scripts/paperbot_health.py');
const schema = 'paperbot-journal-observation-1';

function observe(entries, captured = Date.now() - 100) {
    fs.writeFileSync(observation, JSON.stringify({
        schema, captured_at: new Date(captured).toISOString(),
        window_started_at: new Date(captured - 3 * 60 * 60_000).toISOString(),
        entries: entries.map(([minutesAgo, count, degraded]) => ({
            _SYSTEMD_UNIT: 'paperbot-v2-collect.service',
            __REALTIME_TIMESTAMP: String((captured - minutesAgo * 60_000) * 1000),
            MESSAGE: `collect_all_rss_sources ok {'count': ${count}, 'degraded': ${degraded ? 'True' : 'False'}}`
        }))
    }));
    const p = spawnSync('/usr/bin/python3', ['-B', collector, '--data-dir', data], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(fs.readFileSync(receipt));
}

(async () => {
    let browser, server;
    try {
        const app = express();
        app.use(express.static(root));
        mountPaperbotHealth(app, { file: receipt });
        server = app.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const base = `http://127.0.0.1:${server.address().port}`;
        browser = await chromium.launch({
            executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
            chromiumSandbox: true,
            headless: true
        });
        const page = await browser.newPage();
        await page.route('**/*', route => route.request().url().startsWith(base) ?
            route.continue() : route.abort());
        const check = async state => {
            await page.goto(base + '/health/');
            await page.locator(`#paperbot-collection[data-state="${state}"]`).waitFor();
            return page.locator('#paperbot-collection').innerText();
        };
        assert.match(await check('unavailable'), /No fresh VPS collector observation/);
        observe([[80, 1, false]]);
        assert.match(await check('overdue'), /75 minutes/);
        const bad = observe([[4, 64, true], [80, 1, false]]);
        assert.match(await check('degraded'), /Last non-degraded success/);
        assert.match(await page.locator('[data-paperbot="incident"]').innerText(), /Incident open/);
        assert.equal(observe([[4, 64, true]]).incident.id, bad.incident.id);
        const recovered = observe([[1, 0, false], [4, 64, true]]);
        assert.equal(recovered.incident.id, bad.incident.id);
        const before = fs.statSync(receipt).mtimeMs;
        assert.match(await check('healthy'), /0 stored/);
        assert.match(await page.locator('[data-paperbot="incident"]').innerText(), /recovered/i);
        assert.equal(fs.statSync(receipt).mtimeMs, before, 'GET is read only');
        console.log('Health page renders unavailable, overdue, persistent degraded, and zero-item recovery end to end.');
    } finally {
        await browser?.close();
        if (server) await new Promise(resolve => server.close(resolve));
        fs.rmSync(data, { recursive: true, force: true });
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
