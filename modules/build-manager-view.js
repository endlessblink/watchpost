'use strict';

// The Releases page for a product reader (Noam, 10.11: "way too technical ... I need to understand where things
// stand, what was the build around, what should be reran"). The manager's own records are per saved change and
// per check; this module turns them into pieces of work in plain words: what was asked, what changed, where it
// stands, what needs attention. It only reads. Presentation settings live in their own file (view.json) because
// anything added to a project entry changes that project's policy fingerprint and would re-run its checks.

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { builtItems } = require('./build-manager');

const ACTIVE = ['pending', 'checking', 'queued', 'building', 'deploying'];
const RANK = { broken: 0, checking: 1, ready: 2, live: 3, covered: 4 };

const clip = (text, max) => text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const pretty = id => id.replace(/-(watch|sandbox|copy)$/, '').replace(/-/g, ' ').replace(/^./, c => c.toUpperCase());

// A name short enough for a card: the opening clause of the sentence, never cut in the middle of a word.
function shortName(text, max = 60) {
    let name = String(text || '').trim();
    const stop = name.search(/[,:;]| — | - |\. /);
    if (stop >= 12) name = name.slice(0, stop);
    name = name.replace(/[.\s]+$/, '');
    if (name.length <= max) return name;
    const cut = name.slice(0, max);
    return `${cut.slice(0, cut.lastIndexOf(' ') > 20 ? cut.lastIndexOf(' ') : max).trimEnd()}…`;
}

// A saved change's message, as the projects write it: a plain sentence, the plan item, the cause, his words.
function parseMessage(body) {
    const lines = String(body || '').split('\n').map(line => line.trim());
    let what = lines[0] || '';
    let plan = '';
    const tag = what.match(/\s*\bPlan (\d+(?:\.\d+)*)(?: done)?\.?$/i);
    if (tag) { plan = tag[1]; what = what.slice(0, tag.index).trim(); }
    let asked = '';
    let askedIds = [];
    for (const line of lines) {
        const said = line.match(/^Noam\b[^(]*\(((?:[A-Z]-\d+)(?:,\s*[A-Z]-\d+)*)\):\s*'(.*?)'(?=\.?\s*$|,\s*'|\.\s)/);
        if (said) { askedIds = said[1].split(/,\s*/); asked = said[2].trim(); break; }
    }
    const cause = lines.find(line => /^Root cause:/i.test(line));
    const wrong = cause ? clip(cause.replace(/^Root cause:\s*/i, ''), 260) : '';
    // Two optional lines an agent adds: a short everyday name for the change, and its own name.
    const line = word => clip((lines.find(text => new RegExp(`^${word}:\\s*\\S`, 'i').test(text)) || '').replace(new RegExp(`^${word}:\\s*`, 'i'), ''), 80);
    // Every plan item the message names ("Plan 13.2" anywhere, or an explicit "Built: 13.5" line).
    const cited = [...new Set([...String(body || '').matchAll(/\bPlan (\d+\.\d+)\b/g)].map(m => m[1]).concat(builtItems(body)).concat(plan ? [plan] : []))];
    return { what, plan, asked, askedIds, wrong, title: line('Title'), agent: line('Agent'), cited, built: builtItems(body) };
}

// The project's own record of what really went live (one JSON object per line: commit, result, end).
function readReleaseLog(file) {
    if (!file) return [];
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const entries = [];
    for (const line of text.split('\n').slice(-400)) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line);
            if (typeof row.commit === 'string' && typeof row.result === 'string') {
                entries.push({ commit: row.commit, result: row.result, at: row.end || row.start || null, failed: String(row.failed_tests || '') });
            }
        } catch { /* a half-written last line is skipped */ }
    }
    return entries;
}

