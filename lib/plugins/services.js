'use strict';
// The narrow set of Watchpost services a plugin may use. Writes go back through Watchpost's own HTTP API
// (loopback), so a plugin gets exactly the same rules and gates as the board: it cannot write around them.
const fs = require('fs');
const { internalHeaders } = require('../../modules/factory/noam-writer');

function loopback(baseUrl) {
    return async function call(method, url, body) {
        const res = await fetch(baseUrl + url, {
            method,
            headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...internalHeaders() },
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

function createServices({ baseUrl, readProjects, planPathForProject, getEngineForPlan, dbFirstRoot = () => null, factoryHome, acceptWriter = () => {} }) {
    const call = loopback(baseUrl);
    const findProject = name => (readProjects().projects || []).find(p => p.name === name) || null;
    const q = name => `project=${encodeURIComponent(name)}`;
    return {
        projects: () => (readProjects().projects || []).map(p => ({ name: p.name, root: p.root, archived: !!p.archived, planDoor: !!p.planDoor })),
        factoryHome,
        acceptWriter, // (token -> name or null): whose token may write, beside the keys (modules/write-guard.js)
        tasks: {
            list: async name => (await call('GET', `/api/tasks/list?${q(name)}`)).tasks || [],
            // The project's task engine: undefined = no such project, null = none Watchpost can use.
            engine: name => {
                const project = findProject(name);
                if (!project) return undefined;
                try { return getEngineForPlan(planPathForProject(project), project)?.engine || null; } catch { return null; }
            },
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
        readText: file => { try { return { text: fs.readFileSync(file, 'utf8'), mtime: fs.statSync(file).mtime.toISOString() }; } catch { return null; } },
    };
}

module.exports = { createServices, loopback };
