'use strict';
// The factory reads and writes tasks only through the project's plan file (stage 0: one truth).
// A private task-engine view in the factory home is rebuilt from the file whenever it changes.
const fs = require('fs');
const path = require('path');
const { createEngine } = require('../task-engine');

class Plan {
    constructor(planFile, dbFile) {
        this.file = path.resolve(planFile);
        this.engine = createEngine();
        fs.mkdirSync(path.dirname(dbFile), { recursive: true });
        this.engine.initDb(dbFile);
        this.mtime = null;
    }
    sync() {
        const m = fs.statSync(this.file).mtimeMs;
        if (m !== this.mtime) { this.engine.syncFromMarkdown(this.file); this.mtime = fs.statSync(this.file).mtimeMs; }
        return this;
    }
    ready() { return this.sync().engine.getReady(); }
    task(id) { return this.sync().engine.getTask(id); }
    // status: planned | in_progress | review | done | paused
    setStatus(id, status) {
        this.engine.writeBackStatus(this.file, id, status);
        this.mtime = null;
        return this.task(id)?.status;
    }
    // The task's section in the plan file, for the builder's brief.
    section(id) {
        const text = fs.readFileSync(this.file, 'utf8');
        const start = text.search(new RegExp(`^###\\s+(~~)?${id}(~~)?:`, 'm'));
        if (start < 0) return '';
        const rest = text.slice(start + 4);
        const end = rest.search(/^#{1,3}\s/m);
        return text.slice(start, end < 0 ? undefined : start + 4 + end).trim();
    }
    close() { this.engine.closeDb(); }
}

module.exports = { Plan };
