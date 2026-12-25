/**
 * hadron-server#6890 (slice 26 of #6864): `proj`'s task doors reach `team`'s launch, session end, context reset, stop
 * check, wake budget lock, host key doors and event payload view through slots of `proj` (`modules/proj/needs.ts`,
 * "The task doors' slots"), filled by `team` with its own functions as they are. What this file holds:
 *
 * - the test setup and the composition fill each of the seven slots under `team`'s name, with a frozen record whose
 *   members are `team`'s own functions, nothing added and nothing removed;
 * - an empty slot refuses: a call through it rejects, it never reads as "nothing to do";
 * - `resolvers.agentTask.ts` and `lib/agentTasks/matcher.ts` import no file of `team`, statically or dynamically.
 *
 * The first test loads nothing of the composition's hooks, so what it reads is what the setup provided. The second
 * loads the composition's hooks file in a fresh module graph and reads what it provided.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { projNeeds } from '../../modules/proj/needs.js';
import { codeWithoutComments } from '../../shared/test/fillerPins.js';

const TASK_SLOTS = ['assigneeStops', 'assignmentLaunch', 'sessionEnds', 'contextResets', 'hostKeyDoors', 'eventPayloads'] as const;
type TaskSlot = (typeof TASK_SLOTS)[number];

/** `team`'s own functions, as `team` defines them: what each slot must hold, not what a test substitutes. */
async function teamFunctions(): Promise<Record<TaskSlot, Record<string, unknown>>> {
  const enforce = await import('../../modules/team/lib/stopSignals/enforce.js');
  const launch = await import('../../modules/team/lib/hostOperations/launch.js');
  const sessionEnd = await import('../../modules/team/lib/hostOperations/sessionEnd.js');
  const contextReset = await import('../../modules/team/lib/contextReset/contextReset.js');
  const hostKey = await import('../../modules/team/lib/hostOperations/hostKey.js');
  const darkWorker = await import('../../modules/team/lib/agentTasks/darkWorker.js');
  return {
    assigneeStops: { refuseStoppedAssignee: enforce.refuseStoppedAssignee },
    assignmentLaunch: { launchForAssignment: launch.launchForAssignment },
    sessionEnds: { requestSessionEnd: sessionEnd.requestSessionEnd, withdrawSessionEndRequests: sessionEnd.withdrawSessionEndRequests },
    contextResets: { requestContextResetSafely: contextReset.requestContextResetSafely },
    hostKeyDoors: { keyHostId: hostKey.keyHostId, runAsSelfRecordedKeyCall: hostKey.runAsSelfRecordedKeyCall },
    eventPayloads: { eventPayloadFor: darkWorker.eventPayloadFor },
  };
}

function expectSameMembers(slot: string, record: object, teamOwn: Record<string, unknown>) {
  expect(Object.isFrozen(record), slot).toBe(true);
  expect(Object.keys(record).sort(), slot).toEqual(Object.keys(teamOwn).sort());
  for (const [member, fn] of Object.entries(teamOwn)) expect((record as Record<string, unknown>)[member], `${slot}.${member}`).toBe(fn);
}

async function expectFilledByTeam(needs: typeof projNeeds) {
  const providers = needs.providers() as Record<string, string[]>;
  for (const slot of TASK_SLOTS) expect(providers[slot], slot).toEqual(['team']);
  expect(needs.unfilled()).toEqual([]);
  const own = await teamFunctions();
  for (const slot of TASK_SLOTS) {
    const read = (needs.use as (s: string) => () => Promise<object>)(slot);
    expectSameMembers(slot, await read(), own[slot]);
  }
}

describe('an empty task-door slot refuses, it never answers "nothing to do" (#6890)', () => {
  it('each slot is required: emptied, it is named unfilled, `use` throws NeedsUnfilledError, and a call through it rejects', async () => {
    // Loaded here, before the composition test below resets the module graph: a module loaded after that reset would
    // be a second register and a second error class, not the ones the setup filled.
    const { NeedsUnfilledError } = await import('../../shared/lib/needs.js');
    const calls = await import('../../modules/proj/lib/agentTasks/taskWriteNeeds.js');
    const restore = projNeeds.clearForTests();
    try {
      for (const slot of TASK_SLOTS) {
        expect(projNeeds.unfilled(), slot).toContain(`proj.${slot}`);
        expect(() => (projNeeds.use as (s: string) => unknown)(slot), slot).toThrow(NeedsUnfilledError);
      }
      // The calls the task doors make: each rejects, so the door fails; none answers as if there were nothing to do.
      const tx = {} as never;
      await expect(calls.refuseStoppedAssignee(tx, 'app', 'worker', new Date())).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.launchForAssignment(tx, { appId: 'a', taskId: 't', workerId: 'w' })).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.requestSessionEnd(tx, {} as never)).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.withdrawSessionEndRequests(tx, 'w', new Date())).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.requestContextResetSafely(tx, {} as never)).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.keyHostId(tx, { appKeyId: 'k', appId: 'a' })).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.runAsSelfRecordedKeyCall(async () => 1)).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.eventPayloadFor({ type: 't', appId: 'a', payload: {} }, {} as never)).rejects.toThrow(NeedsUnfilledError);
      await expect(calls.lockStopFence(tx, 'app', 'shared')).rejects.toThrow(NeedsUnfilledError);
    } finally {
      restore();
    }
  });
});

