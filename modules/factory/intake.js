'use strict';
// AI Work Factory, pipeline stages 1-3: intake (the idea in Noam's words, kept verbatim with its ledger id), plan
// (sized to the job; a small fix is one task) and the work contract for every task, all written to the project's
// own plan file before any builder starts.
const path = require('path');
const { Plan } = require('./plan');
const { createContract } = require('./contract');
const { commandOk } = require('./settings');

function openPlan(store, project, repo, settings) {
    return new Plan(path.join(repo, settings.plan), path.join(store.projectDir(project), 'plan-view.sqlite'));
}

// Record an idea. Returns its task id in the plan.
// bug: a bug report. Its reporter's words are kept verbatim, and nothing is planned for it until the reporter has
// confirmed what exactly he sees (confirmSymptom). 7.12.2026 Desk: Noam wrote "double message" and meant the text
// that stays in the box after sending; the factory read "a message sent twice", fixed that, and nobody asked him.
function idea(store, { project, repo, settings, words, ledger = '', bug = false }) {
    if (!words || !words.trim()) throw new Error('An idea needs Noam\'s words.');
    const plan = openPlan(store, project, repo, settings);
    try {
        const short = words.trim().replace(/\s+/g, ' ');
        const id = plan.addTask(`${bug ? 'Bug' : 'Idea'}: ${short.length > 70 ? short.slice(0, 67) + '...' : short}`,
            `**Noam's words**: "${words.trim()}"\n${ledger ? `**Ledger**: ${ledger}\n` : ''}**Dependencies**: none\n**Passes when**: every task planned for it is live.`);
        store.event(project, id, 'idea', `${ledger ? ledger + ': ' : ''}${short}`);
        if (bug) {
            store.event(project, id, 'bug', JSON.stringify({ words: words.trim() }));
            store.ask(project, id, 'symptom', `${id}, your words: "${words.trim()}". Before anything is planned: what exactly do you see? Your confirmed description is what the fix is checked against.`, { safety: true });
            plan.setStatus(id, 'paused');
        }
        return id;
    } finally { plan.close(); }
}

// A bug idea: { words, symptom } (symptom is null until the reporter confirmed it); null for any other idea.
function bugOf(store, project, ideaId) {
    if (!ideaId) return null;
    const b = store.db.prepare("SELECT detail FROM events WHERE project=? AND task=? AND kind='bug' ORDER BY id DESC LIMIT 1").get(project, ideaId);
    if (!b) return null;
    const s = store.db.prepare("SELECT detail FROM events WHERE project=? AND task=? AND kind='symptom' ORDER BY id DESC LIMIT 1").get(project, ideaId);
    return { words: JSON.parse(b.detail).words, symptom: s ? JSON.parse(s.detail).text : null };
}

// The reporter confirms what he sees, word for word, with his one-time token; then the bug may be planned.
async function confirmSymptom(store, { project, repo, settings, ideaId, symptom, approval, consume }) {
    const bug = bugOf(store, project, ideaId);
    if (!bug) throw new Error(`${ideaId} is not a bug report`);
    if (!symptom || !symptom.trim()) throw new Error('say exactly what the reporter sees (--symptom), in his confirmed words');
    const seen = await approved({ project, task: ideaId, action: 'symptom', attempt: null, approval, consume }, store);
    store.event(project, ideaId, 'symptom', JSON.stringify({ text: symptom.trim(), approval: seen }));
    for (const q of store.db.prepare("SELECT id FROM questions WHERE project=? AND task=? AND kind='symptom' AND status='open'").all(project, ideaId)) store.answer(q.id, symptom.trim());
    const plan = openPlan(store, project, repo, settings);
    try { plan.setStatus(ideaId, 'planned'); } finally { plan.close(); }
    return { ideaId, words: bug.words, symptom: symptom.trim() };
}

