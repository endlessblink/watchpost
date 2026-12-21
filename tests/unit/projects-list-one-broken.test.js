// Noam 21.12.2026: "לא ברור איך זה נשבר, תדאג שיש ריגרסיה". The hub's Projects page was empty because one
// project (imaginebox, whose task tool exists only on the PC) threw while loading, and that failed the whole list.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const apiPath = require.resolve('../../controlroom/api.js');
const apiRequire = createRequire(apiPath);

function projectsList() {
    const projects = [
        { name: 'imaginebox', root: '/missing', masterPlan: '/missing/MASTER_PLAN.md', planDoor: true, planCategory: 'imagine-box' },
        { name: 'ordinary', root: '/ordinary', masterPlan: '/ordinary/MASTER_PLAN.md' },
    ];
    const fakeFs = { ...fs, mkdirSync() {}, writeFileSync() {}, existsSync: () => false,
        readFileSync(file) {
            if (file.endsWith('/projects.json')) return JSON.stringify(projects);
            if (file === '/ordinary/MASTER_PLAN.md') return '| TASK-100 | Ordinary work | P1 | IN PROGRESS |';
            throw new Error('Missing fixture: ' + file);
        },
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(apiPath, 'utf8'), { module, exports: module.exports, process,
        require(id) {
            if (id === 'fs') return fakeFs;
            // The plan tool is not on this machine, exactly as on the hub.
            if (id === '../modules/plan-door-engine') return { createPlanDoorEngine: () => { throw new Error('Command failed: plan_tracker.py list'); } };
            return apiRequire(id);
        },
    }, { filename: apiPath });
    const handlers = new Map();
    module.exports({ get: (route, ...callbacks) => handlers.set(route, callbacks.at(-1)), post() {}, delete() {}, put() {}, patch() {} }, {});
    let result;
    handlers.get('/api/projects/enriched')({ query: {}, params: {} }, { json(payload) { result = payload; }, status() { return this; } });
    return result;
}

describe('the projects list when one project cannot load', () => {
    it('still lists every project, and marks only the broken one', () => {
        const list = projectsList();
        expect(list.map(p => p.name)).toEqual(['imaginebox', 'ordinary']);
        expect(list.find(p => p.name === 'ordinary').taskStats).toMatchObject({ total: 1, inProgress: 1 });
        const broken = list.find(p => p.name === 'imaginebox');
        expect(broken.taskError).toMatch(/plan_tracker/);
        expect(broken.taskStats).toMatchObject({ total: 0 });
    });
});
