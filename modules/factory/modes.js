'use strict';
// One switch per project for how much the factory does (Noam 09.12): off | shadow | enforce. Agents, the factory and
// release paths read it before building or releasing; unknown or unreachable means shadow. Every change is logged.
const MODES = ['off', 'shadow', 'enforce'];
const DEFAULT = 'shadow';
const NAME = /^[A-Za-z0-9._-]{1,64}$/;

class Modes {
    constructor(store, { clock = () => Date.now() } = {}) {
        Object.assign(this, { store, db: store.db, clock });
        this.db.exec(`CREATE TABLE IF NOT EXISTS project_modes (project TEXT PRIMARY KEY, mode TEXT NOT NULL, since TEXT NOT NULL, by TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS project_mode_changes (id INTEGER PRIMARY KEY, project TEXT NOT NULL, from_mode TEXT NOT NULL,
                to_mode TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, why TEXT NOT NULL DEFAULT '')`);
    }
    get(project) {
        if (!NAME.test(project || '')) throw Object.assign(new Error('project: a project name'), { code: 400 });
        return this.db.prepare('SELECT project, mode, since, by FROM project_modes WHERE project=?').get(project)
            || { project, mode: DEFAULT, since: null, by: 'default' };
    }
    // Known projects: any that has a mode, a request or factory activity.
    all() {
        // The inbox makes the requests table on its first use; on a new store it is not there yet.
        const inbox = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'").get();
        const names = this.db.prepare(`SELECT project FROM project_modes ${inbox ? 'UNION SELECT project FROM requests' : ''} UNION SELECT project FROM events ORDER BY project`).all()
            .map(r => r.project).filter(p => NAME.test(p) && p !== 'factory' && p !== 'selftest');
        return names.map(p => this.get(p));
    }
    set(project, mode, by, why = '') {
        if (!MODES.includes(mode)) throw Object.assign(new Error(`mode: ${MODES.join(', ')}`), { code: 400 });
        const was = this.get(project);
        if (was.mode === mode) return was;
        const at = new Date(this.clock()).toISOString();
        this.db.prepare('INSERT INTO project_modes(project,mode,since,by) VALUES(?,?,?,?) ON CONFLICT(project) DO UPDATE SET mode=excluded.mode, since=excluded.since, by=excluded.by').run(project, mode, at, by);
        this.db.prepare('INSERT INTO project_mode_changes(project,from_mode,to_mode,at,by,why) VALUES(?,?,?,?,?,?)').run(project, was.mode, mode, at, by, String(why).slice(0, 300));
        this.store.event(project, '', 'mode', `${was.mode} -> ${mode} by ${by}${why ? ': ' + why : ''}`);
        return this.get(project);
    }
    changes(project, limit = 20) {
        return this.db.prepare('SELECT * FROM project_mode_changes WHERE (? IS NULL OR project=?) ORDER BY id DESC LIMIT ?').all(project || null, project || null, limit);
    }
}

module.exports = { Modes, MODES, DEFAULT };