// Turn a plan into tasks with contracts. tasks: [{ key, title, touches, done: [{name, run}], hidden: [{path, content}],
// after: [keys], judge }]. Every task must have a machine-checkable "done" and say what it touches.
function planTasks(store, { project, repo, settings, ideaId, tasks, base = 'HEAD', unclear = '' }) {
    // Intake: an idea the planner cannot turn into checkable tasks is paused for Noam, and nothing starts.
    if (unclear) {
        const plan = openPlan(store, project, repo, settings);
        try { if (ideaId) plan.setStatus(ideaId, 'paused'); } finally { plan.close(); }
        store.ask(project, ideaId || '', 'unclear', `${ideaId ? ideaId + ': ' : ''}the idea is not clear enough to build: ${unclear}`);
        store.event(project, ideaId || '', 'unclear', unclear);
        return {};
    }
    if (!Array.isArray(tasks) || !tasks.length) throw new Error('A plan needs at least one task.');
    const bug = bugOf(store, project, ideaId);
    if (bug && !bug.symptom) throw new Error(`${ideaId} is a bug report without a symptom the reporter confirmed; nothing is planned until he does`);
    if (bug && !tasks.some(t => (t.done || []).some(d => d && d.symptom === true))) throw new Error(`${ideaId}: a bug plan needs a check marked "symptom": true that reproduces the confirmed symptom`);
    const keys = new Set();
    for (const t of tasks) {
        const where = `task "${t.key || t.title}"`;
        if (!t.key || keys.has(t.key)) throw new Error(`${where}: needs a unique key`);
        keys.add(t.key);
        if (!t.title || t.title.length > 80) throw new Error(`${where}: title of 1-80 characters`);
        if (!Array.isArray(t.touches) || !t.touches.length) throw new Error(`${where}: say which files it touches`);
        if (!Array.isArray(t.done) || !t.done.length || !t.done.every(d => d.name && commandOk(d.run))) throw new Error(`${where}: needs at least one machine-checkable done check`);
        for (const k of t.after || []) if (!keys.has(k)) throw new Error(`${where}: depends on "${k}", which must come earlier`);
    }
    const plan = openPlan(store, project, repo, settings);
    const ids = {};
    try {
        for (const t of tasks) {
            const deps = (t.after || []).map(k => ids[k]);
            ids[t.key] = plan.addTask(t.title, [ideaId ? `**Parent**: ${ideaId}` : '', `**Dependencies**: ${deps.length ? deps.join(', ') : 'none'}`,
                `**Touches**: ${t.touches.join(', ')}`, `**Passes when**: ${t.done.map(d => d.name).join('; ')} (checked by the factory's independent checker)`].filter(Boolean).join('\n'));
            createContract(store, { project, repo, settings, task: ids[t.key], title: t.title, base, done: t.done, hidden: t.hidden || [], touches: t.touches, kind: t.kind || null, scenarios: t.scenarios || [] });
            if (t.judge) {
                const { loadContract, contractDir } = require('./contract');
                const fs = require('fs');
                const c = loadContract(store, project, ids[t.key]);
                fs.writeFileSync(path.join(contractDir(store, project, ids[t.key]), 'contract.json'), JSON.stringify({ ...c, judge: t.judge }, null, 2));
            }
        }
        if (ideaId) {
            // The idea is finished when all its tasks are: it depends on them.
            const fs = require('fs');
            const text = fs.readFileSync(plan.file, 'utf8');
            const re = new RegExp(`(### ${ideaId}: [^\\n]*\\n(?:(?!### )[^\\n]*\\n)*?)\\*\\*Dependencies\\*\\*: none`);
            // Risk label of the idea: the strictest kind of its tasks, by rule.
            const { loadContract } = require('./contract');
            const { stricter } = require('./roles');
            const risk = Object.values(ids).map(id => loadContract(store, project, id).kind).reduce(stricter, 'code');
            fs.writeFileSync(plan.file, text.replace(re, `$1**Dependencies**: ${Object.values(ids).join(', ')}\n**Risk**: ${risk}`));
            store.event(project, ideaId, 'risk', risk);
            plan.setStatus(ideaId, 'in_progress');
        }
        store.event(project, ideaId || '', 'planned', `${tasks.length} task(s): ${Object.values(ids).join(', ')}`);
        return ids;
    } finally { plan.close(); }
}

// Every way to continue a stopped task needs Noam's one-time approval token (9.12.2026: one approval message was quoted
// to continue a stopped task again and again). The token is minted by the hub only from Noam's own tap on a card, is
// bound to task + action + attempt and is used up here; free text or a message id is never accepted. Fails closed.
async function approved({ project, task, action, attempt = null, approval, consume }, store) {
    if (!approval || typeof approval !== 'string') throw new Error(`${action} needs Noam's one-time approval token (--approval); free text or a message id is never accepted`);
    const check = consume || require('./approval-client').consumeApproval;
    const r = await check({ token: approval, task, action, attempt });
    if (!r || r.ok !== true) throw new Error(`${action} refused: ${r?.reason || 'approval not confirmed'}`);
    const seen = require('crypto').createHash('sha256').update(approval).digest('hex').slice(0, 12);
    store.event(project, task, 'approval', JSON.stringify({ action, attempt, token: seen }));
    return seen;
}

