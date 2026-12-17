'use strict';
// AI Work Factory, stage 10: planner and investigator. An agent turns Noam's words (an idea, a bug, or "find out why
// X keeps failing") plus where to look into findings and tasks. Rules, not AI, decide whether the plan is accepted:
//   1. Shape: fixed format, size limits, every task has a runnable check kept by the factory (a hidden test file).
//   2. No invented scope: every task quotes the part of Noam's words it serves, or names a finding with evidence.
//   3. Fail first: every new check is run on today's code and must fail there (research: a "fail-to-pass" check is
//      the accepted proof a fix is real; unaided agents write one only 20-30% of the time, so it is run, not
//      trusted). A check marked "guard" protects something that works today and must pass instead.
//   4. Second opinion: a different agent reads the request and the plan and ends with PASS or FAIL: <reason>.
// A refused plan goes back to the planner with the reasons; after the last attempt it waits for Noam.
// The accepted plan becomes tasks with contracts (stage 2), so builders never see or edit the checks.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { toArgv, commandOk } = require('./settings');
const { agentEnv } = require('./agent-env');

const LIMITS = { tasks: 12, touches: 8, quoteWords: 3, checkSeconds: 300 };
const TRIVIAL = /^\s*(true|:|exit\s+0|echo\b[^|;&]*|printf\b[^|;&]*)\s*$/;
const norm = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const runText = run => (Array.isArray(run) ? run.join(' ') : String(run || ''));
// Does the check's command run this test file? By path, or (Python) by its dotted module name: tests/a/b_test.py ->
// tests.a.b_test (11.11.2026 Desk trial: an honest plan was refused because unittest names modules, not files).
const runs = (run, file) => {
    const line = runText(run);
    if (line.includes(file)) return true;
    const mod = /\.py$/.test(file) ? file.replace(/\.py$/, '').split('/').join('.') : null;
    return !!mod && new RegExp(`(^|[\\s'"])${mod.replace(/\./g, '\\.')}($|[\\s'"])`).test(line);
};

// A bug plan says what Noam sees, in plain Hebrew, tied to a quote of his words (9.12.2026: "double message" meant his
// text stuck in the box after sending; the factory fixed "a message sent twice"). Words that can be read more than one
// way are not planned: the plan is "unclear" with one closed question listing 2-4 readings, and Noam picks.
const HEBREW = /\p{Script=Hebrew}/u;
function vetBug(plan, words) {
    if (plan.unclear) {
        const r = Array.isArray(plan.readings) ? plan.readings.map(x => String(x || '').trim()).filter(Boolean) : [];
        const p = [];
        if (!String(plan.question || '').trim()) p.push('an unclear bug needs "question": one closed question to Noam');
        if (r.length < 2 || r.length > 4 || new Set(r).size !== r.length) p.push('an unclear bug needs "readings": 2-4 different ways his words can be read');
        return p;
    }
    const s = plan.symptom;
    if (!s || typeof s !== 'object' || !String(s.seen || '').trim() || !String(s.quote || '').trim()) {
        return ['a bug plan needs "symptom": {"seen": what Noam sees on the screen and when, in plain Hebrew, "quote": his exact words it restates}'];
    }
    const p = [];
    if (!HEBREW.test(s.seen)) p.push('"symptom.seen" must say in plain Hebrew what Noam sees');
    if (!norm(s.quote) || !norm(words).includes(norm(s.quote))) p.push('"symptom.quote" must be his exact words, as he wrote them');
    return p;
}

