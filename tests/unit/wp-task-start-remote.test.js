import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { slugOf, chooseRemote, startRemote, startLine } = require('../../lib/start-remote.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-start-'));
const config = {
  repos: {
    'endlessblink/termfleet': { check: 'x' },
    'endlessblink/termfleet-private': { check: 'x', live: { git: tmp, project: tmp } },
  },
};
const remotes = {
  origin: 'https://github.com/endlessblink/termfleet.git',
  private: 'https://github.com/endlessblink/termfleet-private.git',
};

describe('wp-task start line remote (19.12)', () => {
  it('reads GitHub slugs from https and ssh urls', () => {
    expect(slugOf('https://github.com/endlessblink/termfleet-private.git')).toBe('endlessblink/termfleet-private');
    expect(slugOf('git@github.com:EndlessBlink/Watchpost')).toBe('endlessblink/watchpost');
    expect(slugOf('/some/local/path')).toBe(null);
  });

  it('uses the remote of the repo repos.json names for this folder, not origin', () => {
    expect(chooseRemote(tmp, config, remotes)).toBe('private');
    const line = startLine(tmp, '/w/x', 'b/x', { config, remotes, hasHead: false });
    expect(line).toBe(`git -C ${tmp} fetch -q private && git -C ${tmp} worktree add /w/x -b b/x private/main`);
    expect(line).not.toMatch(/origin/);
  });

  it('uses <remote>/HEAD when the remote has one', () => {
    expect(startRemote(tmp, { config, remotes, hasHead: true }).base).toBe('private/HEAD');
  });

  it('falls back to origin/HEAD when nothing is configured', () => {
    expect(startRemote(tmp, { config: null, remotes, hasHead: false })).toEqual({ remote: 'origin', base: 'origin/HEAD' });
    expect(startRemote('/elsewhere', { config: { repos: { 'a/b': {} } }, remotes: { origin: 'https://github.com/c/d' }, hasHead: false }).remote).toBe('origin');
  });

  it('picks the single listed remote when no live path matches', () => {
    const cfg = { repos: { 'endlessblink/watchpost': {} } };
    expect(chooseRemote('/elsewhere', cfg, { up: 'https://github.com/endlessblink/watchpost.git', origin: 'https://github.com/x/y' })).toBe('up');
  });

  it('wp-task prints the start line from start-remote, not a fixed origin', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../bin/wp-task'), 'utf8');
    expect(src).toMatch(/start-remote"\)\.startLine\(/);
    expect(src).not.toMatch(/fetch -q origin/);
  });
});
