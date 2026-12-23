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
import { clearRegisters, filledSlots, providersOf, type FillerRegister } from '../../shared/test/fillerPins.js';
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
// Keyed like TEAM_SLOTS, so a register is looked up by its name and adding a key to one without the other does not compile.
const BY_NAME: Record<keyof typeof TEAM_SLOTS, FillerRegister> = { core: coreNeeds, platform: platformNeeds, proj: projNeeds };
const REGISTERS: readonly FillerRegister[] = Object.values(BY_NAME);

let restore: (() => void) | null = null;
afterEach(() => {
  // Cleared before it runs, so a restore that throws is not run a second time by the next test's afterEach.
  const run = restore;
  restore = null;
  run?.();
});

describe('team registers its own test fillers (#6897)', () => {
  const setupCode = read('src/composition/test/fillAboveCore.ts');
  const fillFileCode = read('src/modules/team/test/fill.ts');

  it('team fills exactly its 25 slots, under its own name, and nothing else', () => {
    restore = clearRegisters(REGISTERS);
    fillTeamForTests();
    const expected = Object.entries(TEAM_SLOTS).flatMap(([r, slots]) => slots.map((s) => `${r}.${s}`));
    expect(expected).toHaveLength(25);
    const filled = filledSlots(REGISTERS);
    expect(filled.map((f) => f.at).sort()).toEqual(expected.sort());
    for (const f of filled) expect(f.providers, f.at).toEqual(['team']);
  });

  it('a second fill changes nothing', () => {
    restore = clearRegisters(REGISTERS);
    fillTeamForTests();
    const once = JSON.stringify(filledSlots(REGISTERS));
    fillTeamForTests();
    expect(JSON.stringify(filledSlots(REGISTERS))).toBe(once);
    // The names alone would not show a second provider under the same name's slot: each slot still has exactly one (#8046 F2).
    for (const f of filledSlots(REGISTERS)) expect(f.providers, f.at).toHaveLength(1);
  });

  it('the one beforeAll sits at the top of team/test/fill.ts, outside fillTeamForTests(), so a fill inside a test or a second fill adds no hook (#8046 F1)', () => {
    expect(fillFileCode.match(/\bbeforeAll\(/g)).toHaveLength(1);
    expect(fillFileCode.indexOf('beforeAll(')).toBeLessThan(fillFileCode.indexOf('export function fillTeamForTests'));
  });

  it('in the test setup, every one of the 25 slots has team as its provider', () => {
    for (const [register, slots] of Object.entries(TEAM_SLOTS)) {
      const providers = providersOf(BY_NAME[register as keyof typeof TEAM_SLOTS]);
      for (const slot of slots) expect(providers[slot], `${register}.${slot}`).toContain('team');
    }
  });

  it("fillAboveCore.ts fills none of team's own slots, and calls team's filler after platform's and proj's", () => {
    expect(setupCode).not.toMatch(/Needs\.provide\(\s*['"][A-Za-z]+['"],\s*['"]team['"]/);
    const p = setupCode.indexOf('fillPlatformForTests();');
    const j = setupCode.indexOf('fillProjForTests();');
    const t = setupCode.indexOf('fillTeamForTests();');
    expect(p).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(p);
    expect(t).toBeGreaterThan(j);
  });

  it('team/test/fill.ts imports only vitest, shared, core, platform, proj and team, on any line of any import form (an allowlist)', () => {
    expect(importsOutsideAllowed('modules/team/test/fill.ts', fillFileCode)).toEqual([]);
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