// Rules 1 and 2. Returns a list of plain reasons (empty = the shape is acceptable).
function vetShape(plan, { words, symptom = null, bug = !!symptom }) {
    const p = [];
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return ['the plan must be one JSON object'];
    if (plan.unclear && !(Array.isArray(plan.tasks) && plan.tasks.length)) return bug ? vetBug(plan, words) : [];
    if (bug) p.push(...vetBug(plan, words));
    const findings = Array.isArray(plan.findings) ? plan.findings : [];
    const ids = new Set();
    for (const f of findings) {
        if (!f || !/^F\d+$/.test(f.id || '') || !f.cause) { p.push('each finding needs an id like F1 and a cause'); continue; }
        if (!Array.isArray(f.evidence) || !f.evidence.length) p.push(`finding ${f.id}: name the evidence (a log line, commit, file or Noam's report)`);
        ids.add(f.id);
    }
    const tasks = plan.tasks;
    if (!Array.isArray(tasks) || !tasks.length) return [...p, 'the plan has no tasks (say "unclear" with the reason instead)'];
    if (tasks.length > LIMITS.tasks) p.push(`${tasks.length} tasks is too many for one plan (at most ${LIMITS.tasks}); split the idea`);
    const said = norm(words);
    const keys = new Set();
    for (const t of tasks) {
        const where = `task "${t?.key || t?.title || '?'}"`;
        if (!t || !t.key || keys.has(t.key)) { p.push(`${where}: needs a unique key`); continue; }
        keys.add(t.key);
        if (!t.title || t.title.length > 80) p.push(`${where}: title of 1-80 characters`);
        if (!Array.isArray(t.touches) || !t.touches.length || t.touches.length > LIMITS.touches) p.push(`${where}: say which files it touches (1-${LIMITS.touches})`);
        for (const k of t.after || []) if (!keys.has(k)) p.push(`${where}: depends on "${k}", which must come earlier`);
        // Rule 2: the task serves Noam's words or a finding.
        const serves = String(t.serves || '').trim();
        if (/^F\d+$/.test(serves)) { if (!ids.has(serves)) p.push(`${where}: serves finding ${serves}, which the plan does not have`); }
        else if (norm(serves).split(' ').filter(Boolean).length < LIMITS.quoteWords || !said.includes(norm(serves))) {
            p.push(`${where}: does not quote the part of Noam's words it serves (or a finding id), so it may be invented scope`);
        }
        // Rule 1: a runnable check that uses a test file the factory keeps.
        const hidden = Array.isArray(t.hidden) ? t.hidden : [];
        if (!Array.isArray(t.done) || !t.done.length) { p.push(`${where}: needs a "done" check`); continue; }
        for (const d of t.done) {
            if (!d || !d.name || !commandOk(d.run)) { p.push(`${where}: each check needs a name and a command`); continue; }
            if (TRIVIAL.test(runText(d.run))) p.push(`${where}: check "${d.name}" proves nothing (it always passes)`);
            else if (!hidden.some(h => h && runs(d.run, h.path))) p.push(`${where}: check "${d.name}" must run one of the task's own test files, so it can be kept away from the builder`);
        }
        if (symptom) for (const d of t.done) if (d && d.symptom === true && t.guard) p.push(`${where}: the check that reproduces the confirmed symptom must fail on today's code, so it cannot be a "guard"`);
        for (const h of hidden) if (!h || typeof h.path !== 'string' || typeof h.content !== 'string' || !h.content.trim()) p.push(`${where}: each test file needs a path and content`);
        // Something Noam sees on a screen is proven in a browser, not only by server tests: a screen task lists the
        // scenarios the tester walks in a headless browser (7.12.2026 Desk pilot: the judge refused a server-only plan
        // for a chat-window bug twice, and the planner then made a task that only added a test and named no files).
        if (t.kind === 'screen' && !(Array.isArray(t.scenarios) && t.scenarios.some(s => String(typeof s === 'string' ? s : s?.text || '').trim()))) {
            p.push(`${where}: a screen task lists the "scenarios" a person would do on the page (the factory's tester walks them in a browser)`);
        }
    }
    // A bug: one check, marked "symptom": true, reproduces exactly the symptom the reporter confirmed (7.12.2026 Desk:
    // "double message" was his text staying in the box, the factory fixed a message sent twice).
    if (symptom && !tasks.some(t => t && Array.isArray(t.done) && t.done.some(d => d && d.symptom === true))) {
        p.push(`no check is marked "symptom": true; one check must reproduce exactly the symptom the reporter confirmed: "${symptom}"`);
    }
    return p;
}

// Fixes the factory makes itself instead of refusing a plan: a title over the limit is shortened at a word boundary
// (8.12.2026 Desk pilot run 2: a plan the judge never saw was refused, and a $0.93 planner run lost, because its
// title had 84 characters). Returns notes on what was changed, for the plan's assumptions.
function tidy(plan) {
    const notes = [];
    for (const t of Array.isArray(plan?.tasks) ? plan.tasks : []) {
        if (!t || typeof t.title !== 'string' || t.title.length <= 80) continue;
        const cut = t.title.slice(0, 80);
        const short = (cut.lastIndexOf(' ') > 40 ? cut.slice(0, cut.lastIndexOf(' ')) : cut).replace(/[\s,;:.-]+$/, '');
        notes.push(`the factory shortened the title of task "${t.key}" to 80 characters: "${short}"`);
        t.title = short;
    }
    return notes;
}

