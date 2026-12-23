/**
 * hadron-server#6897, PR 3a: a filler belongs to the module that PROVIDES it. What `platform` provides to `auth`, `core`
 * and the database client is filled in `src/modules/platform/test/fill.ts`, not in the composition's `fillAboveCore.ts`.
 * `analytics`' slot `requestCountsAsActivity` is the one slot `platform` fills that stays in the composition, because
 * `platform` may not import `analytics`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import { filledSlots, type FillerRegister } from '../../shared/test/fillerPins.js';
import { fillPlatformForTests } from '../../modules/platform/test/fill.js';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const PLATFORM_PROVIDES = /\b(authNeeds|coreNeeds|dbClientNeeds)\.provide\(\s*'[A-Za-z]+',\s*'platform'/g;
const REGISTERS: readonly FillerRegister[] = [authNeeds, coreNeeds, dbClientNeeds];
const PLATFORM_HANDLERS = /register(OwnerRootRenamed|UsersMerged)Handler\('platform'/g;

describe('platform registers its own test fillers (#6897)', () => {
  const setupCode = read('src/composition/test/fillAboveCore.ts');
  const fillFileCode = read('src/modules/platform/test/fill.ts');

  it("fillAboveCore.ts fills none of `platform`'s own slots of auth, core or the database client", () => {
    expect(setupCode.match(PLATFORM_PROVIDES) ?? []).toEqual([]);
    expect(setupCode.match(PLATFORM_HANDLERS) ?? []).toEqual([]);
  });

  it("platform/test/fill.ts fills them, and imports no module above platform", () => {
    // The count is not a literal: the slots the filler fills are read back from the three registers it fills (a slot
    // counts when `platform` is among its providers), so adding a filler to fill.ts raises both sides together and a
    // call this file's pattern cannot see (a second spelling of `provide`) fails here instead of passing unnoticed.
    // The call is idempotent: a slot's provider is keyed by name.
    fillPlatformForTests();
    const filledByPlatform = filledSlots(REGISTERS).filter((f) => f.providers.includes('platform'));
    expect(
      (fillFileCode.match(PLATFORM_PROVIDES) ?? []).length,
      'fill.ts has a `provide(<slot>, \'platform\', ...)` call the registers do not show as platform-filled, or the reverse: see src/modules/platform/test/fill.ts',
    ).toBe(filledByPlatform.length);
    expect(filledByPlatform.length, 'platform fills at least one slot').toBeGreaterThan(0);
    // The two owner-root handlers are named, not counted: a new one is added here with its name.
    expect([...fillFileCode.matchAll(PLATFORM_HANDLERS)].map((m) => m[1])).toEqual(['OwnerRootRenamed', 'UsersMerged']);
    const abovePlatform = /from '(?:\.\.\/)+(?:modules\/)?(proj|team|chatbot|analytics|billing|fed|tools\/gh|composition)\//;
    expect(fillFileCode.split('\n').filter((l) => l.startsWith('import') && abovePlatform.test(l))).toEqual([]);
  });

  it('the composition runs platform\'s filler before the modules above', () => {
    expect(setupCode).toContain('fillPlatformForTests();');
    // `fillAboveCore.ts` fills nothing itself since #8153: platform's filler comes before the composition's own
    // (`fillCompositionForTests();`) and before the fillers of `proj` and `team`, so the pin names no other filler (#8046 F3).
    const platformAt = setupCode.indexOf('fillPlatformForTests();');
    const compositionAt = setupCode.indexOf('fillCompositionForTests();');
    expect(compositionAt, 'fillAboveCore.ts calls the composition filler').toBeGreaterThan(0);
    expect(platformAt).toBeGreaterThanOrEqual(0);
    expect(platformAt).toBeLessThan(compositionAt);
    expect(platformAt).toBeLessThan(setupCode.indexOf('fillProjForTests();'));
    expect(platformAt).toBeLessThan(setupCode.indexOf('fillTeamForTests();'));
  });
});
