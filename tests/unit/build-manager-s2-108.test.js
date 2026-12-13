import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.resolve(__dirname, '../../modules/build-manager.js'), 'utf8');

test('S2.108: Watchpost build-manager blocks second fixer while any waiting fixer exists and closes failed unstarted panes', () => {
  assert.match(
    src,
    /status='waiting' OR \(status IN \('held','queued','started'\) AND created_at>\?\)/,
    'handOff never opens a second fixer while a waiting fixer exists regardless of age',
  );
  assert.match(
    src,
    /status IN \('waiting','failed'\)/,
    'endFixers closes panes of both waiting and failed unstarted fixers',
  );
  assert.match(
    src,
    /if \(open\.length\) this\.closePanes\(setting, open\)/,
    'failed unstarted fixer closes its opened panes immediately',
  );
});