// The whole plan of a project, counted from the table its own tools generate (one row per item: id, lane, task,
// status). Noam, 10.11: "Can we add a breakdown of all items live to the watchpost build tracker?"
// "Review" (built, waiting for his word) counts as built: Noam, 10.11: "the waiting for your ok is uneeded, I am not
// going to test evertything manually. I will ask for fixes as I use the app".
const PLAN_STATUS = { done: 'done', review: 'done', 'in progress': 'building', planned: 'open' };
// A plan item in a few words: its number and the quoted source dropped, shouting turned into a sentence.
function itemName(task) {
    let name = String(task || '').replace(/^(?:\d+(?:\.\d+)*\.?\s+)+/, '').replace(/\s*\(.*$/, '').trim();
    name = shortName(name, 60);
    return name.length > 3 && name === name.toUpperCase() ? name[0] + name.slice(1).toLowerCase() : name;
}
function readPlan(file, names = {}) {
    if (!file) return null;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const from = text.indexOf('<!-- one-source-plan:begin');
    const to = text.indexOf('<!-- one-source-plan:end');
    const block = from >= 0 ? text.slice(from, to > from ? to : undefined) : text;
    const empty = () => ({ done: 0, building: 0, open: 0 });
    const total = empty();
    const lanes = new Map();
    const ids = new Map();
    for (const line of block.split('\n')) {
        if (!/^\|\s*[A-Z]+-\d+\s*\|/.test(line)) continue;
        const cells = line.split('|').map(cell => cell.trim());
        const kind = PLAN_STATUS[(cells[cells.length - 4] || '').toLowerCase()];
        if (!kind) continue;                                   // dropped items are not part of the plan any more
        const laneText = cells[2] || '';
        const number = (laneText.match(/^(\d+)\./) || [])[1];
        const key = number || laneText || 'Other';
        if (!lanes.has(key)) lanes.set(key, { key, text: '', ...empty(), items: { done: [], building: [], open: [] }, numbers: { done: [], building: [], open: [] } });
        const lane = lanes.get(key);
        const said = laneText.replace(/^\d+(?:\.\d+)*\.\s*/, '').replace(/\s*\(.*$/, '').trim();
        if (said.length > lane.text.length) lane.text = said;
        lane[kind] += 1; total[kind] += 1;
        const task = cells.slice(3, cells.length - 4).join(' | ');
        lane.items[kind].push(itemName(task));
        const itemId = (task.match(/^(\d+\.\d+)\b/) || [])[1];
        // Its number, beside the name, so the plan and the cards can be matched by eye (Noam 11.11).
        lane.numbers[kind].push(itemId || '');
        if (itemId) ids.set(itemId, { kind, name: itemName(task) });
    }
    const items = total.done + total.building + total.open;
    if (!items) return null;
    const left = lane => lane.building + lane.open;
    const all = [...lanes.values()].map(({ key, text: said, ...counts }) => ({ key, name: names[key] || shortName(said, 34) || `Lane ${key}`, ...counts }));
    const synced = (block.match(/\(synced (\d{4}-\d{2}-\d{2} \d{2}:\d{2})\)/) || [])[1] || null;
    const plan = { items, total, lanes: all.filter(lane => left(lane) > 0).sort((a, b) => left(b) - left(a)), finished: all.filter(lane => left(lane) === 0).length, synced,
        names: Object.fromEntries(all.map(lane => [lane.key, lane.name])) };
    // Item number -> its state, for the view's own use only (never sent to the page).
    Object.defineProperty(plan, 'ids', { value: ids, enumerable: false, configurable: true });
    return plan;
}

function loadSettings(stateDir) {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, 'view.json'), 'utf8'));
        return parsed && typeof parsed.projects === 'object' && parsed.projects ? parsed : { projects: {} };
    } catch { return { projects: {} }; }
}

