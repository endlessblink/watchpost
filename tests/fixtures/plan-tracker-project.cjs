// A project whose repo owns its plan through an evidence-gated tracker (`planDoor` in projects.json, like ImagineBox).
// The tracker here answers `list` as the real one does and fails on any other command, so a write attempt is seen.
const fs = require('node:fs');
const path = require('node:path');

const TRACKER = `import pathlib, sys
root = pathlib.Path(__file__).resolve().parent.parent
if sys.argv[1:] != ["list"]:
    (root / "tracker-write-attempt").write_text(" ".join(sys.argv[1:]))
    sys.exit(9)
print((root / ".plan" / "state.json").read_text())
`;

function createTrackerProject(root) {
    const statePath = path.join(root, '.plan', 'state.json'), planPath = path.join(root, 'MASTER_PLAN.md');
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tools', 'plan_tracker.py'), TRACKER);
    const task = (title, status, category = 'product', dependencies = []) => ({ title, status, category, dependencies, priority: 'P1' });
    const state = { revision: 1, evidence: {}, tasks: {
        'FEATURE-1': task('Free work', 'PLANNED'),
        'FEATURE-2': task('Finished work', 'DONE'),
        'FEATURE-3': task('Dropped work', 'DROPPED'),
        'FEATURE-4': task('Waits for dropped work', 'PLANNED', 'product', ['FEATURE-3']),
        'FEATURE-5': task('Work already under way', 'IN PROGRESS'),
        'FEATURE-6': task('Follows work of the other project', 'PLANNED', 'product', ['TASK-7']),
        'TASK-7': task('Done in the other project', 'DONE', 'film'),
        'TASK-8': task('Work of the other project', 'PLANNED', 'film'),
    } };
    const publish = () => {
        fs.writeFileSync(statePath, JSON.stringify(state));
        fs.writeFileSync(planPath, `<!-- Generated. Revision: ${state.revision} -->\n| ID | Status |\n|---|---|\n`
            + Object.entries(state.tasks).map(([id, t]) => `| ${id} | ${t.status} |`).join('\n') + '\n');
    };
    publish();
    const plan = () => [statePath, planPath].map(f => fs.readFileSync(f, 'utf8'));
    return { planPath, state, publish, plan, wrote: () => fs.existsSync(path.join(root, 'tracker-write-attempt')) };
}

module.exports = { createTrackerProject };
