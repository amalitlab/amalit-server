/**
 * hadron-server#6882 (slice 18 of #6153): `platform`'s slots `projectZero` and `modelGroups`, filled by `proj`.
 *
 * Both setups fill them under `proj`'s name with `proj`'s own functions (the test setup, `registerHooks.ts`, and the
 * server, `hooks.ts`); `platform`'s two calls hand their arguments on as the same objects and return what the slot
 * answered; and the slots are read in `projNeedsCalls.ts` and nowhere else.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as projectZero from '../../modules/proj/lib/agentTasks/projectZero.js';
import * as modelGroups from '../../modules/proj/lib/agentTasks/modelGroups.js';
import * as calls from '../../modules/platform/lib/projNeedsCalls.js';
import { platformNeeds } from '../../modules/platform/needs.js';

afterEach(() => vi.restoreAllMocks());

describe("the test setup fills platform's slots projectZero and modelGroups", () => {
  it("under proj's name", () => {
    expect(platformNeeds.providers().projectZero).toEqual(['proj']);
    expect(platformNeeds.providers().modelGroups).toEqual(['proj']);
    expect(platformNeeds.unfilled()).toEqual([]);
  });

  it("with proj's own functions, nothing added and nothing removed", async () => {
    const zero = await platformNeeds.use('projectZero')();
    const groups = await platformNeeds.use('modelGroups')();
    expect(Object.keys(zero).sort()).toEqual(['ensureProjectZero']);
    expect(zero.ensureProjectZero).toBe(projectZero.ensureProjectZero);
    expect(Object.keys(groups).sort()).toEqual(['effectiveModelGroups', 'matchingModelGroupNames']);
    expect(groups.effectiveModelGroups).toBe(modelGroups.effectiveModelGroups);
    expect(groups.matchingModelGroupNames).toBe(modelGroups.matchingModelGroupNames);
  });
});

describe("platform's calls through the three slots (platform/lib/projNeedsCalls.ts)", () => {
  const tx = { tx: 'the caller' };
  const owner = { userId: 'u1' };
  const db = { db: 'the caller' };
  const groups = [{ name: 'g', patterns: ['a*'], origin: 'APP' as const }];

  it('ensureProjectZero hands its arguments on as the same objects and returns what the slot answered', async () => {
    const spy = vi.spyOn(projectZero, 'ensureProjectZero').mockResolvedValue('at0-id');
    await expect(calls.ensureProjectZero(tx as never, 'app-1', owner)).resolves.toBe('at0-id');
    expect(spy).toHaveBeenCalledTimes(1);
    const [passedTx, appId, passedOwner] = spy.mock.calls[0]!;
    expect(passedTx).toBe(tx);
    expect(appId).toBe('app-1');
    expect(passedOwner).toBe(owner);
  });

  it('effectiveModelGroups and matchingModelGroupNames do the same', async () => {
    const effective = vi.spyOn(modelGroups, 'effectiveModelGroups').mockResolvedValue(groups);
    await expect(calls.effectiveModelGroups(db as never, 'app-1', 'agent-1')).resolves.toBe(groups);
    expect(effective.mock.calls[0]![0]).toBe(db);
    expect(effective.mock.calls[0]!.slice(1)).toEqual(['app-1', 'agent-1']);
    // The real matcher, unmocked: the slot's answer is proj's own.
    await expect(calls.matchingModelGroupNames(groups, 'abc')).resolves.toEqual(['g']);
    await expect(calls.matchingModelGroupNames(groups, 'zzz')).resolves.toEqual([]);
  });
});

describe('where the three slots are asked', () => {
  const src = join(import.meta.dirname, '..', '..');
  const CALLS = 'modules/platform/lib/projNeedsCalls.ts';
  const SELF = 'composition/test/platformProjSlots6882.test.ts';
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'generated' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

  it("are read in platform's calls file and nowhere else; four files import the calls (#7497 added the instruction and question-task doors, which ask `taskRefs` through it)", () => {
    const readers: string[] = [];
    const importers: string[] = [];
    for (const file of files(src)) {
      const body = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      if (name !== SELF && /use\(['"](projectZero|modelGroups)['"]\)/.test(body)) readers.push(name);
      if (/from ['"][^'"]*\/projNeedsCalls\.js['"]/.test(body)) importers.push(name);
    }
    expect(readers).toEqual([CALLS]);
    expect(importers.sort()).toEqual([
      SELF,
      'composition/test/platformTaskRefsSlot7497.test.ts',
      'modules/platform/api/graphql/schema/resolvers.instruction.ts',
      'modules/platform/api/graphql/schema/resolvers.mutation.app.ts',
      'modules/platform/api/graphql/schema/resolvers.questions.ts',
      'modules/platform/api/graphql/schema/resolvers.worker.ts',
    ]);
  });
});