// Who made a change, by name (Noam, 10.11: "I also want the agent name that sent the build not a number or
// commit"). A change carries the id of the terminal that submitted it; TermFleet knows that terminal's name while
// it is open. Names are kept in a file so a change still shows its agent after that terminal has closed.
// The lookup never makes the page wait: it runs beside the server and the answer serves the next refresh.
const askTermFleet = () => new Promise((resolve, reject) => {
    execFile('termfleet-team', ['list', '--json'], { encoding: 'utf8', timeout: 15000 }, (err, out) => err ? reject(err) : resolve(out));
});
function agentNamer(stateDir, { list = askTermFleet, now = Date.now } = {}) {
    const file = path.join(stateDir, 'agent-names.json');
    let known = {};
    try { known = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { known = {}; }
    let readAt = 0;
    const name = terminal => {
        if (!terminal) return '';
        if (now() - readAt > 30000) {
            readAt = now();
            name.settled = Promise.resolve().then(list).then(text => {
                let changed = false;
                for (const row of JSON.parse(text)) {
                    if (!row || typeof row.id !== 'string') continue;
                    const label = (row.name || '').trim() || [row.project, row.provider, 'agent'].filter(Boolean).join(' ');
                    if (label && known[row.id] !== label) { known[row.id] = label; changed = true; }
                }
                if (changed) fs.writeFileSync(file, JSON.stringify(known, null, 1), { mode: 0o600 });
            }).catch(() => { /* TermFleet not reachable: the names already kept still serve */ });
        }
        return known[terminal] || '';
    };
    name.settled = Promise.resolve();
    return name;
}

const messages = new Map();
const ancestry = new Map();
const gitReader = {
    message(repo, sha) {
        if (!messages.has(sha)) {
            try { messages.set(sha, execFileSync('git', ['-C', repo, 'log', '-1', '--format=%B', sha], { encoding: 'utf8', timeout: 5000 })); }
            catch { return ''; }
        }
        return messages.get(sha);
    },
    // Is the older change contained in the newer one? Two fixed versions never change their relation.
    contains(repo, older, newer) {
        const key = `${older} ${newer}`;
        if (!ancestry.has(key)) {
            try { execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', older, newer], { stdio: 'ignore', timeout: 5000 }); ancestry.set(key, true); }
            catch (err) { if (err.status !== 1) return false; ancestry.set(key, false); }
        }
        return ancestry.get(key);
    }
};

// Who the manager told about a run (Noam 12.11: failures "reach nobody"): each name or terminal once, with the time.
const PLATFORM = { termfleet: 'TermFleet', 'claude-app': 'Claude app', codex: 'Codex' };
const clock = at => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function toldWhom(attempts, agentName) {
    const seen = new Map();
    for (const attempt of attempts) for (const note of attempt.notifications || []) {
        const to = note.terminal.startsWith('agent:') ? note.terminal.slice(6) : agentName(note.terminal) || note.terminal;
        if (!seen.has(to)) seen.set(to, note.created_at ? `${to} at ${clock(note.created_at)}` : to);
    }
    return seen.size ? [...seen.values()].join(', ') : 'nobody';
}

function failedChecks(job) {
    return (job.phases || []).filter(phase => phase.result !== 'passed').map(phase => ({ check: phase.name, tests: (phase.detail || []).slice(0, 5), log: phase.log }));
}

function stops(state, job) {
    if (state === 'live') return ['done', 'done', 'done', 'done'];
    if (state === 'ready') return ['done', 'done', 'done', 'waiting'];
    if (job.status === 'failed') {
        const at = job.error.startsWith('full') ? 2 : job.error.startsWith('going live') ? 3 : 1;
        return [0, 1, 2, 3].map(i => i < at ? 'done' : i === at ? 'failed' : 'todo');
    }
    if (state === 'broken') return ['done', 'done', 'done', 'failed'];
    const at = { pending: 1, checking: 1, queued: 2, building: 2, deploying: 3 }[job.status] || 1;
    const waiting = job.status === 'pending' || job.status === 'queued' || job.status === 'interrupted';
    return [0, 1, 2, 3].map(i => i < at ? 'done' : i === at ? (waiting ? 'waiting' : 'active') : 'todo');
}

function describe(change, byShaTitle) {
    const { job, state, attempts, release } = change;
    if (state === 'live') return { say: 'Live.', advice: '' };
    if (state === 'ready') return { say: 'Checked and fine. Waiting for its turn to go live.', advice: '' };
    if (state === 'covered' && job.status === 'fixed') return { say: 'Its checks failed once; they pass now in a newer change, which goes live with it.', advice: '' };
    if (state === 'covered') return { say: 'Checked together with the newer change above it.', advice: '' };
    if (state === 'checking') {
        const step = { pending: 'Waiting for the quick check.', checking: 'The quick check is running.', queued: 'Quick check passed. Waiting for the full check.',
            building: 'The full check is running.', deploying: 'All checks passed. Going live now.', interrupted: 'The check was cut off. It starts again by itself.' }[job.status];
        return { say: step || 'Being checked.', advice: '' };
    }
    if (job.status !== 'failed') {
        return { say: `Its checks passed, but the release did not put it live (${release.result.replace(/[_-]/g, ' ')}).`,
            advice: 'Worth running again. If it stops a second time, an agent should look at the release itself.' };
    }
    if (job.error.startsWith('going live')) {
        return { say: 'It passed every check, but the step that puts it live failed. The version before it is still live.', advice: 'An agent should look at the release step. Running it again is safe.' };
    }
    const failed = failedChecks(job);
    const names = failed.map(item => `“${item.check}”`);
    const what = !failed.length ? 'It could not be checked at all.' : `${names.length === 1 ? `The check ${names[0]}` : `${names.length} checks (${names.join(', ')})`} did not pass.`;
    const blame = job.attribution || '';
    if (blame.startsWith('first failing change')) return { say: `${what} This change is the one that broke it.`, advice: 'It needs a fix. Running it again will not help.' };
    if (blame.startsWith('broken earlier by')) {
        const culprit = byShaTitle(blame.split(' ')[3].replace(';', ''));
        return { say: `${what} Not because of this change: it broke earlier${culprit ? `, at “${clip(culprit, 70)}”` : ''}.`, advice: 'Nothing to do here. It passes once the earlier change is fixed.' };
    }
    if (blame.startsWith('several changes broke it')) return { say: `${what} Several earlier changes broke it at once; the agent of each was told about its own tests.`, advice: 'Each agent fixes its own tests. Running it again will not help.' };
    if (blame.startsWith('one of')) return { say: `${what} One of the last few changes broke it; the manager is working out which.`, advice: 'Wait for the answer before anyone starts fixing.' };
    const again = attempts.length > 1 ? 'It was run more than once with the same result.' : 'It was only run once.';
    return { say: `${what} Nothing shows yet whether this change is the cause.`, advice: `Worth running again. ${again}` };
}

function buildProject(project, jobs, setting, entry, reader, tools) {
    const repo = entry?.repo;
    const log = readReleaseLog(setting.releaseLog);
    const liveEntry = [...log].reverse().find(row => row.result === 'live') || null;
    const liveSha = liveEntry ? liveEntry.commit : project.mode === 'release' ? project.live?.deployedSha || project.live?.sha || null : null;
    const liveAt = liveEntry ? liveEntry.at : project.live?.at || null;

    const order = [];
    const bySha = new Map();
    for (const job of jobs) {
        if (!bySha.has(job.sha)) { bySha.set(job.sha, []); order.push(job.sha); }
        bySha.get(job.sha).push(job);
    }
    const changes = order.map(sha => {
        const attempts = bySha.get(sha);
        const job = attempts[0];
        const parsed = parseMessage(repo ? reader.message(repo, sha) : '');
        const what = parsed.what || job.subject || 'A saved change';
        const isLive = Boolean(liveSha && repo && reader.contains(repo, sha, liveSha));
        const release = [...log].reverse().find(row => sha.startsWith(row.commit)) || null;
        let state;
        // A failed change that a newer live version already contains was fixed after it: no longer stuck.
        if (job.status === 'failed') state = isLive ? 'covered' : 'broken';
        else if (job.status === 'fixed') state = isLive ? 'live' : 'covered';
        else if (isLive) state = 'live';
        else if (ACTIVE.includes(job.status) || job.status === 'interrupted') state = 'checking';
        else if (release && release.result !== 'live') state = 'broken';
        else if (job.status === 'superseded') state = 'covered';
        else state = 'ready';
        return { sha, job, attempts, ...parsed, what, state, release, savedAt: attempts.at(-1).created_at };
    });
    const titleOf = sha => changes.find(change => change.sha === sha)?.what || '';

    // One piece of work = the changes that answer the same request of his; a change that names none stands alone.
    const works = [];
    const byKey = new Map();
    for (const change of changes) {
        const key = change.askedIds.length ? change.askedIds.join(',') : change.sha;
        if (!byKey.has(key)) { byKey.set(key, { key, changes: [] }); works.push(byKey.get(key)); }
        byKey.get(key).changes.push(change);
    }
    const reference = jobs.find(job => job.status === 'passed' && (job.phases || []).some(phase => phase.phase === 'full'));
    const typical = reference ? reference.phases.reduce((total, phase) => total + phase.seconds, 0) : 0;

    const shaped = works.map(work => {
        const lead = [...work.changes].sort((a, b) => RANK[a.state] - RANK[b.state])[0];
        const told = describe(lead, titleOf);
        const terminal = lead.attempts.map(attempt => attempt.terminal).find(Boolean) || '';
        const given = field => lead.attempts.map(attempt => attempt[field]).find(Boolean) || lead[field] || '';
        const by = given('agent') || (terminal ? tools.agentName(terminal) || 'an agent whose terminal has closed' : '');
        const failed = lead.job.status === 'failed' ? failedChecks(lead.job) : [];
        const tests = failed.reduce((total, f) => total + f.tests.length, 0);
        const tried = `tried ${lead.attempts.length === 1 ? 'once' : `${lead.attempts.length} times`}`;
        let why = '';
        if (lead.state === 'broken') {
            if (lead.job.status !== 'failed' || lead.job.error.startsWith('going live')) why = 'Did not go live';
            else if (tests) why = `${plural(tests, 'test', 'tests')} failed · ${tried}`;
            else if (failed.length) why = `“${failed[0].check}” failed · ${tried}`;
            else why = `Could not be checked · ${tried}`;
        }
        // The manager repeats only the newest attempt of the newest saved change; older ones are covered by it.
        const retryJob = lead.state === 'broken' && lead.job.status === 'failed' && project.latest === lead.sha ? lead.job.id : null;
        const item = {
            key: work.key, state: lead.state, by, name: given('title') || shortName(lead.what), why, retryJob, title: lead.what, asked: lead.asked, plan: lead.plan || lead.cited[0] || '', wrong: lead.wrong,
            // Every plan item the change names, so the card shows the same numbers as the plan (Noam 11.11).
            items: [...lead.cited].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
            say: told.say, advice: told.advice, savedAt: work.changes.at(-1).savedAt, stops: stops(lead.state, lead.job),
            liveAt: lead.state === 'live' ? (lead.release?.result === 'live' ? lead.release.at : liveAt) : null,
            failed: failed.map(item => ({ check: item.check, tests: item.tests })),
            runs: lead.attempts.length,
            more: work.changes.filter(change => change !== lead).map(change => ({ title: change.what, state: change.state })),
            id: lead.sha.slice(0, 8)
        };
        if (lead.state === 'checking' && typical > 20) {
            const spent = (tools.now() - new Date(lead.job.created_at).getTime()) / 1000;
            item.progress = { share: Math.min(0.96, Math.max(0.03, spent / typical)), minutesLeft: Math.max(0, Math.round((typical - spent) / 60)) };
        }
        // Checks run on the live version (Desk plan 16.6): red here never undoes the release.
        const afterRed = (lead.job.phases || []).filter(phase => phase.phase === 'after' && !['passed', 'busy', 'lock_busy'].includes(phase.result));
        if (afterRed.length) {
            item.after = { state: 'red', failed: afterRed.map(phase => ({ check: phase.name, tests: (phase.detail || []).slice(0, 5) })) };
            item.told = toldWhom(lead.attempts, tools.agentName);
        }
        if (lead.state === 'broken') {
            item.told = toldWhom(lead.attempts, tools.agentName);
            item.copy = [
                `Release problem in ${setting.title || pretty(project.id)} (Watchpost build manager).`,
                `Work: ${lead.what}`,
                by ? `Made by: ${by}${terminal ? ` (${terminal})` : ''}` : '',
                lead.asked ? `Noam asked: "${lead.asked}"` : '',
                `Change: ${lead.sha}${lead.plan ? ` · plan item ${lead.plan}` : ''} · check run ${lead.job.id}`,
                `What happened: ${told.say}`,
                ...failed.map(f => `Failing check: ${f.check}${f.tests.length ? ` — ${f.tests.join('; ')}` : ''}${f.log ? `\n  full output: ${f.log}` : ''}`),
                lead.job.error ? `Manager's note: ${clip(lead.job.error, 300)}` : '',
                `Suggested: ${told.advice}`,
                `Told: ${item.told}`,
                `To run its checks again: ${tools.retryCommand} ${lead.job.id}`
            ].filter(Boolean).join('\n');
        }
        return item;
    });

    // The plan and the releases are one story: a change names its plan item, so its card names the lane, and the
    // lane lists what went live, is being tested or is stuck today (Noam 10.11: "They show completly diffrent hings").
    const plan = readPlan(setting.plan, setting.laneNames);
    const laneNames = {};
    if (plan) {
        const sameDay = value => value && new Date(value).toDateString() === new Date(tools.now()).toDateString();
        const today = new Map();
        for (const work of shaped) {
            const key = (work.plan || '').split('.')[0];
            if (!plan.names[key]) continue;
            work.lane = plan.names[key];
            const state = work.state === 'broken' ? 'stuck' : work.state === 'live' ? 'live' : work.state === 'covered' ? '' : 'testing';
            if (!state || (state === 'live' && !sameDay(work.liveAt))) continue;
            if (!today.has(key)) today.set(key, []);
            today.get(key).push({ name: work.name, state, at: work.liveAt, minutesLeft: work.progress ? work.progress.minutesLeft : null });
        }
        for (const lane of plan.lanes) lane.today = today.get(lane.key) || [];
        Object.assign(laneNames, plan.names);
        // Items a change says it finished ("Built: X.Y"), every such change live, while the plan still says not built:
        // shown as one line, never moved silently (Desk P-0145). A bare "Plan X.Y" mention is often other work that
        // touched the item (8.131, 9.63 on 10.11), so it never counts.
        const citing = new Map();
        for (const change of changes) for (const item of change.built || []) {
            if (!citing.has(item)) citing.set(item, []);
            citing.get(item).push(change.state);
        }
        plan.lagging = [...citing].filter(([item, states]) => plan.ids.get(item) && plan.ids.get(item).kind !== 'done' && states.every(state => state === 'live'))
            .map(([item]) => ({ item, name: plan.ids.get(item).name, kind: plan.ids.get(item).kind }))
            .sort((a, b) => a.item.localeCompare(b.item, undefined, { numeric: true }));
        delete plan.names;
        delete plan.ids;
    }

    const attention = shaped.filter(work => work.state === 'broken');
    const moving = shaped.filter(work => work.state === 'checking');
    const ready = shaped.filter(work => work.state === 'ready');
    const rest = shaped.filter(work => work.state !== 'broken' && work.state !== 'checking');
    let headline;
    if (!jobs.length) headline = { tone: 'idle', text: 'Nothing has been saved here yet.' };
    else if (attention.length) headline = { tone: 'bad', text: `${plural(attention.length, 'thing needs', 'things need')} attention.` };
    else if (moving.length) headline = { tone: 'moving', text: `Nothing is broken. ${plural(moving.length, 'change is', 'changes are')} being checked right now.` };
    else if (ready.length) headline = { tone: 'ok', text: `Nothing is broken. ${plural(ready.length, 'change is', 'changes are')} checked and waiting to go live.` };
    else headline = { tone: 'ok', text: 'Nothing is broken. Everything that was saved is live.' };

    const liveChange = liveSha ? changes.find(change => change.sha.startsWith(liveSha) || liveSha.startsWith(change.sha)) : null;
    const liveTitle = liveChange ? liveChange.what : liveSha && repo ? parseMessage(reader.message(repo, liveSha)).what : '';
    return {
        id: project.id, title: setting.title || pretty(project.id),
        building: (tools.working || []).map(row => ({ key: `working ${row.agent}`, name: row.title, by: row.agent, startedAt: row.started_at,
            ...(PLATFORM[row.where?.kind] ? { on: PLATFORM[row.where.kind] } : {}),
            items: /^\d+\.\d+$/.test(row.plan || '') ? [row.plan] : [],
            lane: plan ? laneNames[(row.plan || '').split('.')[0]] || '' : '' })),
        role: project.mode === 'release' ? 'Every change here goes live through this page.' : 'Watchpost checks every saved change here. The project still puts changes live by itself.',
        headline, liveNow: liveTitle ? { title: liveTitle, name: shortName(liveTitle), at: liveAt } : null,
        plan,
        attention, moving, rest
    };
}

function buildView({ status, projects = new Map(), settings = { projects: {} }, reader = gitReader, now = Date.now, retryCommand = 'watchpost-build retry', agentName = () => '' }) {
    const jobs = (status.jobs || []).filter(job => job.kind !== 'bisect');
    const shown = [];
    let practice = 0;
    for (const project of status.projects || []) {
        const setting = settings.projects[project.id] || {};
        // A practice copy is a rehearsal of the manager itself, not a project of his: it stays off the page.
        if (setting.practice ?? /-sandbox$/.test(project.id)) { practice += 1; continue; }
        shown.push(buildProject(project, jobs.filter(job => job.project === project.id), setting, projects.get(project.id), reader, { now, retryCommand, agentName, working: (status.working || []).filter(row => row.project === project.id) }));
    }
    return { projects: shown, practiceHidden: practice };
}

module.exports = { buildView, parseMessage, shortName, readReleaseLog, readPlan, loadSettings, agentNamer };
