// The hub's backup (deploy/vps/backup.sh), run for real on databases made here: the factory state and the cloud agents' board.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const Database = createRequire(import.meta.url)('better-sqlite3');
const ROOT = path.resolve(import.meta.dirname, '../..');
let T, factory;
const make = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file); db.exec('create table t(v)'); db.prepare('insert into t values (?)').run(value); db.close();
};
const value = (file) => { const db = new Database(file, { readonly: true }); try { return db.prepare('select v from t').get().v; } finally { db.close(); } };
const all = () => fs.readdirSync(path.join(T, 'backups')).sort();
const run = (more = {}) => {
    const r = spawnSync('sh', [path.join(ROOT, 'deploy/vps/backup.sh')], { encoding: 'utf8', env: { ...process.env, PATH: `${T}/bin:${process.env.PATH}`,
        WATCHPOST_FACTORY_HOME: factory, WATCHPOST_BACKUP_DIR: path.join(T, 'backups'), WATCHPOST_ROOT_DIR: path.join(T, 'srv'), WATCHPOST_ROOM_MB: '1', ...more } });
    return { code: r.status, out: r.stdout + r.stderr };
};
const backup = () => {
    const r = run();
    if (r.code !== 0) throw new Error(r.out);
    return r.out.trim().split(' ').pop();
};
const stub = (name, body) => { fs.mkdirSync(path.join(T, 'bin'), { recursive: true }); fs.writeFileSync(path.join(T, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 }); };
const live = (sha) => { fs.rmSync(path.join(T, 'srv/current'), { force: true }); fs.symlinkSync(path.join(T, 'srv/releases', sha), path.join(T, 'srv/current')); };
const old = (dir, days) => { const t = Date.now() / 1000 - days * 86400; fs.utimesSync(dir, t, t); };

