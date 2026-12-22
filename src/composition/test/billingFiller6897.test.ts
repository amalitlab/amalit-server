/**
 * hadron-server#6897, PR 3d: a filler belongs to the module that PROVIDES it. What `billing` provides to `shared`'s
 * cleanup register, `auth` and `core` is filled in `src/modules/billing/test/fill.ts`, not in the composition's
 * `fillAboveCore.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { fillBillingForTests } from '../../modules/billing/test/fill.js';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const BILLING_SLOTS = {
  cleanup: ['stateToForget'],
  auth: ['ownerLedgerSnapshotFresh', 'detachOwnerFromLedger'],
  core: ['embeddingSpent'],
} as const;
type Register = { providers(): Record<string, string[]>; clearForTests(): () => void };
const REGISTERS: Record<keyof typeof BILLING_SLOTS, Register> = {
  cleanup: testCleanupNeeds as unknown as Register,
  auth: authNeeds as unknown as Register,
  core: coreNeeds as unknown as Register,
};

let restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});

const filledBy = (): Array<[string, string, string[]]> =>
  Object.entries(REGISTERS).flatMap(([name, r]) =>
    Object.entries(r.providers()).filter(([, p]) => p.length > 0).map(([slot, p]): [string, string, string[]] => [name, slot, p]));

describe('billing registers its own test fillers (#6897)', () => {
  const above = read('src/composition/test/fillAboveCore.ts');
  const own = read('src/modules/billing/test/fill.ts');

  it('billing fills exactly its 4 slots, under its own name, and nothing else', () => {
    restores.push(...Object.values(REGISTERS).map((r) => r.clearForTests()));
    fillBillingForTests();
    const expected = Object.entries(BILLING_SLOTS).flatMap(([r, slots]) => slots.map((s) => [r, s]));
    expect(expected).toHaveLength(4);
    expect(filledBy().map(([r, s]) => [r, s]).sort()).toEqual(expected.sort());
    for (const [, , p] of filledBy()) expect(p).toEqual(['billing']);
  });

  it('a second fill changes nothing', () => {
    restores.push(...Object.values(REGISTERS).map((r) => r.clearForTests()));
    fillBillingForTests();
    const once = JSON.stringify(filledBy());
    fillBillingForTests();
    expect(JSON.stringify(filledBy())).toBe(once);
  });

  it('in the test setup, every one of the 4 slots has billing as its provider', () => {
    for (const [register, slots] of Object.entries(BILLING_SLOTS)) {
      const providers = REGISTERS[register as keyof typeof BILLING_SLOTS].providers();
      for (const slot of slots) expect(providers[slot], `${register}.${slot}`).toContain('billing');
    }
  });

  it("fillAboveCore.ts fills none of billing's own slots, and calls billing's filler after team's", () => {
    expect(above).not.toMatch(/Needs\.provide\(\s*['"][A-Za-z]+['"],\s*['"]billing['"]/);
    const t = above.indexOf('fillTeamForTests();');
    const b = above.indexOf('fillBillingForTests();');
    expect(t).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(t);
  });

  it('billing/test/fill.ts imports no module above platform, on any line of any import form', () => {
    const abovePlatform = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(proj|team|chatbot|analytics|fed|tools\/gh|composition)\//g;
    expect(own.match(abovePlatform) ?? []).toEqual([]);
  });
});
