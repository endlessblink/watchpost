#!/usr/bin/env node
// Factory stage 9 proof: roles, rule router, reviewers and real cost, end to end through the factory's own loop.
// A private project with one idea and three tasks: a code task, a screen task and a risky task. The planner (data
// below) labels all three "code"; the rules decide. Agents are scripts standing in for the real ones (no model is
// called) and print their cost the way `claude -p --output-format json` does. Noam's two answers (the mockup pick
// and the yes for the risky change) are given through the board's own answer route, and say so in the output.
//   node scripts/factory-proof-stage9.js [--out docs/factory-proof/stage9-roles.json]
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { execFileSync } = require('child_process');
const { Store } = require('../modules/factory/store');
const { normalize } = require('../modules/factory/settings');
const { idea, planTasks } = require('../modules/factory/intake');
const { Factory } = require('../modules/factory/runner');
const { loadContract } = require('../modules/factory/contract');
const { boardData, mountFactoryRoutes } = require('../modules/factory/board');

const here = path.join(__dirname, '..');
const outAt = process.argv.indexOf('--out');
const out = outAt > 0 ? process.argv[outAt + 1] : null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-stage9-'));
const repo = path.join(root, 'shop'); fs.mkdirSync(repo);
const home = path.join(root, 'factory-home');
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };

write('.gitignore', '.worktrees/\n');
write('tests/run.sh', 'test -f src/app.js\n');
write('src/app.js', 'module.exports = {};\n');
write('MASTER_PLAN.md', '# Shop — plan\n');
git('init', '-q', '-b', 'main'); git('config', 'user.name', 'owner'); git('config', 'user.email', 'owner@example.invalid');
git('add', '-A'); git('commit', '-qm', 'start');

// The builder writes each touched file; on its first try at the screen task it forgets the title (QA must catch it).
const builder = { name: 'claude-standin', argv: `set -e
printf "%s\\n" "$FACTORY_TOUCHES" | while read -r f; do mkdir -p "$(dirname "$f")"
  if [ "\${f##*.}" = html ] && [ "$FACTORY_ATTEMPT" = 1 ]; then echo "<p>prices</p>" > "$f"; elif [ "\${f##*.}" = html ]; then echo "<h1>Prices</h1><p>prices</p>" > "$f"; else echo "// $FACTORY_TASK" > "$f"; fi
done
git add -A; git -c user.name=b -c user.email=b@b commit -qm "$FACTORY_TASK" -m "Built: $FACTORY_TASK"
echo '{"done":true}' > "$FACTORY_PROGRESS"; echo '{"type":"result","total_cost_usd": 0.31}'` };
const qa = { name: 'codex-qa-standin', argv: `if grep -q "<h1>" "$FACTORY_COPY"/web/*.html 2>/dev/null; then echo '{"pass":true,"findings":[]}' > "$FACTORY_VERDICT"; else echo '{"pass":false,"findings":["scenario 1: the page has no title"]}' > "$FACTORY_VERDICT"; fi; echo '{"total_cost_usd": 0.12}'` };
const review = { name: 'codex-review-standin', argv: `echo '{"pass":true,"findings":[],"costUsd":0.18}' > "$FACTORY_VERDICT"` };
const designer = { name: 'claude-designer-standin', argv: `for i in 1 2; do echo "<h1>Prices, option $i</h1>" > "$FACTORY_DESIGN_DIR/prices-$i.html"; done; echo '{"total_cost_usd": 0.25}'` };
const settings = normalize({ version: 1, name: 'shop', check: { quick: 'bash tests/run.sh', full: 'bash tests/run.sh' }, protected: ['tests/'],
    screenPaths: ['web/'], riskyPaths: ['billing/'], builder, designer, qa, review, limits: { stallMinutes: 2 } });