beforeEach(() => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-backup-')); factory = path.join(T, 'factory');
    fs.mkdirSync(path.join(T, 'srv/node/bin'), { recursive: true });
    for (const v of ['aaa', 'bbb']) fs.mkdirSync(path.join(T, 'srv/releases', v), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(T, 'srv/node/bin/node'));
    for (const v of ['aaa', 'bbb']) fs.symlinkSync(path.dirname(path.dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), path.join(T, 'srv/releases', v, 'node_modules'));
    live('aaa');
    make(path.join(factory, 'factory.sqlite'), 'queue');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

describe('hub backup', () => {
    it('copies the factory state and the cloud agents\' board, keys readable by their owner only', () => {
        make(path.join(factory, 'board/board.sqlite'), 'cloud task');
        for (const k of ['inbox-keys.json', 'board/board-keys.json']) fs.writeFileSync(path.join(factory, k), '{}', { mode: 0o600 });
        const dst = backup();
        expect(value(path.join(dst, 'factory.sqlite'))).toBe('queue');
        expect(value(path.join(dst, 'board/board.sqlite'))).toBe('cloud task');
        for (const k of ['inbox-keys.json', 'board/board-keys.json']) expect(fs.statSync(path.join(dst, k)).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.join(T, 'backups')).mode & 0o777).toBe(0o700);
    });

    it('works before the first board key exists', () => {
        const dst = backup();
        expect(value(path.join(dst, 'factory.sqlite'))).toBe('queue');
        expect(fs.existsSync(path.join(dst, 'board'))).toBe(false);
    });

    it('fails, so a release stops, when a board that exists cannot be copied', () => {
        fs.mkdirSync(path.join(factory, 'board')); fs.writeFileSync(path.join(factory, 'board/board.sqlite'), 'not a database, long enough to be read as one');
        expect(backup).toThrow();
    });

    it('takes the GitHub watcher\'s settings and place along, and says which version ran', () => {
        fs.writeFileSync(path.join(T, 'github-watch.json'), '{"owners":["x"]}'); fs.writeFileSync(path.join(factory, 'github-watch-state.json'), '{"lastRun":1}');
        const dst = backup();
        expect(fs.readFileSync(path.join(dst, 'github-watch.json'), 'utf8')).toBe('{"owners":["x"]}');
        expect(fs.readFileSync(path.join(dst, 'github-watch-state.json'), 'utf8')).toBe('{"lastRun":1}');
        expect(fs.readFileSync(path.join(dst, 'version'), 'utf8')).toBe('aaa\n');
    });

    it('a second backup on the same day leaves the first as it was', () => {
        const one = backup();
        const db = new Database(path.join(factory, 'factory.sqlite')); db.exec("update t set v = 'later'"); db.close();
        const two = backup();
        expect(two).not.toBe(one);
        expect([value(path.join(one, 'factory.sqlite')), value(path.join(two, 'factory.sqlite'))]).toEqual(['queue', 'later']);
        expect(all()).toHaveLength(2);
    });

    it('copies a database that is being written to, as one file', () => {
        const db = new Database(path.join(factory, 'factory.sqlite')); db.pragma('journal_mode = WAL'); db.exec("insert into t values ('in the wal')");
        const dst = backup(); db.close();
        const copy = new Database(path.join(dst, 'factory.sqlite'), { readonly: true });
        expect(copy.prepare('select count(*) n from t').get().n).toBe(2); copy.close();
        expect(fs.readdirSync(dst).sort()).toEqual(['factory.sqlite', 'version']);
    });

    // Every fault: exit 1, no half backup left behind, and an old backup that was due to go is still there.
    it.each([
        ['a damaged database', () => {
            const f = path.join(factory, 'factory.sqlite'), db = new Database(f);
            db.exec('create table big(x)'); const add = db.prepare('insert into big values (?)');
            db.transaction(() => { for (let i = 0; i < 200; i++) add.run('x'.repeat(1000)); })(); db.close();   // one save, not 200: on a busy disk they took the test's whole 30 s (25.12)
            const h = fs.openSync(f, 'r+'); fs.writeSync(h, Buffer.alloc(4096, 0xff), 0, 4096, 4096 * 6); fs.closeSync(h);
        }, /no good copy of factory\.sqlite/],
        ['no factory database', () => fs.rmSync(path.join(factory, 'factory.sqlite')), /no good copy of factory\.sqlite/],
        ['keys that do not open', () => fs.writeFileSync(path.join(factory, 'inbox-keys.json'), '{"a":'), /no good copy of inbox-keys\.json/],
        ['a watcher file that does not open', () => fs.writeFileSync(path.join(factory, 'github-watch-state.json'), ''), /no good copy of github-watch-state\.json/],
        ['a full disk', () => stub('df', 'printf "h\\nfs 9 9 1 9%% /\\n"'), /disk is too full: 1 MB free/],
        ['a disk that cannot be read', () => stub('df', 'exit 1'), /free disk space could not be read/],
        ['a copy that fails halfway', () => { fs.writeFileSync(path.join(factory, 'inbox-keys.json'), '{}'); stub('cp', 'exit 1'); }, /no good copy of inbox-keys\.json/],
    ])('fails and deletes nothing: %s', (_what, fault, says) => {
        const due = backup(); old(due, 30);
        fault();
        const r = run();
        expect(r.code).toBe(1);
        expect(r.out).toMatch(says);
        expect(all()).toEqual([path.basename(due)]);
    });

    it('deletes after 14 days, but never the newest backup of the version a release would go back to', () => {
        const oldest = backup(), before = backup();         // both of aaa
        live('bbb'); fs.writeFileSync(path.join(T, 'srv/previous'), path.join(T, 'srv/releases/aaa') + '\n');
        const later = backup(), young = backup();           // both of bbb
        for (const d of [oldest, before, later]) old(d, 30);
        old(young, 13);
        const made = fs.mkdirSync(path.join(T, 'backups/2026-01-01'), { recursive: true }); old(made, 30);   // from before "version" was kept
        const now = backup();
        expect(all()).toEqual([before, young, now].map((d) => path.basename(d)).sort());
    });

    it('never deletes the backup it just made, whatever its date says', () => {
        backup(); live('bbb'); fs.writeFileSync(path.join(T, 'srv/previous'), path.join(T, 'srv/releases/aaa') + '\n');
        stub('mv', `/bin/mv "$@" && touch -d '30 days ago' "\${@: -1}"`);
        const dst = backup();
        expect(all()).toContain(path.basename(dst));
    });
});
