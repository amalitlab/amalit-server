/**
 * hadron-server#6897, PR 3b: a filler belongs to the module that PROVIDES it. What `proj` provides to `auth`, `core` and
 * `platform` is filled in `src/modules/proj/test/fill.ts`, not in the composition's `fillAboveCore.ts`. The slots `proj`
 * itself asks of `team` (`projNeeds.provide(..., 'team')`) stay there until `team`'s own slice.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const PROJ_PROVIDES = /\b(authNeeds|coreNeeds|platformNeeds|dbClientNeeds)\.provide\(\s*'[A-Za-z]+',\s*'proj'/g;

describe('proj registers its own test fillers (#6897)', () => {
  const above = read('src/composition/test/fillAboveCore.ts');
  const own = read('src/modules/proj/test/fill.ts');

  it("fillAboveCore.ts fills none of `proj`'s own slots of auth, core or platform", () => {
    expect(above.match(PROJ_PROVIDES) ?? []).toEqual([]);
  });

  it('proj/test/fill.ts fills them, and imports no module above proj', () => {
    expect((own.match(PROJ_PROVIDES) ?? []).length).toBe(5);
    const aboveProj = /from '(?:\.\.\/)+(?:modules\/)?(team|chatbot|analytics|billing|fed|tools\/gh|composition)\//;
    expect(own.split('\n').filter((l) => l.startsWith('import') && aboveProj.test(l))).toEqual([]);
  });

  it("the composition runs platform's filler, then proj's, before the modules above", () => {
    const p = above.indexOf('fillPlatformForTests();');
    const j = above.indexOf('fillProjForTests();');
    expect(p).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(p);
    expect(j).toBeLessThan(above.indexOf("projNeeds.provide('matcherTickSteps'"));
  });
});
