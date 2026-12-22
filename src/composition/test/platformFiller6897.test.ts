/**
 * hadron-server#6897, PR 3a: a filler belongs to the module that PROVIDES it. What `platform` provides to `auth`, `core`
 * and the database client is filled in `src/modules/platform/test/fill.ts`, not in the composition's `fillAboveCore.ts`.
 * `analytics`' slot `requestCountsAsActivity` is the one slot `platform` fills that stays in the composition, because
 * `platform` may not import `analytics`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const PLATFORM_PROVIDES = /\b(authNeeds|coreNeeds|dbClientNeeds)\.provide\(\s*'[A-Za-z]+',\s*'platform'/g;
const PLATFORM_HANDLERS = /register(OwnerRootRenamed|UsersMerged)Handler\('platform'/g;

describe('platform registers its own test fillers (#6897)', () => {
  const above = read('src/composition/test/fillAboveCore.ts');
  const own = read('src/modules/platform/test/fill.ts');

  it("fillAboveCore.ts fills none of `platform`'s own slots of auth, core or the database client", () => {
    expect(above.match(PLATFORM_PROVIDES) ?? []).toEqual([]);
    expect(above.match(PLATFORM_HANDLERS) ?? []).toEqual([]);
  });

  it("platform/test/fill.ts fills them, and imports no module above platform", () => {
    expect((own.match(PLATFORM_PROVIDES) ?? []).length).toBeGreaterThanOrEqual(30);
    expect((own.match(PLATFORM_HANDLERS) ?? []).length).toBe(2);
    const above = /from '(?:\.\.\/)+(?:modules\/)?(proj|team|chatbot|analytics|billing|fed|tools\/gh|composition)\//;
    expect(own.split('\n').filter((l) => l.startsWith('import') && above.test(l))).toEqual([]);
  });

  it('the composition runs platform\'s filler before the modules above', () => {
    expect(above).toContain('fillPlatformForTests();');
    expect(above.indexOf('fillPlatformForTests();')).toBeLessThan(above.indexOf("projNeeds.provide('matcherTickSteps'"));
  });
});
