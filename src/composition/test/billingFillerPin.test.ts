/**
 * hadron-server#6897, PR 3d: a filler belongs to the module that PROVIDES it. What `billing` provides to `shared`'s
 * cleanup register, `auth` and `core` is filled in `src/modules/billing/test/fill.ts`, not in the composition's
 * `fillAboveCore.ts`.
 *
 * The slot pins read the registers' own state (`providers()`), and each fills on its own cleared registers, so none
 * depends on the setup file having run. Two pins read source text, because they are about where a file puts a call or an
 * import; they strip comments first.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { clearRegisters, codeWithoutComments, filledSlots, type FillerRegister } from '../../shared/test/fillerPins.js';
import { fillBillingForTests } from '../../modules/billing/test/fill.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

const BILLING_SLOTS = ['shared/test.stateToForget', 'auth.ownerLedgerSnapshotFresh', 'auth.detachOwnerFromLedger', 'core.embeddingSpent'] as const;
const REGISTERS: readonly FillerRegister[] = [testCleanupNeeds, authNeeds, coreNeeds];

let restore: (() => void) | null = null;
afterEach(() => {
  // Cleared before it runs, so a restore that throws is not run a second time by the next test's afterEach.
  const run = restore;
  restore = null;
  run?.();
});

describe('billing registers its own test fillers (#6897)', () => {
  const setupCode = codeWithoutComments(readSource('./fillAboveCore.ts'));
  const fillFileCode = codeWithoutComments(readSource('../../modules/billing/test/fill.ts'));

  it('billing fills exactly its 4 slots, under its own name, and nothing else', () => {
    restore = clearRegisters(REGISTERS);
    fillBillingForTests();
    const filled = filledSlots(REGISTERS);
    expect(filled.map((f) => f.at).sort()).toEqual([...BILLING_SLOTS].sort());
    for (const f of filled) expect(f.providers, f.at).toEqual(['billing']);
  });

  it('a second fill changes nothing (a provider filling its own slot again replaces its function)', () => {
    restore = clearRegisters(REGISTERS);
    fillBillingForTests();
    const once = JSON.stringify(filledSlots(REGISTERS));
    fillBillingForTests();
    expect(JSON.stringify(filledSlots(REGISTERS))).toBe(once);
  });

  it("fillAboveCore.ts fills none of billing's own slots, and calls billing's filler after team's", () => {
    // Any `<name>.provide(<slot>, 'billing', ...)`, whatever the register is called.
    expect(setupCode).not.toMatch(/\.provide\(\s*['"][A-Za-z]+['"]\s*,\s*['"]billing['"]/);
    const t = setupCode.indexOf('fillTeamForTests();');
    const b = setupCode.indexOf('fillBillingForTests();');
    expect(t).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(t);
  });

  it('billing/test/fill.ts imports no module above platform, on any line of any import form', () => {
    const abovePlatform = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(proj|team|chatbot|analytics|fed|tools\/gh|composition)\//g;
    expect(fillFileCode.match(abovePlatform) ?? []).toEqual([]);
  });
});
