import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const start = html.indexOf('function applyFilter(items)');
const code = html.slice(start, html.indexOf('function render()', start));
describe('everyday project selection', () => {
  it('omits archived duplicates and templates, retaining an explicitly active archive', () => {
    const context = vm.createContext({ filter: '', showArchived: { checked: false }, planOnly: { checked: false }, isActiveProject: p => p.name === 'selected archive' });
    vm.runInContext(code, context);
    const result = context.applyFilter([{ name: 'normal' }, { name: 'duplicate', archived: true }, { name: 'selected archive', archived: true }]);
    expect(result.map(p => p.name)).toEqual(['normal', 'selected archive']);
  });
  it('reveals archived projects on request and keeps search filtering', () => {
    const context = vm.createContext({ filter: 'old', showArchived: { checked: true }, planOnly: { checked: false }, isActiveProject: () => false });
    vm.runInContext(code, context);
    expect(context.applyFilter([{ name: 'old', archived: true }, { name: 'new' }]).map(p => p.name)).toEqual(['old']);
  });
  it('with the plan-only pill on, keeps only projects whose MASTER_PLAN.md exists', () => {
    const context = vm.createContext({ filter: '', showArchived: { checked: false }, planOnly: { checked: true }, isActiveProject: () => false });
    vm.runInContext(code, context);
    const items = [{ name: 'plan', masterPlan: 'MASTER_PLAN.md' }, { name: 'missing', masterPlan: 'MASTER_PLAN.md', planExists: false }, { name: 'none' }];
    expect(context.applyFilter(items).map(p => p.name)).toEqual(['plan']);
  });
});
