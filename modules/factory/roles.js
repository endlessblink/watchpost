'use strict';
// AI Work Factory, stage 9: roles. Decisions here are plain rules (same answer every time); AI is only called to do
// creative or judgment work (design, QA walk-through, review), and its verdict is read as a strict yes/no file.
//   Router: a task's kind comes from the files it touches: risky > screen > code. The planner may suggest a kind;
//           the rule never gets looser, and runs again on the files actually changed.
//   Design gate: a screen task waits until Noam picks a mockup.
//   Reviewers: QA (screen) and reviewer (risky) run only after the automatic checks pass, side by side, each
//           writing { "pass": true|false, "findings": [...], "costUsd": n }. Missing or unreadable = fail.
//   Cost: every agent's own report (claude -p --output-format json "total_cost_usd", or "costUsd") is stored per role.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { covers } = require('./contract');
const { toArgv } = require('./settings');
const { now } = require('./store');

const RANK = { code: 0, screen: 1, risky: 2 };
const stricter = (a, b) => (RANK[a || 'code'] >= RANK[b || 'code'] ? a || 'code' : b);

// Default screen paths when a project names none: what people see.
const DEFAULT_SCREEN = ['**/*.html', '**/*.css', '**/*.jsx', '**/*.tsx', '**/*.vue', '**/*.svelte', 'public/', 'pages/', 'components/', 'styles/'];
function matches(rule, file) {
    if (rule.startsWith('**/*')) return file.endsWith(rule.slice(4));
    return covers(rule, file);
}
function kindOf(files, settings) {
    const risky = [...(settings.riskyPaths || []), ...(settings.ask_owner_when || []).flatMap(r => r.paths)];
    const screen = settings.screenPaths || DEFAULT_SCREEN;
    if (files.some(f => risky.some(r => matches(r, f)))) return 'risky';
    if (files.some(f => screen.some(r => matches(r, f)))) return 'screen';
    return 'code';
}
// What each kind must go through besides the builder and the automatic checks.
function routeFor(kind, settings) {
    return {
        design: kind === 'screen' && !!settings.designer,
        qa: (kind === 'screen' || (kind === 'risky' && !!settings.qaOnRisky)) && !!settings.qa,
        review: kind === 'risky' && !!settings.review,
        owner: kind === 'risky',
    };
}