// Noam answers a stopped task with "retry": its stop questions are answered, it gets one more attempt, and it goes
// back to the plan as ready. The spend and time limits are unchanged. (8.12.2026: "Retry" was offered but had no way in.)
async function retry(store, { project, repo, settings, task, note = '', approval, consume }) {
    const open = store.db.prepare("SELECT id, kind FROM questions WHERE project=? AND task=? AND status='open' AND kind IN ('attempts','over-spend','over-time','factory-fault')").all(project, task);
    if (!open.length) throw new Error(`${task} is not stopped (no open question asking to retry it)`);
    const next = store.db.prepare('SELECT COUNT(*) n FROM runs WHERE project=? AND task=?').get(project, task).n + 1;
    await approved({ project, task, action: 'retry', attempt: next, approval, consume }, store);
    for (const q of open) store.answer(q.id, 'retry');
    // Only a factory fault stopped it: no extra attempt is granted (faults never counted), and a change that had been
    // built and only its check failed on the factory's side is checked again as it is, not built again.
    const faultOnly = open.every(q => q.kind === 'factory-fault');
    const last = store.db.prepare('SELECT * FROM runs WHERE project=? AND task=? ORDER BY id DESC LIMIT 1').get(project, task);
    if (faultOnly && last && last.status === 'factory-fault' && last.claimed_done && last.head) {
        store.db.prepare("UPDATE runs SET status='built', error='' WHERE id=?").run(last.id);
        store.event(project, task, 'fault-cleared', note || `run ${last.id} is checked again as it is`);
        const plan = openPlan(store, project, repo, settings);
        try { plan.setStatus(task, 'review'); } finally { plan.close(); }
        return { task, answered: open.length, recheck: last.id, attemptsAllowed: settings.limits.attempts + store.retries(project, task) };
    }
    store.event(project, task, faultOnly ? 'fault-cleared' : 'retry', note);
    const plan = openPlan(store, project, repo, settings);
    try { plan.setStatus(task, 'planned'); } finally { plan.close(); }
    return { task, answered: open.length, attemptsAllowed: settings.limits.attempts + store.retries(project, task) };
}

// A built change rejected only because the factory's own tester could not do its job (not by any check of the
// change) is checked again as it is: same commit, every check and the browser walk run again, no new build.
// (8.12.2026 Desk pilot: attempt 3 passed its hidden check, then the tester "wrote no test" because of a factory bug.)
const { FACTORY_SIDE } = require('./faults');
// With Noam's own approval (the id of his message), a change whose only rejection came from the browser walk may also
// be walked again, e.g. after the tester itself was fixed. A rejection by the hidden checks never.
const WALK = /^tester\b/;
// With his approval AND a stated factory fix (--why), a change the project's full check refused may be checked again:
// every check runs again on the same commit, nothing is skipped. (8.12.2026 Desk attempt 6: the gate refused only
// because the factory's check copy had lost the git history the gate reads; fixed in the factory, not in the Desk.)
const FULL = /^full check failed\b/;
async function recheck(store, { project, repo, settings, run: runId, why = '', approval, consume }) {
    const run = store.db.prepare('SELECT * FROM runs WHERE project=? AND id=?').get(project, Number(runId));
    if (!run) throw new Error(`no run ${runId} in ${project}`);
    if (run.status !== 'rejected' || !run.head) throw new Error(`run ${runId} is ${run.status}; only a rejected, saved change can be checked again`);
    const v = store.db.prepare('SELECT * FROM verdicts WHERE run=? ORDER BY id DESC LIMIT 1').get(run.id);
    const reasons = v ? JSON.parse(v.reasons || '[]') : [];
    // A "tampering" rejection that the tampering check, judged again now, no longer finds was the factory's own
    // mistake (8.12.2026 Desk attempt 4: the owner's settings commit read as the builder's edit). A real one stays.
    const { loadContract, tampering } = require('./contract');
    const stillTampering = reasons.some(r => /^tampering: /.test(r)) ? tampering(loadContract(store, project, run.task), repo, run.head, run.base || undefined) : [];
    const allowed = r => FACTORY_SIDE.test(r) || WALK.test(r) || (why.trim() && FULL.test(r)) || (/^tampering: /.test(r) && !stillTampering.length);
    if (!reasons.length || !reasons.every(allowed)) throw new Error(`run ${runId} was rejected by a check of the change itself, not by the factory: ${reasons.join('; ').slice(0, 300)}`);
    const seen = await approved({ project, task: run.task, action: 'recheck', attempt: run.attempt, approval, consume }, store);
    for (const q of store.db.prepare("SELECT id FROM questions WHERE project=? AND task=? AND status='open' AND kind='attempts'").all(project, run.task)) store.answer(q.id, 'recheck');
    store.db.prepare("UPDATE runs SET status='built', error='' WHERE id=?").run(run.id);
    store.event(project, run.task, 'recheck', `run ${run.id} (${run.head.slice(0, 10)}) checked again (Noam's approval ${seen}): ${why || reasons.join('; ')}`);
    const plan = openPlan(store, project, repo, settings);
    try { plan.setStatus(run.task, 'review'); } finally { plan.close(); }
    return { run: run.id, task: run.task, head: run.head };
}

