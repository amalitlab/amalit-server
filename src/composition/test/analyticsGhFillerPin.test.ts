/**
 * hadron-server#6897, PR 3f: a filler belongs to the module that PROVIDES it. What `analytics` provides (the cleanup step
 * `writesToFinish` and `core`'s effect slot `nodesUsed`) is filled in `src/modules/analytics/test/fill.ts`; what `tools/gh`
 * provides to `core` (`nodesMoved`, `memoryGitFields`) is filled in `src/tools/gh/test/fill.ts`. Neither is in the
 * composition's `fillAboveCore.ts`.
 *
 * The slot pins fill on a cleared register, so none depends on the setup file having run. Source pins strip comments first.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { testCleanupNeeds } from '../../shared/test/cleanupSteps.js';
import { clearRegisters, codeWithoutComments, filledSlots } from '../../shared/test/fillerPins.js';
import { fillAnalyticsForTests } from '../../modules/analytics/test/fill.js';
import { fillGhForTests } from '../../tools/gh/test/fill.js';
import { gitHubMemoryGitFields } from '../../tools/gh/lib/memoryGitFields.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** The filled slots in a fixed order, so a pin does not depend on the order the fill file calls `provide` in. */
const filled = (registers: Parameters<typeof filledSlots>[0]) => filledSlots(registers).sort((a, b) => a.at.localeCompare(b.at));
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe('analytics and tools/gh register their own test fillers (#6897)', () => {
  const setupCode = codeWithoutComments(readSource('./fillAboveCore.ts'));

  it('analytics fills exactly writesToFinish and nodesUsed, under its own name, and nothing else', () => {
    restore = clearRegisters([coreNeeds, testCleanupNeeds]);
    fillAnalyticsForTests();
    expect(filled([coreNeeds, testCleanupNeeds])).toEqual([
      { at: 'core.nodesUsed', providers: ['analytics'] },
      { at: 'shared/test.writesToFinish', providers: ['analytics'] },
    ]);
  });

  it('tools/gh fills exactly nodesMoved and memoryGitFields, under its own name, and nothing else', () => {
    restore = clearRegisters([coreNeeds]);
    fillGhForTests();
    expect(filled([coreNeeds])).toEqual([
      { at: 'core.memoryGitFields', providers: ['tools/gh'] },
      { at: 'core.nodesMoved', providers: ['tools/gh'] },
    ]);
  });

  it("the memoryGitFields slot answers tools/gh's own check", () => {
    restore = clearRegisters([coreNeeds]);
    fillGhForTests();
    expect(coreNeeds.use('memoryGitFields')).toBe(gitHubMemoryGitFields);
  });

  it('a second fill changes nothing: `provide` by the same provider replaces its own function, never adds one', () => {
    restore = clearRegisters([coreNeeds, testCleanupNeeds]);
    fillAnalyticsForTests();
    fillGhForTests();
    const once = filled([coreNeeds, testCleanupNeeds]);
    fillAnalyticsForTests();
    fillGhForTests();
    expect(filled([coreNeeds, testCleanupNeeds])).toEqual(once);
  });

  it("fillAboveCore.ts fills none of analytics' or tools/gh's own slots, and calls both fillers", () => {
    // `platform`'s slot `usageActivity` is the one `analytics` slot left here: `analytics` may not import `platform`'s register.
    expect(setupCode).not.toMatch(/coreNeeds\.provide\(\s*['"][A-Za-z]+['"]\s*,\s*['"](?:analytics|tools\/gh)['"]/);
    expect(setupCode).not.toContain('testCleanupNeeds');
    expect(setupCode).toContain('fillAnalyticsForTests();');
    expect(setupCode).toContain('fillGhForTests();');
  });

  it('the two fill files import no module above core, on any line of any import form', () => {
    const abovePlatform = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(platform|proj|team|chatbot|billing|fed|composition)\//g;
    for (const rel of ['../../modules/analytics/test/fill.ts', '../../tools/gh/test/fill.ts']) {
      expect(codeWithoutComments(readSource(rel)).match(abovePlatform) ?? []).toEqual([]);
    }
  });
});
