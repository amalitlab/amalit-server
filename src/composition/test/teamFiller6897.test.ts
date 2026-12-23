/**
 * hadron-server#6897, PR 3c: a filler belongs to the module that PROVIDES it. What `team` provides to `core`, `platform`
 * and `proj` is filled in `src/modules/team/test/fill.ts`, not in the composition's `fillAboveCore.ts`.
 *
 * The pins read the registers' own state (`providers()`), not the source text, except the two that are about where a file
 * puts a call or an import.
 */
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { projNeeds } from '../../modules/proj/needs.js';
import { fillTeamForTests } from '../../modules/team/test/fill.js';

// Relative to this file, not to the directory vitest was started in (#8046 F4).
const read = (rel: string): string => readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');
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
    // The names alone would not show a second provider under the same name's slot: each slot still has exactly one (#8046 F2).
    for (const [register, slot, providers] of filledBy()) expect(providers, `${register}.${slot}`).toHaveLength(1);
  });

  it('the one beforeAll sits at the top of team/test/fill.ts, outside fillTeamForTests(), so a fill inside a test or a second fill adds no hook (#8046 F1)', () => {
    expect(own.match(/\bbeforeAll\(/g)).toHaveLength(1);
    expect(own.indexOf('beforeAll(')).toBeLessThan(own.indexOf('export function fillTeamForTests'));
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

  it('team/test/fill.ts imports only vitest, shared, core, platform, proj and team, on any line of any import form (an allowlist)', () => {
    expect(importsOutsideAllowed('modules/team/test/fill.ts', own)).toEqual([]);
  });

  it('the allowlist reader refuses a module above proj and a bare package, in every import form, and takes an allowed one (#8046 F4)', () => {
    const name = 'modules/team/test/fill.ts';
    expect(importsOutsideAllowed(name, "import { a } from '../../chatbot/x.js';")).toEqual(['modules/chatbot/x.js']);
    expect(importsOutsideAllowed(name, "const m = await import('../../analytics/y.js');")).toEqual(['modules/analytics/y.js']);
    expect(importsOutsideAllowed(name, "import { a } from '../../../tools/gh/z.js';")).toEqual(['tools/gh/z.js']);
    expect(importsOutsideAllowed(name, "import x from 'left-pad';")).toEqual(['left-pad']);
    expect(importsOutsideAllowed(name, [
      "import { beforeAll } from 'vitest';",
      "import { a } from '../../../shared/test/x.js';",
      "import { b } from '../../core/needs.js';",
      "import { c } from '../../platform/needs.js';",
      "import { d } from '../../proj/needs.js';",
      "import { e } from '../lib/x.js';",
      "import { f } from './stoppedAndHeld.js';",
    ].join('\n'))).toEqual([]);
  });
});

const ALLOWED_PREFIXES = ['shared/', 'modules/core/', 'modules/platform/', 'modules/proj/', 'modules/team/'];
/** The import specifiers of `body` (the source of `name`, a path from `src/`) that are not `vitest` or a file under an allowed module, resolved from `src/`. */
function importsOutsideAllowed(name: string, body: string): string[] {
  const out: string[] = [];
  for (const [, specifier] of body.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
    if (specifier === 'vitest') continue;
    const resolved = specifier!.startsWith('.') ? posix.join(posix.dirname(name), specifier!) : specifier!;
    if (!ALLOWED_PREFIXES.some((prefix) => resolved.startsWith(prefix))) out.push(resolved);
  }
  return out;
}
