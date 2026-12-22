/**
 * hadron-server#6897, PR 3c: a filler belongs to the module that PROVIDES it. What `team` provides to `core`, `platform`
 * and `proj` is filled in `src/modules/team/test/fill.ts`, not in the composition's `fillAboveCore.ts`.
 *
 * The pins read the registers' own state (`providers()`), not the source text, except the two that are about where a file
 * puts a call or an import.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { projNeeds } from '../../modules/proj/needs.js';
import { fillTeamForTests } from '../../modules/team/test/fill.js';

const read = (rel: string): string => readFileSync(join(process.cwd(), rel), 'utf8');
const TEAM_SLOTS = {
  core: ['recordedCall'],
  platform: [
    'stopSignals', 'workerResets', 'launchGrants', 'generatedTickers', 'roleRepoAffinity', 'workerTerminal', 'teamHosts',
    'hostKeyUseReads', 'postStamps', 'actionAnswers', 'pendingChecks', 'hostKeys',
  ],
  proj: [
    'matcherTickSteps', 'stallTickSteps', 'stoppedAndHeld', 'alarmDoors', 'registerAnswers', 'assigneeStops', 'wakeBudget',
    'assignmentLaunch', 'sessionEnds', 'contextResets', 'hostKeyDoors', 'eventPayloads',
  ],
} as const;
const REGISTERS = { core: coreNeeds, platform: platformNeeds, proj: projNeeds } as const;

let restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});

const filledBy = (): Array<[string, string, string[]]> =>
  Object.entries(REGISTERS).flatMap(([name, r]) =>
    Object.entries((r as { providers(): Record<string, string[]> }).providers()).filter(([, p]) => p.length > 0).map(([slot, p]): [string, string, string[]] => [name, slot, p]));

describe('team registers its own test fillers (#6897)', () => {
  const above = read('src/composition/test/fillAboveCore.ts');
  const own = read('src/modules/team/test/fill.ts');

  it('team fills exactly its 25 slots, under its own name, and nothing else', () => {
    restores.push(coreNeeds.clearForTests(), platformNeeds.clearForTests(), projNeeds.clearForTests());
    fillTeamForTests();
    const expected = Object.entries(TEAM_SLOTS).flatMap(([r, slots]) => slots.map((s) => [r, s]));
    expect(expected).toHaveLength(25);
    expect(filledBy().map(([r, s]) => [r, s]).sort()).toEqual(expected.sort());
    for (const [, , p] of filledBy()) expect(p).toEqual(['team']);
  });

  it('a second fill changes nothing', () => {
    restores.push(coreNeeds.clearForTests(), platformNeeds.clearForTests(), projNeeds.clearForTests());
    fillTeamForTests();
    const once = JSON.stringify(filledBy());
    fillTeamForTests();
    expect(JSON.stringify(filledBy())).toBe(once);
  });

  it('in the test setup, every one of the 25 slots has team as its provider', () => {
    for (const [register, slots] of Object.entries(TEAM_SLOTS)) {
      const providers = (REGISTERS[register as keyof typeof REGISTERS] as { providers(): Record<string, string[]> }).providers();
      for (const slot of slots) expect(providers[slot], `${register}.${slot}`).toContain('team');
    }
  });

  it("fillAboveCore.ts fills none of team's own slots, and calls team's filler after platform's and proj's", () => {
    expect(above).not.toMatch(/Needs\.provide\(\s*['"][A-Za-z]+['"],\s*['"]team['"]/);
    const p = above.indexOf('fillPlatformForTests();');
    const j = above.indexOf('fillProjForTests();');
    const t = above.indexOf('fillTeamForTests();');
    expect(p).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(p);
    expect(t).toBeGreaterThan(j);
  });

  it('team/test/fill.ts imports no module above proj, on any line of any import form', () => {
    const aboveProj = /(?:from\s*|import\s*\(\s*|import\s+)['"](?:\.\.\/)+(?:modules\/)?(chatbot|analytics|billing|fed|tools\/gh|composition)\//g;
    expect(own.match(aboveProj) ?? []).toEqual([]);
  });
});
