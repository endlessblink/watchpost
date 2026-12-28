'use strict';
// AI Work Factory: one loop that joins the stages. Each step: watchdogs and new builders (dispatcher), the
// independent check of every finished build, joining checked changes one at a time, and handing each joined
// change to release. Release modes:
// Default: none (Noam 11.11: automatic release stays off until proven; ask for it with --release direct).
//   direct          the factory's own release step (release, watch health, undo by itself)
//   build-manager   submit to Watchpost's build manager (one change at a time, culprit search) whose release step
//                   is the factory's; the project must be registered there (needs Noam's yes)
//   none            stop at "checked and joined"
const path = require('path');
const { Dispatcher } = require('./dispatcher');
const { Checker } = require('./checker');
const { releaseAndWatch } = require('./release');
const { writeHeaders } = require('../../lib/write-key');

class Factory {
    // mode: the project's switch (mode.js): a fixed 'off' | 'shadow' | 'enforce', or a function of the project; read from
    // the hub by default before every step. Only enforce plans, builds, checks, joins or releases anything.
    constructor({ store, project, repo, settings, builder, checker, release = 'none', buildManagerUrl = 'http://127.0.0.1:6010', backoffSeconds, mode }) {
        require('./review-gate').requireManualReview({ project, repo, settings });
        Object.assign(this, { store, project, repo: path.resolve(repo), settings, release, buildManagerUrl, mode });
        // As a gate, a task that waits longer than limits.maxWaitMinutes (default 30) for the factory goes back to its agent.
        this.dispatcher = new Dispatcher({ store, project, repo, settings, ...(builder ? { builder } : {}), ...(backoffSeconds !== undefined ? { backoffSeconds } : {}),
            maxWaitMinutes: settings.limits?.maxWaitMinutes || 30 });
        this.checker = new Checker({ store, project, repo, settings, ...(checker ? { checker } : {}) });
        this.pending = [];
        this.checker.onJoined = ({ run, sha }) => this.pending.push({ run, sha });
    }
    db() { return this.store.db; }
    async readMode() {
        if (typeof this.mode === 'string') return { mode: this.mode, source: 'given' };
        return (this.mode || (p => require('./mode').readMode(p)))(this.project);
    }
    async step() {
        // Shadow or off (Noam 09.12): agents build and release themselves; the factory touches nothing of this project.
        const m = await this.readMode();
        if (m.mode !== 'enforce') return { started: [], decided: [], released: [], idle: `${m.mode} (${m.source})` };
        // Never on a missing folder or a repo someone else owns (guard.js): nothing is planned, built, checked or joined.
        const stop = require('./guard').blocked(this.store, { project: this.project, repo: this.repo });
        if (stop) return { started: [], decided: [], released: [], blocked: stop.why };
        // Design step: ready screen tasks get mockups, then wait for Noam's pick (the dispatcher holds them).
        const roles = require('./roles');
        const { loadContract } = require('./contract');
        for (const t of this.dispatcher.plan.ready()) {
            const c = loadContract(this.store, this.project, t.id);
            if (c && roles.designState(this.store, this.project, t.id, c) === 'waiting'
                && !this.db().prepare("SELECT 1 FROM questions WHERE project=? AND task=? AND kind='design'").get(this.project, t.id)) {
                roles.runDesigner(this.store, { project: this.project, repo: this.repo, settings: this.settings, task: t.id, contract: c, brief: this.dispatcher.brief(t.id, c) });
            }
        }
        const started = this.dispatcher.step();
        const decided = [];
        for (const run of this.db().prepare("SELECT * FROM runs WHERE project=? AND status='built' ORDER BY id").all(this.project)) {
            const v = this.checker.check(run.id);
            decided.push({ task: run.task, ...v });
            if (v.result === 'passed') this.checker.join(run.id);
            if (v.result === 'passed' || v.result === 'rejected') this.checker.retire(run.id);
        }
        // Owner-approved changes waiting to join.
        for (const run of this.db().prepare("SELECT r.* FROM runs r WHERE r.project=? AND r.status='checked'").all(this.project)) {
            try { this.checker.join(run.id); this.checker.retire(run.id); } catch { /* still waiting for Noam */ }
        }
        const released = [];
        while (this.pending.length) {
            const { sha } = this.pending.shift();
            const newest = this.pending.length ? null : sha; // only the newest joined change needs releasing
            if (!newest) continue;
            if (this.release === 'direct') {
                const r = await releaseAndWatch({ store: this.store, project: this.project, repo: this.repo, settings: this.settings, sha });
                released.push({ sha, ...r });
                // Not released and nothing will try again by itself: a question for the hub, never silence (9.12.2026).
                if (r.result === 'busy' || r.result === 'blocked') this.store.ask(this.project, '', `release-${r.result}:${sha.slice(0, 8)}`, `${this.project}: joined change ${sha.slice(0, 8)} was not released (${r.result}: ${String(r.detail).slice(0, 200)}). Release it again?`, { safety: true });
            }
            else if (this.release === 'build-manager') {
                const r = await fetch(`${this.buildManagerUrl}/api/builds`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...writeHeaders() },
                    body: JSON.stringify({ project: this.project, sha, agent: 'watchpost-factory', title: 'factory change' }) });
                released.push({ sha, result: r.ok ? 'submitted' : `submit failed (${r.status})` });
                if (!r.ok) this.store.ask(this.project, '', `release-submit:${sha.slice(0, 8)}`, `${this.project}: joined change ${sha.slice(0, 8)} could not be handed to the build manager (${r.status}). Submit it again?`, { safety: true });
                this.store.event(this.project, '', 'submitted', `${sha.slice(0, 10)} to the build manager: ${r.status}`);
            }
        }
        this.closeIdeas();
        return { started, decided, released };
    }
    // An idea whose tasks are all done is done.
    closeIdeas() {
        const plan = this.dispatcher.plan.sync();
        for (const t of plan.engine.getTasks()) {
            if (!/^Idea: /.test(t.title) || t.status === 'done') continue;
            const deps = plan.engine.getTask(t.id).deps;
            if (deps.length && deps.every(d => plan.engine.getTask(d)?.status === 'done')) {
                plan.setStatus(t.id, 'done', `all its tasks are done: ${deps.join(', ')}`);
                this.store.event(this.project, t.id, 'idea-done', 'all its tasks are done');
            }
        }
    }
    // Busy while builders run, while work may start, or while a retry waits out its back-off.
    busy() { return this.dispatcher.running().length > 0 || this.dispatcher.pick().length > 0 || this.dispatcher.candidates({ ignoreBackoff: true }).length > 0; }
    async drain({ everyMs = 1000, maxMs = 60 * 60 * 1000 } = {}) {
        const until = Date.now() + maxMs;
        const log = [];
        for (;;) {
            log.push(await this.step());
            if (log[log.length - 1].blocked || log[log.length - 1].idle) return log;
            if (!this.busy() && !this.db().prepare("SELECT 1 FROM runs WHERE project=? AND status='built'").get(this.project)) return log;
            if (Date.now() > until) throw new Error('the factory did not finish in time');
            await new Promise(r => setTimeout(r, everyMs));
        }
    }
    close() { this.dispatcher.close(); this.checker.close(); }
}

module.exports = { Factory };