// A joined change that the project's own release then refused (8.12.2026 Desk: attempt 4 joined, then release.sh failed
// on the ring check): the task opens again for one more attempt that starts from the joined line, and the refusal is
// the next builder's lesson. Only with the owner's approval (his message id); counts as a retry.
async function reopen(store, { project, repo, settings, task, why, approval, consume }) {
    if (!why || !why.trim()) throw new Error('say what the release refused (--why), it is the next builder\'s lesson');
    const run = store.db.prepare("SELECT * FROM runs WHERE project=? AND task=? ORDER BY id DESC LIMIT 1").get(project, task);
    if (!run || run.status !== 'joined') throw new Error(`${task}: its last run is ${run ? run.status : 'missing'}; only a joined task is reopened`);
    const seen = await approved({ project, task, action: 'reopen', attempt: run.attempt, approval, consume }, store);
    // Its code stays joined on the private line (the next attempt starts from it); the run is marked "refused" so the task
    // can be picked again.
    store.db.prepare("UPDATE runs SET status='refused', error=? WHERE id=?").run(`after joining, the release refused it: ${why.trim()}`.slice(0, 1000), run.id);
    store.event(project, task, 'retry', `reopened after release refused run ${run.id} (Noam's approval ${seen}): ${why.trim()}`);
    const plan = openPlan(store, project, repo, settings);
    try { plan.setStatus(task, 'planned'); } finally { plan.close(); }
    return { task, run: run.id, attemptsAllowed: settings.limits.attempts + store.retries(project, task) };
}

// One limit for one task only, e.g. 30 stall minutes for a slow but real build; the project's own limits stay.
// stallMinutes: this task's own stall limit. spendOverDayUsd: with Noam's approval (the id of his message), this task's NEXT
// build may start although today's spend has reached the daily cap, up to that many dollars over it; used up once it starts.
const TASK_LIMITS = ['stallMinutes', 'spendOverDayUsd'];
async function setTaskLimit(store, { project, task, key, value, approval, consume }) {
    if (!TASK_LIMITS.includes(key)) throw new Error(`a task may set only: ${TASK_LIMITS.join(', ')}`);
    const n = Number(value);
    if (key === 'stallMinutes' && !(n > 0 && n <= 120)) throw new Error(`${key} must be a number of minutes from 1 to 120`);
    if (key === 'spendOverDayUsd') {
        if (!(n > 0 && n <= 5)) throw new Error(`${key} must be a number of dollars from 0.01 to 5`);
    }
    const seen = key === 'spendOverDayUsd' ? await approved({ project, task, action: 'limit', attempt: null, approval, consume }, store) : null;
    store.event(project, task, 'limit', JSON.stringify({ key, value: n, ...(seen ? { approval: seen } : {}) }));
    return { task, key, value: n };
}

module.exports = { idea, bugOf, confirmSymptom, approved, planTasks, retry, recheck, reopen, setTaskLimit, FACTORY_SIDE };
