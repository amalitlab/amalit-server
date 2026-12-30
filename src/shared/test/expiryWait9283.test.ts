import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXPIRY_MARGIN_SECONDS, EXPIRY_WAIT_BUDGET_MS, EXPIRY_WORK_ALLOWANCE_MS } from './expiryWait.js';

// #9283: the budget of the four tests that wait out a DB-clock expiry is derived from the expiry margin, in one place.
const USERS = [
  'src/modules/platform/api/grantSigningCeremony3649.test.ts',
  'src/modules/platform/test/integration/grantActivation3649.test.ts',
  'src/modules/platform/api/graphql/schema/resolvers.secretAutoDelete4001.test.ts',
];

describe('#9283 one shared expiry-wait budget', () => {
  it('is the margin plus the named allowance, so a larger margin moves the budget with it', () => {
    expect(EXPIRY_WAIT_BUDGET_MS).toBe(EXPIRY_MARGIN_SECONDS * 1000 + EXPIRY_WORK_ALLOWANCE_MS);
  });

  it.each(USERS)('%s imports the budget and the margin and declares neither', (file) => {
    const src = readFileSync(file, 'utf8');
    expect(src).toMatch(/import \{[^}]*\bEXPIRY_WAIT_BUDGET_MS\b[^}]*\} from '[./]*\/?[^']*shared\/test\/expiryWait\.js'/);
    expect(src).not.toMatch(/const\s+EXPIRY_WAIT_BUDGET_MS\s*=/);
    expect(src).toMatch(/EXPIRY_MARGIN_SECONDS/);
    // The setup's expiry is the margin, not a second copy of the 4.
    expect(src).not.toMatch(/interval '4 seconds'|dbNowPlus\('4 seconds'\)|dbDeadline\(4\)/);
  });
});
