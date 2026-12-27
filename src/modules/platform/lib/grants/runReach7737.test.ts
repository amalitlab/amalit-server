/**
 * #7737 (cor:acl:140:06 "who a grant reaches", Proposed as built; cor:acl:140:02, :05): a headless run reads a grant as `allows: false` when
 * its action never reaches a run, and the rule reads a PROPERTY of the action (`reachesRuns: false`), not a name. Four actions carry it:
 * `act.described`, `prod.read` (only a worker can record the use) and `workers.staff`, `app.members` (the staffing and membership doors
 * refuse a run). Every other action's answer is unchanged. The worker's own read of the same row still says it allows.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppRun } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { amalitListGrants } from '../../../../composition/lib/runner/tools/index.js';
import { runContext } from '../../jobs/appRunDeps.js';
import { PLATFORM_ACTIONS, RUN_UNREACHED_ACTIONS, upsertPlatformActions, type ActionDefinition } from './actions.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from '../../test/grantFixtures3668.js';
import { listGrantsForWorker } from './read.js';

let w: World;
beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  w = await seedWorld();
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

const mintRun = (): Promise<AppRun> => db.appRun.create({ data: {
  id: generateId(), organizationId: w.orgId, appId: w.appId, agentId: w.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'x::m::flow:entry', status: 'RUNNING',
} as never });
const toolCtx = (run: AppRun) => ({ log: vi.fn(), db, run, principal: runContext(db, run) });
const live = () => ({ user_id: null, agent_id: w.agentId, activated_at: raw(`${DB_NOW} - interval '1 minute'`), max_uses: 3 });

/** Terms each action's row needs, as insertGrantUnguarded stores them (no create-door judging). */
const VALUES: Record<string, Record<string, unknown>> = {
  'act.described': { act: 'Read the Sentry logs of the project hadron-server' },
  'prod.read': { target: 'database', 'query-shape': 'counts' },
  'workers.staff': {},
  'app.members': {},
  'schedule.create': { entryNode: 'x'.repeat(10) },
};

describe('a run reads a grant of an action that never reaches runs as allowing nothing (#7737)', () => {
  it('the four actions carry the property, and no other platform action does', () => {
    expect([...RUN_UNREACHED_ACTIONS].sort()).toEqual(['act.described', 'app.members', 'prod.read', 'workers.staff']);
    expect(PLATFORM_ACTIONS.filter((a) => a.reachesRuns === false).map((a) => a.name).sort()).toEqual([...RUN_UNREACHED_ACTIONS].sort());
  });

  for (const action of ['act.described', 'prod.read', 'workers.staff', 'app.members']) {
    it(`${action}: the run reads allows false, its worker reads allows true`, async () => {
      const id = await insertGrantUnguarded(w, { ...live(), action, action_values: VALUES[action] });
      const out = await amalitListGrants.execute(toolCtx(await mintRun()), {}) as { grants: Array<{ id: string; allows: boolean }> };
      expect(out.grants.find((g) => g.id === id)?.allows).toBe(false);
      const seen = await listGrantsForWorker(db, { appId: w.appId, workerId: w.workerId }, {});
      expect(seen.items.find((g) => g.id === id)?.allows).toBe(true);
    });
  }

  it('an action without the property reads as before: allows true for the run', async () => {
    const id = await insertGrantUnguarded(w, { ...live(), action: 'schedule.create', action_values: VALUES['schedule.create'] });
    const out = await amalitListGrants.execute(toolCtx(await mintRun()), {}) as { grants: Array<{ id: string; allows: boolean }> };
    expect(out.grants.find((g) => g.id === id)?.allows).toBe(true);
  });

  it('every action that carries the property reads false for a run, by the property and not by its name', async () => {
    const ids: Record<string, string> = {};
    for (const a of PLATFORM_ACTIONS.filter((x) => x.reachesRuns === false)) ids[a.name] = await insertGrantUnguarded(w, { ...live(), action: a.name, action_values: VALUES[a.name] ?? {} });
    const out = await amalitListGrants.execute(toolCtx(await mintRun()), {}) as { grants: Array<{ id: string; allows: boolean }> };
    for (const [name, id] of Object.entries(ids)) expect(out.grants.find((g) => g.id === id)?.allows, name).toBe(false);
  });

  it('the exception is stated where a run reads it (amalit_list_grants) and on Grant.allows, naming each action', async () => {
    const { typeDefs } = await import('../../../../composition/api/graphql/schema/typeDefs.js');
    const sdl = Array.isArray(typeDefs) ? typeDefs.join('\n') : String(typeDefs);
    const allowsDescription = /"([^"\n]*)"\n\s*allows: Boolean!/.exec(sdl)?.[1] ?? '';
    expect(allowsDescription.length, 'the description of Grant.allows was found (a reformat of the SDL breaks this parse, not the wording)').toBeGreaterThan(0);
    for (const name of RUN_UNREACHED_ACTIONS) {
      expect(amalitListGrants.description, `amalit_list_grants names ${name}`).toContain(name);
      expect(allowsDescription, `Grant.allows names ${name}`).toContain(name);
    }
  });

  it('a definition that sets reachesRuns to anything but false is refused, naming the value', async () => {
    const base: ActionDefinition = { name: 'test.7737.bad', source: 'PLATFORM', parameters: [], tool: null, enforcement: 'RECORDED_ONLY', issuerRule: 'APP_MANAGER', summaryTemplate: 'x' };
    await expect(upsertPlatformActions(db, [{ ...base, reachesRuns: true as never }])).rejects.toThrow('action test.7737.bad: reachesRuns must be false or absent (got true)');
    await expect(upsertPlatformActions(db, [{ ...base, reachesRuns: 'no' as never }])).rejects.toThrow(/got "no"/);
  });
});