describe("proj's task-door slots are filled by team, with team's own functions (#6890)", () => {
  it('in the test setup', async () => {
    await expectFilledByTeam(projNeeds);
  });

  it('in the composition', async () => {
    vi.resetModules();
    try {
      await import('../hooks.js');
      const { projNeeds: composed } = await import('../../modules/proj/needs.js');
      await expectFilledByTeam(composed);
    } finally {
      vi.resetModules();
    }
  });
});

/**
 * The specifiers of the imports of a file: `from '…'` (an import or a re-export, on one line or several), a bare side-effect
 * `import '…'`, and `import('…')`, in single quotes, double quotes or a template (#7500, #7714), with or without whitespace after
 * `import` and `from` (#8191). Comments are stripped first, and a string is read as a specifier only where an import puts one, so a
 * comment or a string that merely shows the words of an import does not count as one. A template with `${…}` placeholders is read
 * verbatim, the whole template with its placeholders in it: the scan does not evaluate it, which is the safer reading for a boundary scan.
 */
function importSpecifiers(text: string): string[] {
  const code = codeWithoutComments(text);
  const specifiers: string[] = [];
  for (const m of code.matchAll(/(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g)) {
    const before = code.slice(0, m.index);
    if (/(?:\bfrom\s*|\bimport\(\s*|(?:^|[;{}\n])\s*import\s*)$/.test(before)) specifiers.push(m[0].slice(1, -1));
  }
  return specifiers;
}

describe('the import scan sees every quoting (#7500)', () => {
  it('single, double and template specifiers, static and dynamic', () => {
    const text = [
      "import a from '../x/a.js';",
      'import b from "../team/b.js";',
      "const c = await import('../team/c.js');",
      'const d = await import("../team/d.js");',
      'const e = await import(`../team/e.js`);',
    ].join('\n');
    expect(importSpecifiers(text)).toEqual(['../x/a.js', '../team/b.js', '../team/c.js', '../team/d.js', '../team/e.js']);
  });

  // #7714: a bare side-effect import is an import, and a comment or a string that merely shows the words is not.
  it('a bare side-effect import counts, in either quote', () => {
    expect(importSpecifiers(["import '../team/f.js';", 'import "../team/g.js";', "import type { T } from '../x/t.js';"].join('\n'))).toEqual(['../team/f.js', '../team/g.js', '../x/t.js']);
  });

  it('a comment that shows an import does not count, whether a line or a block comment', () => {
    const text = ["// import { y } from '../team/h.js';", "/* import '../team/i.js';", " * await import('../team/j.js'); */", "import ok from '../x/ok.js';"].join('\n');
    expect(importSpecifiers(text)).toEqual(['../x/ok.js']);
  });

  it('a string that holds the words of an import does not count', () => {
    const text = ["const note = \"see: from '../team/k.js'\";", "const call = `import('../team/l.js')`;", "import ok from '../x/ok.js';"].join('\n');
    expect(importSpecifiers(text)).toEqual(['../x/ok.js']);
  });

  it('a re-export and a multi-line import are read', () => {
    expect(importSpecifiers(["export { z } from '../team/m.js';", 'import {', '  a,', "  b,", "} from '../team/n.js';"].join('\n'))).toEqual(['../team/m.js', '../team/n.js']);
  });

  // #8191: whitespace after `import` and `from` is optional in the language, and a formatter-free file can leave it out.
  it('an import written without whitespace is read: a bare `import\'x\'` and a `from\'x\'`', () => {
    expect(importSpecifiers(["import'../team/o.js';", 'import"../team/p.js";'].join('\n'))).toEqual(['../team/o.js', '../team/p.js']);
    expect(importSpecifiers(["import{a}from'../team/q.js';", 'export*from"../team/r.js";'].join('\n'))).toEqual(['../team/q.js', '../team/r.js']);
  });

  it('a word that only ends in `from` or `import`, directly before a string, is not an import', () => {
    // Not valid code: the scan is textual, and `\\b` and the line-start anchor are what keep a longer word from counting.
    const text = ["const a = [xfrom'not-a-specifier'];", "reimport'not-either';", "const l = Array.from('abc');", "import ok from '../x/ok.js';"].join('\n');
    expect(importSpecifiers(text)).toEqual(['../x/ok.js']);
  });

  // #8191: a template with placeholders is read as written, the whole template with the placeholder in it (the safer reading for a boundary scan).
  it('a dynamic import of a template with a placeholder is read verbatim', () => {
    expect(importSpecifiers('const m = await import(`../team/${n}.js`);')).toEqual(['../team/${n}.js']);
  });
});

describe("proj's task doors import no file of team (#6890)", () => {
  const files = [
    '../../modules/proj/api/graphql/schema/resolvers.agentTask.ts',
    '../../modules/proj/lib/agentTasks/matcher.ts',
  ];
  for (const rel of files) {
    it(rel.replace('../../modules/', ''), () => {
      const text = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      expect(importSpecifiers(text).filter((s) => /(^|\/)team\//.test(s))).toEqual([]);
    });
  }
});