// A copy of the project at `base` with the task's test files in it.
function copyAt(repo, base, dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const a = spawnSync('git', ['archive', '--format=tar', base], { cwd: repo, maxBuffer: 1024 * 1024 * 1024 });
    if (a.status !== 0) throw new Error(`cannot copy ${base}: ${a.stderr}`);
    spawnSync('tar', ['-x', '-C', dir], { input: a.stdout });
    return dir;
}

// Rule 3. Runs each task's checks on today's code. Returns reasons (empty = every check behaves as it must).
const REFUSED = /^\s*REFUSED\b/m;
function failFirst(repo, base, tasks, { dir, setup = '', env = {}, refusedTries = 20, refusedWaitSeconds = 30 }) {
    const p = [];
    const results = [];
    for (const t of tasks) {
        const copy = copyAt(repo, base, path.join(dir, t.key));
        for (const h of t.hidden || []) {
            if (path.isAbsolute(h.path) || h.path.split('/').includes('..')) { p.push(`task "${t.key}": test file path must stay inside the project`); continue; }
            fs.mkdirSync(path.dirname(path.join(copy, h.path)), { recursive: true });
            fs.writeFileSync(path.join(copy, h.path), h.content);
        }
        for (const d of t.done || []) {
            const line = Array.isArray(d.run) ? d.run.map(a => `'${String(a).replace(/'/g, "'\\''")}'`).join(' ') : d.run;
            // A project's own runner may refuse to run now (8.12.2026 Desk pilot run 2: "REFUSED: the release of ...
            // runs", exit 3, was counted as the check failing on today's code). A refusal proves nothing: wait and
            // run again; still refused after the wait, the check cannot run.
            let r, refused;
            for (let i = 0; ; i++) {
                r = spawnSync('/bin/bash', ['-c', setup ? `( ${setup} ) && ( ${line} )` : line], { cwd: copy, encoding: 'utf8', timeout: LIMITS.checkSeconds * 1000,
                    maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } });
                refused = r.status !== 0 && REFUSED.test(`${r.stdout || ''}${r.stderr || ''}`);
                if (!refused || i >= refusedTries) break;
                spawnSync('sleep', [String(refusedWaitSeconds)]);
            }
            // Stack-trace lines dropped, so what the check itself said survives (8.12.2026: only "at fullyReadBody ..." was kept).
            const out = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').filter(l => !/^\s+at\s/.test(l)).slice(-12).join(' / ').slice(0, 800);
            const exit = r.error?.code === 'ETIMEDOUT' ? 'timeout' : r.status;
            results.push({ task: t.key, check: d.name, guard: !!t.guard, exit, out, ...(refused ? { refused: true } : {}) });
            if (refused) p.push(`task "${t.key}": check "${d.name}" was refused by the project's runner, so it proved nothing (${out})`);
            else if (exit === 'timeout') p.push(`task "${t.key}": check "${d.name}" did not finish in ${LIMITS.checkSeconds} s on today's code`);
            else if (exit === 126 || exit === 127) p.push(`task "${t.key}": check "${d.name}" cannot run (${out})`);
            else if (t.guard && exit !== 0) p.push(`task "${t.key}": guard check "${d.name}" fails on today's code, so it is not a guard (${out})`);
            else if (!t.guard && exit === 0) p.push(`task "${t.key}": check "${d.name}" already passes on today's code, so it cannot prove the fix`);
        }
        fs.rmSync(copy, { recursive: true, force: true });
    }
    return { reasons: p, results };
}

// One agent run that writes a file. Returns { ok, exit, out, refused }.
function runAgent(agent, { prompt, cwd, env, settings, timeoutMinutes = 30 }) {
    const signin = require('./signin');
    const si = signin.signedIn(agent.argv, agentEnv({}, { allow: settings.agentEnv || [] }));
    if (!si.ok) return { ok: false, refused: si.detail };
    const argv = toArgv(agent.argv).map(a => a.replace('{brief}', prompt).replace('{prompt}', prompt).replace('{answerFile}', env.FACTORY_ANSWER || '')
        .replace('{planDir}', env.FACTORY_PLAN_FILE ? path.dirname(env.FACTORY_PLAN_FILE) : ''));
    const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: timeoutMinutes * 60 * 1000, maxBuffer: 64 * 1024 * 1024,
        env: agentEnv({ ...env, FACTORY_BRIEF_TEXT: prompt }, { allow: settings.agentEnv || [] }) });
    return { ok: r.status === 0, exit: r.status, out: `${r.stdout || ''}${r.stderr || ''}`, source: si.source };
}

