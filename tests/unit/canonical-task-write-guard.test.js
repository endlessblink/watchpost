import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import vm from 'node:vm';
const require = createRequire(import.meta.url);

function productionGate(bindings) {
    try { return require('../../modules/canonical-task-write-guard').createCanonicalTaskWriteGuard(bindings); }
    catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
        // Exercise the actual old middleware for the before-fix reproduction.
        const source = fs.readFileSync(new URL('../../server.js', import.meta.url), 'utf8');
        const start = source.indexOf("app.use(['/api/tasks', '/api/task', '/api/beads']");
        const end = source.indexOf('\n});', start) + 4;
        let gate;
        vm.runInNewContext(source.slice(start, end), { ...bindings, gateMessage: 'evidence required', app: { use: (_paths, fn) => { gate = fn; } } });
        return gate;
    }
}

function check(method, url, registered = true, canonicalPath = true) {
    let outcome = { status: 200 };
    const selected = registered ? { name: 'termfleet' } : null;
    const gate = productionGate({
        projectForRequest: () => selected,
        hasTermFleetPlan: p => p === selected && Boolean(selected),
        resolvePlanForRequest: () => 'canonical',
        isTermFleetPlanPath: p => canonicalPath && p === 'canonical',
    });
    const res = { status: code => { outcome.status = code; return res; }, json: value => { outcome.body = value; return res; } };
    gate({ method, originalUrl: url, query: {}, body: {} }, res, () => { outcome.next = true; });
    return outcome;
}

describe('canonical task ownership write boundary', () => {
    it.each(['/api/task/next', '/api/task/REC.1/claim', '/api/task/REC-1/lease'])('admits registered ownership operation %s', route => {
        expect(check('POST', route)).toEqual({ status: 200, next: true });
    });
    it.each(['/api/task/add', '/api/task/REC.1/status', '/api/task/REC.1/done', '/api/beads/close/REC.1',
        '/api/task/next/anything', '/api/task/REC.1/claim/anything', '/api/tasks/REC.1/claim'])('retains canonical refusal for %s', route => {
        expect(check('POST', route).status).toBe(409);
    });
    it('does not exempt a caller merely naming a canonical path', () => {
        expect(check('POST', '/api/task/REC.1/claim', false).status).toBe(409);
    });
    it('does not exempt a registered name resolving to a different project path', () => {
        expect(check('POST', '/api/task/REC.1/claim', true, false).status).toBe(409);
    });
    it('allows canonical reads without opening new write methods', () => {
        expect(check('GET', '/api/task/REC.1/lease').next).toBe(true);
        expect(check('DELETE', '/api/task/REC.1/claim').status).toBe(409);
    });
});
