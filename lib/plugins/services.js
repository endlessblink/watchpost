'use strict';
// The narrow set of Watchpost services a plugin may use. Writes go back through Watchpost's own HTTP API
// (loopback), so a plugin gets exactly the same rules and gates as the board: it cannot write around them.
const fs = require('fs');

function loopback(baseUrl) {
    return async function call(method, url, body) {
        const res = await fetch(baseUrl + url, {
            method,
            headers: body ? { 'content-type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined,
        });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok) {
            const err = new Error((data && data.error) || `Watchpost answered ${res.status}`);
            err.status = res.status; err.code = data && data.code;
            throw err;
        }
        return data;
    };
}

function createServices({ baseUrl, readProjects, planPathForProject, getEngineForPlan, dbFirstRoot = () => null, factoryHome }) {
    const call = loopback(baseUrl);
    const withStore = fn => {
        const { Store } = require('../../modules/factory/store');
        const store = new Store(factoryHome);
        try { return fn(store); } finally { store.close(); }
    };
    const findProject = name => (readProjects().projects || []).find(p => p.name === name) || null;
    const q = name => `project=${encodeURIComponent(name)}`;
    return {
        projects: () => (readProjects().projects || []).map(p => ({ name: p.name, root: p.root, archived: !!p.archived })),
        tasks: {
            list: async name => (await call('GET', `/api/tasks/list?${q(name)}`)).tasks || [],
            setStatus: (name, id, status, why) => call('POST', `/api/task/${encodeURIComponent(id)}/status?${q(name)}`, { status, why }),
            // Comments are written to the project's board record when it has one (markdown-plan projects).
            comment: (name, id, text) => {
                const project = findProject(name);
                if (!project) throw new Error('no such project');
                const plan = planPathForProject(project);
                if (dbFirstRoot(plan)) return { stored: 'plugin-only' };
                const entry = getEngineForPlan(plan, project);
                if (!entry || !entry.engine || typeof entry.engine.addComment !== 'function') return { stored: 'plugin-only' };
                entry.engine.addComment(id, text);
                return { stored: 'board' };
            },
        },
        factory: {
            board: () => call('GET', '/api/factory/board'),
            floor: () => call('GET', '/api/factory/floor'),
            answer: (id, answer) => call('POST', `/api/factory/questions/${encodeURIComponent(id)}`, { answer }),
        },
        // Factory reads/writes that have no HTTP door of their own (decisions list for the phone).
        factoryStore: {
            question: id => withStore(store => store.db.prepare('SELECT * FROM questions WHERE id=?').get(Number(id)) || null),
            needsNoam: () => withStore(store => new (require('../../modules/factory/inbox').Inbox)(store).list({ status: 'needs-noam', limit: 100 })),
            request: id => withStore(store => new (require('../../modules/factory/inbox').Inbox)(store).get(id)),
            answerRequest: (id, answer, by) => withStore(store => new (require('../../modules/factory/inbox').Inbox)(store).answer(id, answer, by)),
            keyName: key => { try { return require('../../modules/factory/inbox').whoIs(require('../../modules/factory/store').factoryHome(factoryHome), key); } catch { return null; } },
        },
        readText: file => { try { return { text: fs.readFileSync(file, 'utf8'), mtime: fs.statSync(file).mtime.toISOString() }; } catch { return null; } },
    };
}

module.exports = { createServices, loopback };
