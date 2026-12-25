/**
 * hadron-server#8153 (part of #6897): the six slots no module's own fill file can hold are filled in one file of the
 * composition, `src/composition/test/fillComposition.ts`, and `fillAboveCore.ts` only calls the fillers in order.
 *
 * The slot pins fill on cleared registers, so none depends on the setup file having run. Source pins strip comments first.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { clearRegisters, codeWithoutComments, filledSlots } from '../../shared/test/fillerPins.js';
import { fillCompositionForTests } from './fillComposition.js';
import { fullAppRowActs } from '../appRowActs.js';

const readSource = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const REGISTERS = [coreNeeds, platformNeeds, analyticsNeeds];
/** The filled slots in a fixed order, so a pin does not depend on the order the file calls `provide` in. */
const filled = () => filledSlots(REGISTERS).sort((a, b) => a.at.localeCompare(b.at));
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

const SIX = [
  { at: 'analytics.requestCountsAsActivity', providers: ['platform'] },
  { at: 'core.appRowActs', providers: ['platform+proj'] },
  { at: 'core.clientErrorMappings', providers: ['composition'] },
  { at: 'core.toolRefusal', providers: ['composition'] },
  { at: 'platform.runTools', providers: ['composition'] },
  { at: 'platform.usageActivity', providers: ['analytics'] },
];

describe('the composition fills the slots no module can hold, in one file (#8153)', () => {
  it('fills exactly the six slots, each under the provider name it had, and nothing else', () => {
    restore = clearRegisters(REGISTERS);
    fillCompositionForTests();
    expect(filled()).toEqual(SIX);
  });

  it("the appRowActs slot answers the composition's record", () => {
    restore = clearRegisters(REGISTERS);
    fillCompositionForTests();
    expect(coreNeeds.use('appRowActs')()).toBe(fullAppRowActs());
  });

  it('a second fill changes nothing', () => {
    restore = clearRegisters(REGISTERS);
    fillCompositionForTests();
    fillCompositionForTests();
    expect(filled()).toEqual(SIX);
  });

  it('fillAboveCore.ts provides no slot itself and calls the composition filler after every module filler', () => {
    const code = codeWithoutComments(readSource('./fillAboveCore.ts'));
    expect(code).not.toMatch(/\.provide\(/);
    expect(code).not.toContain('beforeAll');
    const calls = [...code.matchAll(/\b(fill[A-Za-z]+ForTests)\(\);/g)].map((m) => m[1]);
    expect(calls.at(-1)).toBe('fillCompositionForTests');
    expect(calls.length).toBeGreaterThan(1);
  });
});