const FORMAT = `Write the plan as JSON to the file named by FACTORY_PLAN_FILE, nothing else in it:
{"findings":[{"id":"F1","cause":"root cause in one sentence","evidence":["log line, commit, file:line or report"]}],
 "tasks":[{"key":"short-id","title":"at most 80 characters","serves":"exact words from the request, or F1",
   "touches":["files it changes"],"after":["keys of tasks it needs first"],"kind":"code|screen|risky",
   "scenarios":["for a screen task: what a person does on the page and sees, one step list per scenario"],
   "hidden":[{"path":"tests/the-check.test.js","content":"a test that FAILS on today's code and passes once the task is done"}],
   "done":[{"name":"what it proves","run":"the command that runs that test file"}],"guard":false}],
 "assumptions":["anything you decided on your own, e.g. a missing tool and what you used instead"],
 "unclear":""}
Rules the factory enforces (a plan that breaks one is sent back): every task quotes the request or names a finding;
every check runs the task's own test file and must fail on today's code (set "guard": true only for a check that
protects something already working, and then it must pass); at most ${LIMITS.tasks} tasks; a small fix is one task.
If Noam describes something he sees or does on a screen (a page, a chat window, a button, a message that appears),
the task that fixes it has "kind": "screen" and lists "scenarios": what a person does on the page and what they must
see. The factory's tester writes and runs a headless-browser walk of each scenario, in addition to your hidden tests,
so cover the page through scenarios. Never make a task that only adds tests: the checks belong to the task they prove.
If the request cannot be turned into checkable tasks, write {"unclear":"why"} instead. Do not change any project file.`;

