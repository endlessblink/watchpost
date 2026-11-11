'use strict';
// AI Work Factory: the numbers on the board (plan: "The numbers on the board"), computed only from factory state.
//   noTouchShare     share of finished tasks that needed no question to Noam
//   falseDoneRate    share of "done" claims the checker rejected
//   releasesUndone   releases undone by themselves
//   costPerTask, minutesPerTask   averages over tasks that reached a decision
//   questionsPerDay  questions asked of Noam per day, over the last 7 days
function metrics(store, { project = null, days = 7, now = Date.now() } = {}) {
    const db = store.db;
    const where = project ? 'project=?' : '1=1';
    const p = project ? [project] : [];
    const finished = new Set(db.prepare(`SELECT DISTINCT project||'/'||task k FROM events WHERE ${where} AND task!='' AND kind IN ('live','finished')`).all(...p).map(r => r.k));
    const touched = new Set(db.prepare(`SELECT DISTINCT project||'/'||task k FROM questions WHERE ${where} AND task!=''`).all(...p).map(r => r.k));
    const untouched = [...finished].filter(k => !touched.has(k)).length;
    const claims = db.prepare(`SELECT COUNT(*) n FROM runs WHERE ${where} AND claimed_done=1`).get(...p).n;
    const falseDone = db.prepare(`SELECT COUNT(*) n FROM runs r WHERE ${where.replace('project', 'r.project')} AND r.claimed_done=1 AND EXISTS
        (SELECT 1 FROM verdicts v WHERE v.run=r.id AND v.result='rejected')`).get(...p).n;
    const releases = db.prepare(`SELECT result, COUNT(*) n FROM releases WHERE ${where} GROUP BY result`).all(...p);
    const count = r => releases.find(x => x.result === r)?.n || 0;
    require('./roles').ensureCostTable(store);
    const byRole = db.prepare(`SELECT role, SUM(usd) usd, SUM(tokens) tokens FROM costs WHERE ${where} GROUP BY role`).all(...p);
    const tokenTasks = db.prepare(`SELECT COUNT(DISTINCT project || ' ' || task) n, SUM(tokens) tokens FROM costs WHERE ${where}`).get(...p);
    const otherRoles = db.prepare(`SELECT task, project, SUM(usd) usd FROM costs WHERE ${where} AND role!='builder' GROUP BY project, task`).all(...p);
    const perTask = db.prepare(`SELECT project, task, SUM(spend) spend, SUM(COALESCE(seconds,0)) seconds FROM runs WHERE ${where} AND status!='building' GROUP BY project, task`).all(...p);
    const since = new Date(now - days * 86400000).toISOString();
    const asked = db.prepare(`SELECT COUNT(*) n FROM questions WHERE ${where} AND at>=?`).get(...p, since).n;
    const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
    return {
        project: project || 'all',
        tasksFinished: finished.size,
        noTouchShare: finished.size ? round(untouched / finished.size) : null,
        doneClaims: claims,
        falseDoneRate: claims ? round(falseDone / claims) : null,
        releasesLive: count('live'),
        releasesUndone: count('undone'),
        releasesFailed: count('failed'),
        // Builder spend plus every other role's reported cost, per task.
        costPerTask: perTask.length ? round((perTask.reduce((s, t) => s + t.spend, 0) + otherRoles.reduce((s, t) => s + t.usd, 0)) / perTask.length) : null,
        costByRole: Object.fromEntries(byRole.map(r => [r.role, round(r.usd)])),
        // Tokens: the real measure on a subscription; the dollar figures above are the CLIs' own estimates.
        tokensByRole: Object.fromEntries(byRole.map(r => [r.role, r.tokens || 0])),
        tokensPerTask: tokenTasks.n && tokenTasks.tokens ? Math.round(tokenTasks.tokens / tokenTasks.n) : null,
        minutesPerTask: perTask.length ? round(perTask.reduce((s, t) => s + t.seconds, 0) / perTask.length / 60, 1) : null,
        questionsPerDay: round(asked / days, 1),
        openQuestions: store.openQuestions(project).length,
    };
}

module.exports = { metrics };
