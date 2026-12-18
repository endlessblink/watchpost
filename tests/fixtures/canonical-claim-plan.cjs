const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
function createCanonicalPlan(root) {
    fs.mkdirSync(root, { recursive: true });
    const dbPath = path.join(root, 'canonical.sqlite'), planPath = path.join(root, 'MASTER_PLAN.md');
    const tasks = [
        { id: 'REC.1', status: 'Planned', title: 'Recover ownership', deps: '-' },
        { id: 'REC.2', status: 'Done', title: 'Already done', deps: '-' },
        { id: 'REC.3', status: 'Superseded', title: 'Replaced work', deps: '-' },
        { id: 'REC.4', status: 'Planned', title: 'Still blocked', deps: 'REC.3' },
        { id: 'REC.5', status: 'Working', title: 'Historical ongoing work', deps: '-' },
    ];
    const db = new Database(dbPath);
    db.exec(`CREATE TABLE plan_meta(singleton INTEGER PRIMARY KEY, generation INTEGER);
        CREATE TABLE plan_generations(generation INTEGER PRIMARY KEY, master_bytes TEXT, master_sha256 TEXT);
        CREATE TABLE plan_authority(task_id TEXT PRIMARY KEY, active INTEGER, row_revision INTEGER, scope_revision INTEGER, scope_sha256 TEXT);
        CREATE TABLE plan_operations(task_id TEXT, operation_id TEXT, result_json TEXT, generation INTEGER);`);
    let generation = 0;
    function publish() {
        generation += 1;
        const markdown = '# Canonical fixture\n' + tasks.map(t => `| ${t.id.replace('.', '-')} | Recovery | ${t.title} | ${t.status} | P1 | ${t.deps} | ${t.id} |`).join('\n') + '\n';
        db.transaction(() => {
            db.prepare('INSERT OR REPLACE INTO plan_meta VALUES (1,?)').run(generation);
            db.prepare('INSERT INTO plan_generations VALUES (?,?,?)').run(generation, markdown, createHash('sha256').update(markdown).digest('hex'));
            for (const t of tasks) db.prepare('INSERT OR REPLACE INTO plan_authority VALUES (?,1,?,?,?)').run(t.id, generation, t.revision || 1, createHash('sha256').update(t.title).digest('hex'));
        })();
        fs.writeFileSync(planPath, markdown);
    }
    publish();
    return { dbPath, planPath, tasks, db, publish, close: () => db.close() };
}
module.exports = { createCanonicalPlan };