(async () => {
    const t0 = Date.now();
    const store = new Store(home);
    const app = express(); app.use(express.json()); mountFactoryRoutes(app, { home });
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const key = require('../modules/factory/inbox').addKey(store.home, { name: 'termfleet' });
    const answer = async (kind, value) => {
        const q = store.openQuestions('shop').find(x => x.kind === kind);
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/factory/questions/${q.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ answer: value }) });
        return { question: q.question.slice(0, 160), answer: value, status: r.status };
    };
    const ideaId = idea(store, { project: 'shop', repo, settings, words: 'Show prices on a page, and charge for the export.', ledger: 'R-26928 stage 9 proof' });
    const ids = planTasks(store, { project: 'shop', repo, settings, ideaId, tasks: [
        { key: 'calc', kind: 'code', title: 'Price calculation', touches: ['src/prices.js'], done: [{ name: 'written', run: 'test -s src/prices.js' }] },
        { key: 'page', kind: 'code', title: 'Prices page', touches: ['web/prices.html'], done: [{ name: 'written', run: 'test -s web/prices.html' }], scenarios: ['opening the prices page shows a title'] },
        { key: 'charge', kind: 'code', title: 'Charge for export', touches: ['billing/export.js'], done: [{ name: 'written', run: 'test -s billing/export.js' }] },
    ] });
    git('add', '-A'); git('commit', '-qm', 'plan');
    const kinds = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, loadContract(store, 'shop', id)]).map(([k, c]) => [k, { planner: c.plannerKind, rule: c.kind, route: c.route }]));

    const f = new Factory({ store, project: 'shop', repo, settings, release: 'none', backoffSeconds: 0 });
    const answers = [];
    let log = await f.drain({ everyMs: 200, maxMs: 120000 });
    const pageWaitedForPick = f.dispatcher.runs(ids.page).length === 0 && store.openQuestions('shop').some(q => q.kind === 'design');
    answers.push({ by: 'Noam (simulated through the board route)', ...(await answer('design', 'pick:2')) });
    log = log.concat(await f.drain({ everyMs: 200, maxMs: 120000 }));
    answers.push({ by: 'Noam (simulated through the board route)', ...(await answer('owner-stop', 'yes')) });
    log = log.concat(await f.drain({ everyMs: 200, maxMs: 120000 }));
    f.close();

    const runs = store.db.prepare('SELECT task, attempt, builder, status, error FROM runs ORDER BY id').all();
    const board = boardData(store);
    const shop = board.projects.find(p => p.project === 'shop');
    const plan = fs.readFileSync(path.join(repo, 'MASTER_PLAN.md'), 'utf8');
    const pageRuns = runs.filter(r => r.task === ids.page);
    const checks = {
        routerOverrodePlanner: kinds.calc.rule === 'code' && kinds.page.rule === 'screen' && kinds.charge.rule === 'risky' && Object.values(kinds).every(k => k.planner === 'code'),
        ideaRiskLabel: plan.includes('**Risk**: risky'),
        screenWaitedForMockupPick: pageWaitedForPick,
        qaRejectedAndSentBackWithReason: pageRuns[0]?.status === 'rejected' && /scenario 1: the page has no title/.test(pageRuns[0]?.error || ''),
        screenPassedOnRetry: pageRuns[1]?.status === 'joined',
        riskyReviewedThenWaitedForNoam: runs.find(r => r.task === ids.charge)?.status === 'joined' && answers[1].status === 200,
        allJoined: Object.values(ids).every(id => new RegExp(`~~${id}~~`).test(plan)),
        realCostPerRoleOnBoard: ['builder', 'designer', 'qa', 'review'].every(r => board.numbers.costByRole[r] > 0),
    };
    const passed = Object.values(checks).every(Boolean);
    const result = { proof: 'factory stage 9: roles, rule router, reviewers and real cost', at: new Date().toISOString(),
        checkout: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: here, encoding: 'utf8' }).trim(), seconds: Math.round((Date.now() - t0) / 1000),
        note: 'Agents are scripts standing in for Claude/Codex (no model called); they print cost like claude -p --output-format json. Noam\'s two answers were given by this script through the board route.',
        kinds, runs, answers, costByRole: board.numbers.costByRole, costPerTask: board.numbers.costPerTask, boardWaiting: shop.waiting, checks, passed };
    for (const [k, v] of Object.entries(checks)) console.log(`${v ? 'ok  ' : 'FAIL'} ${k}`);
    for (const r of runs) console.log(`  ${r.task} #${r.attempt}: ${r.status}${r.error ? ' — ' + r.error.slice(0, 120) : ''}`);
    console.log(`  cost by role: ${JSON.stringify(board.numbers.costByRole)}`);
    console.log(passed ? 'STAGE 9 PASSED' : 'STAGE 9 FAILED');
    if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
    server.close(); store.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(passed ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
