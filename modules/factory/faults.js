'use strict';
// A fault of the factory itself is never one of a task's attempts (9.12.2026: the Desk task used up attempts on a
// builder lost when the factory restarted, a tester that wrote no test, an app that did not start in the check copy).
// The run is marked 'factory-fault' and is not counted. Within a small daily budget per project the factory simply
// tries again (a lost build is planned again, a fault while checking is checked again as it is); past the budget it
// stops building in that project and asks Noam once (a safety question; the hub sends it).
const FAULTS_PER_DAY = 2;

// Rejections that are the factory's own side, not the change: the factory's tester wrote no test, or the app did
// not start for the tester; the check copy's setup or the check copy itself failed.
const FACTORY_SIDE = /^tester(?: \([^)]*\))?(?: test refused: the tester wrote no test$|: the app did not start)/;
const CHECK_SIDE = /^(?:setup failed: |the check copy could not be made: |checks not run: )/;
const isFactorySide = reasons => reasons.length > 0 && reasons.every(r => FACTORY_SIDE.test(r) || CHECK_SIDE.test(r));

function faultsToday(store, project, now = Date.now()) {
    // Counted over the last day, and only since Noam last cleared a fault here.
    const cleared = store.db.prepare("SELECT MAX(at) at FROM events WHERE project=? AND kind='fault-cleared'").get(project).at || '';
    const day = new Date(now - 24 * 3600 * 1000).toISOString();
    const since = cleared > day ? cleared : day;
    return store.db.prepare("SELECT COUNT(*) n FROM events WHERE project=? AND kind='factory-fault' AND at>?").get(project, since).n;
}

// Building in this project waits while a fault question is open.
function paused(store, project) {
    return !!store.db.prepare("SELECT 1 FROM questions WHERE project=? AND kind='factory-fault' AND status='open' LIMIT 1").get(project);
}

// Record one fault on a run. Returns true when the factory tries again by itself.
function recordFault(store, { project, task, run, what, now = Date.now() }) {
    store.event(project, task, 'factory-fault', `run ${run}: ${what}`);
    const n = faultsToday(store, project, now);
    if (n <= FAULTS_PER_DAY) return true;
    store.ask(project, task, 'factory-fault', `The factory itself failed ${n} times in a day on ${project} (not counted as attempts of ${task}); last: ${what}. Building in ${project} is paused. Retry ${task} once the factory side is fixed?`, { safety: true });
    return false;
}

module.exports = { FAULTS_PER_DAY, FACTORY_SIDE, isFactorySide, faultsToday, paused, recordFault };
