import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXPIRY_MARGIN_SECONDS, EXPIRY_WAIT_BUDGET_MS, EXPIRY_WORK_ALLOWANCE_MS } from './expiryWait.js';

// #9283: the budget of the four tests that wait out a DB-clock expiry is derived from the expiry margin, in one place.
// Each file and how many tests pass the budget as their timeout (#9533: the argument, not only the import).
const USERS: ReadonlyArray<readonly [string, number]> = [
  ['src/modules/platform/api/grantSigningCeremony3649.test.ts', 2],
  ['src/modules/platform/test/integration/grantActivation3649.test.ts', 1],
  ['src/modules/platform/api/graphql/schema/resolvers.secretAutoDelete4001.test.ts', 1],
  ['src/modules/platform/api/grantSelectionSigning5001.test.ts', 1],
];

describe('#9283 one shared expiry-wait budget', () => {
  it('is the margin plus the named allowance, so a larger margin moves the budget with it', () => {
    expect(EXPIRY_WAIT_BUDGET_MS).toBe(EXPIRY_MARGIN_SECONDS * 1000 + EXPIRY_WORK_ALLOWANCE_MS);
  });

  it.each(USERS)('%s imports the budget and the margin, declares neither, and passes the budget as the timeout of %i test(s)', (file, timeouts) => {
    const src = readFileSync(file, 'utf8');
    expect(src).toMatch(/import \{[^}]*\bEXPIRY_WAIT_BUDGET_MS\b[^}]*\} from '[./]*\/?[^']*shared\/test\/expiryWait\.js'/);
    expect(src).not.toMatch(/const\s+EXPIRY_WAIT_BUDGET_MS\s*=/);
    expect(src).toMatch(/EXPIRY_MARGIN_SECONDS/);
    // The setup's expiry is the margin, not a second copy of the 4.
    expect(src).not.toMatch(/interval '4 seconds'|dbNowPlus\('4 seconds'\)|dbDeadline\(4\)/);
    // Dropping the argument would leave the test on the default 5 s, the flake #9239 removed.
    expect(src.match(/\}, EXPIRY_WAIT_BUDGET_MS\);/g) ?? []).toHaveLength(timeouts);
  });
});