// The whole step: plan, vet, maybe re-plan, then write tasks and contracts. Returns { result, ids?, reasons? }.
// result: planned | unclear | refused | not-started
// fromPlan: a plan file already written (e.g. by an earlier run that a shape rule refused) is used as attempt 1
// instead of a new planner run; it still goes through every rule, fail-first and the judge.
function makePlan(store, { project, repo, settings, ideaId = '', words, evidence = '', base = 'HEAD', attempts = 2, planner = settings.planner, judge = settings.planJudge, fromPlan = '' }) {
    if (!planner) throw new Error('No planner agent in the settings file ("planner": { name, argv }).');
    // The second opinion is required: the rules cannot see a plan that covers only part of the request, or a check
    // that expects the wrong answer (11.11.2026 trial: a local planner's one-task plan for a three-bug request
    // passed every rule).
    if (!judge) throw new Error('No plan judge in the settings file ("planJudge": { name, argv }); a plan is never accepted on the rules alone.');
    if (judge.name === planner.name) throw new Error('The plan judge must be a different agent from the planner.');
    repo = path.resolve(repo);
    const stop = require('./guard').blocked(store, { project, repo });
    if (stop) return { result: 'not-started', reasons: [stop.why] };
    // A bug is planned only from the reporter's own words and the symptom he confirmed (intake.confirmSymptom).
    const bug = require('./intake').bugOf(store, project, ideaId);
    if (bug && !bug.symptom) return { result: 'waiting-symptom', reasons: [`${ideaId}: the reporter has not confirmed what he sees yet`] };
    const symptom = bug ? bug.symptom : null;
    if (bug) words = bug.words;
    base = spawnSync('git', ['rev-parse', `${base}^{commit}`], { cwd: repo, encoding: 'utf8' }).stdout.trim();
    const dir = path.join(store.projectDir(project), 'plan', ideaId || `plan-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const { recordCost, costFromOutput, tokensFromOutput } = require('./roles');
    let refusedWith = [];
    for (let attempt = 1; attempt <= attempts; attempt++) {
        const planFile = path.join(dir, `plan-${attempt}.json`);
        fs.rmSync(planFile, { force: true });
        const prompt = [`You are the planner for project "${project}". Plan only; do not change any file in the project.`,
            `Noam's words: "${words}"`,
            symptom ? `This is a bug. What the reporter confirmed he sees (fix exactly this, nothing else): "${symptom}". One check must reproduce exactly this symptom and fail on today's code: mark that check "symptom": true in its "done" entry.` : '',
            bug ? `Add to the plan "symptom": {"seen": "what Noam sees on the screen and when, in plain Hebrew", "quote": "his exact words that this restates"}. If his words can be read more than one way, do not plan: write {"unclear": "why", "question": "one closed question to Noam, in Hebrew", "readings": ["2-4 different readings of his words"]} and nothing else.` : '',
            evidence ? `Where to look and what is known:\n${evidence}` : '',
            require('./lessons').forPrompt(store, project).join('\n').trim(),
            refusedWith.length ? `Your previous plan was refused for these reasons; fix every one:\n- ${refusedWith.join('\n- ')}` : '', FORMAT].filter(Boolean).join('\n\n');
        const reuse = attempt === 1 && fromPlan;
        if (reuse) { fs.copyFileSync(fromPlan, planFile); store.event(project, ideaId, 'plan-reused', `attempt 1: ${fromPlan}`); }
        const r = reuse ? { ok: true, exit: 0, out: '', source: 'earlier plan file' }
            : runAgent(planner, { prompt, cwd: repo, settings, env: { FACTORY_PLAN_FILE: planFile, FACTORY_TASK: ideaId, FACTORY_ROLE: 'planner' } });
        if (r.refused) {
            store.ask(project, ideaId, 'signin', `${ideaId || project}: the planner (${planner.name}) was not started: ${r.refused}. Sign the CLI in, then plan again.`, { safety: true });
            return { result: 'not-started', reasons: [r.refused] };
        }
        if (!reuse) {
            store.event(project, ideaId, 'signin', `planner ${planner.name}: ${r.source}`);
            recordCost(store, { project, task: ideaId, role: 'planner', agent: planner.name, usd: costFromOutput(r.out), tokens: tokensFromOutput(r.out) });
        }
        let plan = null;
        try { plan = JSON.parse(fs.readFileSync(planFile, 'utf8')); } catch { /* checked below */ }
        if (!plan) { refusedWith = [`no readable plan in FACTORY_PLAN_FILE (planner exit ${r.exit})`]; store.event(project, ideaId, 'plan-refused', `attempt ${attempt}: ${refusedWith[0]}`); continue; }
        // "unclear" stops the idea only when there is no plan; a note next to real tasks is an assumption the judge
        // sees (11.11.2026 Desk trial: a full plan was stopped because the planner put its notes under "unclear").
        if (plan.unclear && Array.isArray(plan.tasks) && plan.tasks.length) {
            plan.assumptions = [...(Array.isArray(plan.assumptions) ? plan.assumptions : []), String(plan.unclear)];
            delete plan.unclear;
        }
        if (plan.unclear) {
            const bad = bug ? vetBug(plan, words) : [];
            if (bad.length) { refusedWith = bad; store.event(project, ideaId, 'plan-refused', `attempt ${attempt}: ${bad.join('; ')}`); continue; }
            // A bug read more than one way: one closed question with his readings, through the same pause-and-ask path.
            const ask = bug ? `${String(plan.question).trim()} (${plan.readings.map((x, i) => `${i + 1}. ${String(x).trim()}`).join(' / ')}) — ${plan.unclear}` : String(plan.unclear);
            require('./intake').planTasks(store, { project, repo, settings, ideaId, unclear: ask });
            return { result: 'unclear', reasons: [ask], ...(bug ? { question: String(plan.question).trim(), readings: plan.readings } : {}) };
        }
        const tidied = tidy(plan);
        if (tidied.length) {
            plan.assumptions = [...(Array.isArray(plan.assumptions) ? plan.assumptions : []), ...tidied];
            fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
            store.event(project, ideaId, 'plan-tidied', tidied.join('; ').slice(0, 600));
        }
        let reasons = vetShape(plan, { words, symptom, bug: !!bug });
        let results = [];
        if (!reasons.length) ({ reasons, results } = failFirst(repo, base, plan.tasks, { dir: path.join(dir, 'fail-first'), setup: settings.setup, env: { FACTORY_SOURCE_REPO: repo } }));
        fs.writeFileSync(path.join(dir, `vet-${attempt}.json`), JSON.stringify({ reasons, results }, null, 2));
        if (!reasons.length) {
            const answer = path.join(dir, `judge-${attempt}.txt`);
            fs.rmSync(answer, { force: true });
            // The plan itself goes into the brief: told only where the file is, a judge may read the project's own
            // tests instead (11.11.2026 real trial: Codex judged the repo's old test, not the planned checks).
            const jp = `You are the plan judge. Only read; do not change, record or report anything anywhere. Noam asked: "${words}".${symptom ? ` This is a bug, and the reporter confirmed that what he sees is exactly: "${symptom}". The check marked "symptom": true must reproduce exactly that symptom; a check that proves a different symptom (for example "the message is sent twice" when he sees his text staying in the box after sending) is a FAIL, and so is a plan that fixes anything else.` : ''}${bug ? ` The plan restates what he sees as "symptom" (seen, in plain Hebrew, and quote, his words): check it says the same as his words and the confirmed symptom. Then look at FAIL-FIRST for the check marked "symptom": true: if its failure on today's code does not show exactly that symptom (its own assertion names what he sees, e.g. "the text is still in the box after sending"), the plan is a FAIL.` : ''} The plan is below (each task's "hidden" test files are its checks; they are kept by the factory, not in the project). Decide only: does the plan cover everything he asked, and nothing he did not ask for? Is each finding backed by its evidence? Does each task's test expect the behaviour he asked for? Each check was run on today's code (FAIL-FIRST below) and had to fail there: does it fail because today's code has the problem he described (its own assertion says so), or does it crash, time out, or hit something missing (a stack trace, "not found", a timeout, an unknown route)? A check that does not fail for the right reason would also fail after a correct fix: that is a FAIL. A task with "kind":"screen" is also walked in a headless browser by the factory's tester, one walk per listed scenario, so judge its scenarios as the page-level checks.\n\nPLAN:\n${JSON.stringify(plan, null, 1).slice(0, 40000)}\n\nFAIL-FIRST (each check on today's code: exit and its last lines):\n${JSON.stringify(results, null, 1).slice(0, 6000)}\n\nWrite your whole review in your final message (only that message is kept): for each problem, the task key and exactly what to change. End your answer with one last line that is exactly PASS, or FAIL: <the reason>. Nothing after it.`;
            const j = runAgent(judge, { prompt: jp, cwd: repo, settings, env: { FACTORY_PLAN_FILE: planFile, FACTORY_ANSWER: answer, FACTORY_ROLE: 'plan-judge' } });
            if (j.refused) {
                store.ask(project, ideaId, 'signin', `${ideaId || project}: the plan judge (${judge.name}) was not started: ${j.refused}. Sign the CLI in, then plan again.`, { safety: true });
                return { result: 'not-started', reasons: [j.refused] };
            }
            recordCost(store, { project, task: ideaId, role: 'plan-judge', agent: judge.name, usd: costFromOutput(j.out), tokens: tokensFromOutput(j.out) });
            const review = fs.existsSync(answer) ? fs.readFileSync(answer, 'utf8') : j.out;
            const said = require('./checker').judgeVerdict(review);
            store.event(project, ideaId, 'plan-judge', `${judge.name} said ${said}`);
            // The planner gets the judge's whole review, not just its last line (11.11.2026 Desk trial: two re-plans
            // in a row failed because the planner only ever saw a one-line reason).
            if (said !== 'PASS') reasons = [`plan judge (${judge.name}) said ${said}`, `the judge's review: ${review.trim().slice(-4000)}`];
        }
        if (reasons.length) {
            refusedWith = reasons;
            store.event(project, ideaId, 'plan-refused', `attempt ${attempt}: ${reasons.join('; ').slice(0, 1500)}`);
            continue;
        }
        if (plan.findings?.length) fs.writeFileSync(path.join(dir, 'findings.json'), JSON.stringify(plan.findings, null, 2));
        const tasks = plan.tasks.map(({ serves, guard, ...t }) => t); // a done check keeps its "symptom" mark
        const ids = require('./intake').planTasks(store, { project, repo, settings, ideaId, tasks, base });
        store.event(project, ideaId, 'plan-accepted', `attempt ${attempt}: ${Object.values(ids).join(', ')}; findings ${(plan.findings || []).map(f => f.id).join(', ') || '-'}`);
        return { result: 'planned', ids, findings: plan.findings || [], attempt };
    }
    store.ask(project, ideaId, 'plan', `${ideaId || project}: the planner's plan was refused ${attempts} times. Last reasons: ${refusedWith.join('; ').slice(0, 600)}. Look at it, or drop the idea?`);
    return { result: 'refused', reasons: refusedWith };
}

module.exports = { makePlan, vetShape, failFirst, tidy, LIMITS };