// Costs, per role, as the agents themselves report them.
function ensureCostTable(store) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS costs (id INTEGER PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL,
        run INTEGER, role TEXT NOT NULL, agent TEXT NOT NULL, usd REAL NOT NULL, at TEXT NOT NULL)`);
    // Tokens are the real measure on a subscription (Noam 11.11.2026: "Why do you keep giving money value instead of
    // tokens?"); the dollar figure is only the CLI's own estimate and is kept beside it, never instead of it.
    if (!store.db.prepare("SELECT 1 FROM pragma_table_info('costs') WHERE name='tokens'").get()) store.db.exec('ALTER TABLE costs ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0');
}
function recordCost(store, { project, task, run = null, role, agent, usd = 0, tokens = 0 }) {
    if (!(usd > 0) && !(tokens > 0)) return;
    ensureCostTable(store);
    store.db.prepare('INSERT INTO costs(project,task,run,role,agent,usd,tokens,at) VALUES(?,?,?,?,?,?,?,?)').run(project, task, run, role, agent, usd || 0, tokens || 0, now());
}
// Tokens an agent reported. Claude (-p --output-format json) prints "usage" with input, cache and output tokens (the
// last report counts); Codex prints "tokens used" and a number.
function tokensFromOutput(text) {
    const t = String(text || '');
    const pick = name => { let n = 0; for (const m of t.matchAll(new RegExp(`"${name}"\\s*:\\s*(\\d+)`, 'g'))) n = Number(m[1]); return n; };
    const claude = pick('input_tokens') + pick('cache_creation_input_tokens') + pick('cache_read_input_tokens') + pick('output_tokens');
    if (claude) return claude;
    let codex = 0;
    for (const m of t.matchAll(/tokens used[:\s]*([\d,]+)/gi)) codex = Number(m[1].replace(/,/g, ''));
    return codex;
}
// The last cost an agent printed: claude -p --output-format json prints {"total_cost_usd": n}; others may print costUsd.
function costFromOutput(text) {
    let usd = 0;
    for (const m of String(text || '').matchAll(/"(?:total_cost_usd|cost_usd|costUsd)"\s*:\s*([0-9.]+)/g)) usd = Number(m[1]);
    return usd;
}

// Design gate. Returns 'approved' | 'waiting' | 'not-needed'.
function designState(store, project, task, contract) {
    if (!contract.route?.design) return 'not-needed';
    const q = store.db.prepare("SELECT * FROM questions WHERE project=? AND task=? AND kind='design' ORDER BY id DESC LIMIT 1").get(project, task);
    if (q && q.status === 'answered' && /^(yes|pick:\d+)$/.test(q.answer)) return 'approved';
    return 'waiting';
}
// Ask the designer for mockups (once), then ask Noam to pick. The designer is an AI; the gate is his answer.
function runDesigner(store, { project, repo, settings, task, contract, brief }) {
    const dir = path.join(store.projectDir(project), 'design', task);
    if (fs.existsSync(dir) && fs.readdirSync(dir).length) return;
    fs.mkdirSync(dir, { recursive: true });
    const d = settings.designer;
    const si = require('./signin').signedIn(d.argv, require('./agent-env').agentEnv({}, { allow: settings.agentEnv || [] }));
    if (!si.ok) {
        store.ask(project, task, 'signin', `${task}: the designer (${d.name}) was not started: ${si.detail}. Sign the CLI in, then retry.`, { safety: true });
        return;
    }
    const prompt = `${brief}\n\nYou are the designer. Do not change the project. Write two different mockups of the screen this task changes, as self-contained HTML files, into the folder named by FACTORY_DESIGN_DIR.`;
    const argv = toArgv(d.argv).map(a => a.replace('{brief}', prompt).replace('{task}', task));
    const r = spawnSync(argv[0], argv.slice(1), { cwd: repo, encoding: 'utf8', timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
        env: require('./agent-env').agentEnv({ FACTORY_TASK: task, FACTORY_DESIGN_DIR: dir, FACTORY_BRIEF_TEXT: prompt }, { allow: settings.agentEnv || [] }) });
    recordCost(store, { project, task, role: 'designer', agent: d.name, usd: costFromOutput(r.stdout), tokens: tokensFromOutput(r.stdout) });
    const files = fs.readdirSync(dir).filter(f => /\.(html|png|jpg|svg)$/.test(f)).map(f => path.join(dir, f));
    if (r.status !== 0 || !files.length) {
        store.event(project, task, 'design-failed', `designer ${d.name} exit ${r.status}: ${(r.stderr || '').slice(-200)}`);
        store.ask(project, task, 'design', `${task} changes a screen, but the designer made no mockup. Build it without one?`);
        return;
    }
    store.event(project, task, 'design', `${files.length} mockup(s) by ${d.name}`);
    store.ask(project, task, 'design', `${task} "${contract.title}" changes a screen. Pick a mockup before it is built: ${files.map((f, i) => `${i + 1}) ${f}`).join('  ')}`);
}

// QA and reviewer, side by side, after the automatic checks passed. Returns { reasons, verdicts }.
function runReviewers(store, { project, run, contract, copy, settings, repo = null }) {
    const roles = [];
    // Stage 11: a QA in "playwright" mode writes a browser test that the factory runs (tester.js), instead of a verdict.
    const browserQa = contract.route?.qa && settings.qa?.mode === 'playwright';
    if (contract.route?.qa && !browserQa) roles.push(['qa', settings.qa]);
    if (contract.route?.review) roles.push(['review', settings.review]);
    const reasons = [];
    const early = [];
    if (browserQa) {
        if (settings.qa.name === run.builder) return { reasons: [`qa: refused, ${settings.qa.name} built this change and may not judge it`], verdicts: [] };
        const t = require('./tester').uiTest(store, { project, run, contract, copy, settings, repo });
        if (t.refused) {
            store.ask(project, run.task, 'signin', `${run.task}: qa (${settings.qa.name}) was not started: ${t.refused}. Sign the CLI in, then check again.`, { safety: true });
            return { reasons: [], verdicts: [], refused: t.refused };
        }
        reasons.push(...t.reasons);
        early.push(t.verdict);
        if (t.reasons.length || !roles.length) return { reasons, verdicts: early };
    }
    if (!roles.length) return { reasons: [], verdicts: [] };
    for (const [role, agent] of roles) if (agent.name === run.builder) reasons.push(`${role}: refused, ${agent.name} built this change and may not judge it`);
    if (reasons.length) return { reasons, verdicts: early };
    const signin = require('./signin');
    for (const [role, agent] of roles) {
        const si = signin.signedIn(agent.argv, require('./agent-env').agentEnv({}, { allow: settings.agentEnv || [] }));
        if (!si.ok) {
            store.ask(project, run.task, 'signin', `${run.task}: ${role} (${agent.name}) was not started: ${si.detail}. Sign the CLI in, then check again.`, { safety: true });
            return { reasons: [], verdicts: [], refused: `${role} not started: ${si.detail}` };
        }
        store.event(project, run.task, 'signin', `${role} ${agent.name}: ${si.source}`);
    }
    const scenarios = (contract.scenarios || []).map(s => (typeof s === 'string' ? s : s.text));
    const workdir = path.join(store.projectDir(project), 'review', String(run.id));
    fs.mkdirSync(workdir, { recursive: true });
    fs.writeFileSync(path.join(workdir, 'scenarios.json'), JSON.stringify(scenarios, null, 2));
    const jobs = roles.map(([role, agent]) => {
        const verdict = path.join(workdir, `${role}.json`);
        fs.rmSync(verdict, { force: true });
        const prompt = role === 'qa'
            ? `You are QA for task ${run.task} ("${contract.title}"). Start the app from the folder FACTORY_COPY and use it like a person would (a headless browser for screens). Check each scenario in FACTORY_SCENARIOS. Write FACTORY_VERDICT as JSON {"pass": true|false, "findings": ["scenario N: what broke and how to see it"]}. Fail only for a scenario that does not work, and start each finding with "scenario N:"; findings that do not name a scenario are ignored. Never fail for style, naming or readability.`
            : `You are the reviewer for task ${run.task} ("${contract.title}"), a risky change. Read the change in FACTORY_COPY (compare with base ${contract.base.slice(0, 10)}). Write FACTORY_VERDICT as JSON {"pass": true|false, "findings": [...]}. Fail only for: a bug that breaks behaviour, a security hole, money or data at risk, an action that cannot be undone. Start every finding with its tag: "bug:", "security:", "money:", "data:" or "irreversible:"; findings without a tag are ignored. Never fail for style, naming or readability.`;
        const argv = toArgv(agent.argv).map(a => a.replace('{brief}', prompt).replace('{task}', run.task));
        return { role, agent, verdict, argv, log: path.join(workdir, `${role}.log`), env: { FACTORY_COPY: copy, FACTORY_VERDICT: verdict,
            FACTORY_SCENARIOS: path.join(workdir, 'scenarios.json'), FACTORY_TASK: run.task, FACTORY_ROLE: role, FACTORY_BRIEF_TEXT: prompt } };
    });
    // Side by side: one shell starts every reviewer in the background and waits for all of them.
    const q = s => `'${String(s).replace(/'/g, "'\\''")}'`;
    const script = jobs.map(j => `( env ${Object.entries(j.env).map(([k, v]) => `${k}=${q(v)}`).join(' ')} ${j.argv.map(q).join(' ')} > ${q(j.log)} 2>&1 ) &`).join('\n') + '\nwait\n';
    spawnSync('/bin/bash', ['-c', script], { cwd: copy, timeout: 30 * 60 * 1000, env: require('./agent-env').agentEnv({}, { allow: settings.agentEnv || [] }) });
    const verdicts = [];
    for (const j of jobs) {
        let v = null;
        try { v = JSON.parse(fs.readFileSync(j.verdict, 'utf8')); } catch { /* fail closed below */ }
        const out = fs.existsSync(j.log) ? fs.readFileSync(j.log, 'utf8') : '';
        recordCost(store, { project, task: run.task, run: run.id, role: j.role, agent: j.agent.name, usd: Number(v?.costUsd) || costFromOutput(out), tokens: tokensFromOutput(out) });
        const findings = Array.isArray(v?.findings) ? v.findings.map(String) : [];
        // Rule, not trust: a "no" counts only for findings that name a broken scenario (QA) or a real-risk tag
        // (reviewer). Anything else (style, naming, readability) is kept as a note and does not block.
        const counts = f => (j.role === 'qa' ? /^scenario (\d+)\b/i.test(f) && Number(f.match(/^scenario (\d+)/i)[1]) >= 1 && Number(f.match(/^scenario (\d+)/i)[1]) <= Math.max(scenarios.length, 1)
            : /^(bug|security|money|data|irreversible)\b/i.test(f));
        const blocking = findings.filter(counts);
        const ignored = findings.filter(f => !counts(f));
        if (ignored.length) store.event(project, run.task, 'finding-ignored', `${j.role} ${j.agent.name}: ${ignored.join('; ').slice(0, 500)}`);
        const pass = !!v && (v.pass === true || blocking.length === 0);
        verdicts.push({ role: j.role, agent: j.agent.name, pass, findings });
        if (!v) reasons.push(`${j.role} (${j.agent.name}) gave no verdict: ${out.trim().split('\n').slice(-2).join(' / ').slice(0, 200)}`);
        else if (!pass) reasons.push(`${j.role} (${j.agent.name}) found: ${blocking.join('; ').slice(0, 600)}`);
    }
    return { reasons, verdicts: [...early, ...verdicts] };
}

module.exports = { RANK, stricter, kindOf, routeFor, designState, runDesigner, runReviewers, recordCost, costFromOutput, tokensFromOutput, ensureCostTable };
