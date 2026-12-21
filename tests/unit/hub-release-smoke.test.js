// Noam 21.12.2026: "מבחני ריגרסיה". A hub release only stays live when its main page has the icon rail and its
// Projects list has projects; otherwise deploy.sh goes back to the version before.
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';

const deploy = readFileSync(new URL('../../deploy/vps/deploy.sh', import.meta.url), 'utf8');

describe('hub release smoke check', () => {
  it('checks the icon rail and a non-empty projects list as part of healthy', () => {
    expect(deploy).toContain(`grep -q 'class="rail"'`);
    expect(deploy).toContain('/api/projects/enriched');
    expect(deploy).toMatch(/healthy\(\) \{[^\n]*looks_right/);
  });
});
