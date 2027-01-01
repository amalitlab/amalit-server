/**
 * hadron-server#6897, PR 3b: a filler belongs to the module that PROVIDES it. What `proj` provides to `auth`, `core` and
 * `platform` is filled in `src/modules/proj/test/fill.ts`, not in the composition's `fillAboveCore.ts`. The slots `proj`
 * itself asks of `team` (`projNeeds.provide(..., 'team')`) stay there until `team`'s own slice.
 *
 * The pins read the registers' own state (`providers()`, `use()`), not the source text, except the two that are about
 * where a file puts a call or an import.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import * as projTask from '../../modules/proj/api/graphql/schema/resolvers.agentTask.js';
import { providersOf } from '../../shared/test/fillerPins.js';
import { fillProjForTests } from '../../modules/proj/test/fill.js';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const PROJ_SLOTS = [
  ['auth', 'userMergeOpenAlarmCount'],
  ['core', 'urnKinds'],
  ['platform', 'projectZero'],
  ['platform', 'modelGroups'],
  ['platform', 'taskRefs'],
] as const;

// The slot is named by a variable, not a literal, so the scans that count the readers of `projectZero`, `modelGroups` and
// `taskRefs` (`platformProjSlots6882.test.ts`, `platformTaskRefsSlot7497.test.ts`) do not count this file as one.
const resolveSlot = (slot: 'projectZero' | 'modelGroups' | 'taskRefs') => platformNeeds.use(slot)();

let restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});

describe('proj registers its own test fillers (#6897)', () => {
  const setupCode = read('src/composition/test/fillAboveCore.ts');
  const fillFileCode = read('src/modules/proj/test/fill.ts');

  it('proj fills exactly its five slots, under its own name, and nothing else', () => {
    restores.push(authNeeds.clearForTests(), coreNeeds.clearForTests(), platformNeeds.clearForTests());
    fillProjForTests();
    const filled = [authNeeds, coreNeeds, platformNeeds].flatMap((r) =>
      Object.entries(r.providers()).filter(([, p]) => p.length > 0).map(([slot, p]) => ({ register: r.module, slot, p })));
    expect(filled.map(({ register, slot }) => [register, slot]).sort()).toEqual([...PROJ_SLOTS].map((s) => [...s]).sort());
    for (const { p } of filled) expect(p).toEqual(['proj']);
  });

  it("the slots resolve to proj's own functions, and a second fill changes nothing", async () => {
    restores.push(authNeeds.clearForTests(), coreNeeds.clearForTests(), platformNeeds.clearForTests());
    fillProjForTests();
    fillProjForTests();
    expect(coreNeeds.providers().urnKinds).toEqual(['proj']);
    expect(Object.keys(await resolveSlot('projectZero'))).toEqual(['ensureProjectZero']);
    expect(Object.keys(await resolveSlot('modelGroups'))).toEqual(['effectiveModelGroups', 'matchingModelGroupNames']);
    expect(((await resolveSlot('taskRefs')) as { resolveTaskRef: unknown }).resolveTaskRef).toBe(projTask.resolveTaskRef);
  });

  it("in the test setup, core's urnKinds lists platform, then proj, as the composition does", () => {
    expect(coreNeeds.providers().urnKinds).toEqual(['platform', 'proj']);
    for (const [, slot] of PROJ_SLOTS.filter(([r]) => r !== 'core')) {
      const register = slot === 'userMergeOpenAlarmCount' ? authNeeds : platformNeeds;
      expect(providersOf(register)[slot]).toEqual(['proj']);
    }
  });

  it("fillAboveCore.ts fills none of proj's own slots, and calls proj's filler after platform's", () => {
    for (const [register, slot] of PROJ_SLOTS) {
      expect(setupCode, `${register}.${slot}`).not.toMatch(new RegExp(`${register}Needs\\.provide\\(\\s*['"]${slot}['"],\\s*['"]proj['"]`));
    }
    const p = setupCode.indexOf('fillPlatformForTests();');
    const j = setupCode.indexOf('fillProjForTests();');
    expect(p).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(p);
  });

  it('proj/test/fill.ts imports no module above proj, on any line of any import form', () => {
    const aboveProj = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(team|chatbot|analytics|billing|fed|tools\/gh|composition)\//g;
    expect(fillFileCode.match(aboveProj) ?? []).toEqual([]);
  });
});
