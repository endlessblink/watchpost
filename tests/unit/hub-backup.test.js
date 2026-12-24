// The hub's backup (deploy/vps/backup.sh), run for real on databases made here: the factory state and the cloud agents' board.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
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
const backup = () => {
    execFileSync('sh', [path.join(ROOT, 'deploy/vps/backup.sh')], { env: { ...process.env, WATCHPOST_FACTORY_HOME: factory, WATCHPOST_BACKUP_DIR: path.join(T, 'backups'), WATCHPOST_ROOT_DIR: path.join(T, 'srv') } });
    return path.join(T, 'backups', fs.readdirSync(path.join(T, 'backups'))[0]);
};

beforeEach(() => {
    T = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-backup-')); factory = path.join(T, 'factory');
    fs.mkdirSync(path.join(T, 'srv/node/bin'), { recursive: true }); fs.mkdirSync(path.join(T, 'srv/current'));
    fs.symlinkSync(process.execPath, path.join(T, 'srv/node/bin/node'));
    fs.symlinkSync(path.dirname(path.dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), path.join(T, 'srv/current/node_modules'));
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
});
