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
import { fillBillingForTests } from '../../modules/billing/test/fill.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** The code of a file without its comments, so a comment naming a call or an import never counts as one. */
const codeOf = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const BILLING_SLOTS = [
  ['cleanup', 'stateToForget'],
  ['auth', 'ownerLedgerSnapshotFresh'],
  ['auth', 'detachOwnerFromLedger'],
  ['core', 'embeddingSpent'],
] as const;
type Register = { providers(): Record<string, string[]>; clearForTests(): () => void };
const REGISTERS: Record<string, Register> = {
  cleanup: testCleanupNeeds as unknown as Register,
  auth: authNeeds as unknown as Register,
  core: coreNeeds as unknown as Register,
};

let restores: Array<() => void> = [];
/** Clears every register this file reads, for the test that follows. Each restore runs even if another throws. */
const clearRegisters = (): void => {
  restores.push(...Object.values(REGISTERS).map((r) => r.clearForTests()));
};
afterEach(() => {
  const failures: unknown[] = [];
  for (const restore of restores.reverse()) {
    try { restore(); } catch (error) { failures.push(error); }
  }
  restores = [];
  if (failures.length > 0) throw new AggregateError(failures, 'a register could not be restored after the test');
});

const key = ([register, slot]: readonly [string, string]): string => `${register}.${slot}`;
const filled = (): Array<{ at: string; providers: string[] }> =>
  Object.entries(REGISTERS).flatMap(([name, r]) =>
    Object.entries(r.providers()).filter(([, p]) => p.length > 0).map(([slot, providers]) => ({ at: `${name}.${slot}`, providers })));

describe('billing registers its own test fillers (#6897)', () => {
  const above = codeOf(readSource('./fillAboveCore.ts'));
  const own = codeOf(readSource('../../modules/billing/test/fill.ts'));

  it('billing fills exactly its 4 slots, under its own name, and nothing else', () => {
    clearRegisters();
    fillBillingForTests();
    expect(filled().map((f) => f.at).sort()).toEqual(BILLING_SLOTS.map(key).sort());
    for (const f of filled()) expect(f.providers, f.at).toEqual(['billing']);
  });

  it('a second fill changes nothing (a provider filling its own slot again replaces its function)', () => {
    clearRegisters();
    fillBillingForTests();
    const once = JSON.stringify(filled());
    fillBillingForTests();
    expect(JSON.stringify(filled())).toBe(once);
  });

  it("fillAboveCore.ts fills none of billing's own slots, and calls billing's filler after team's", () => {
    // Any `<name>.provide(<slot>, 'billing', ...)`, whatever the register is called.
    expect(above).not.toMatch(/\.provide\(\s*['"][A-Za-z]+['"]\s*,\s*['"]billing['"]/);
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
