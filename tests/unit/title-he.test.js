import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const express = require('express');
const { mountTitleHe, readTitles } = require('../../modules/title-he.js');
const { add } = require('../../bin/wp-title-he');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'title-he-'));
const file = path.join(dir, 'title-he.json');
const servers = [];
afterAll(() => servers.forEach((s) => s.close()));

describe('Hebrew title cache (19.12)', () => {
  it('add keeps only short Hebrew titles under hash keys, and the route serves them', async () => {
    process.env.WATCHPOST_TITLE_HE = file;
    const input = path.join(dir, 'in.json');
    fs.writeFileSync(input, JSON.stringify({ 'abcdef01': 'ניקוי השרת', 'nothash': 'שם', 'abcdef02': 'English only', 'abcdef03': 'מילה '.repeat(20) }));
    expect(add(input)).toEqual({ added: 1, total: 1 });
    expect(readTitles(file)).toEqual({ abcdef01: 'ניקוי השרת' });
    const app = express();
    mountTitleHe(app, { env: { WATCHPOST_TITLE_HE: file } });
    const srv = http.createServer(app); servers.push(srv);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/title-he`);
    expect(await r.json()).toEqual({ titles: { abcdef01: 'ניקוי השרת' }, count: 1 });
  });

  it('a missing or broken cache reads as empty', () => {
    expect(readTitles(path.join(dir, 'none.json'))).toEqual({});
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(readTitles(path.join(dir, 'bad.json'))).toEqual({});
  });
});
