/**
 * amalit-server#9594 (security F1 of #9539): every door of a run that asks the shared memory gate hands it one caller, the one
 * `runGateAuth` builds from the run principal: search (`filterReadableMemoryIds`), `amalit_read_node` (`canReadMemory` through
 * `runReadsNode`), `amalit_update_node` (`canReadMemory` through `loadFlowNode`) and `amalit_store_file` (`canWriteToMemory`).
 * The gates are spied on, never replaced: each door runs for real. The caller a door hands its gate is the first call after
 * `runGateAuth` built it, compared with the four fields of the run written out here, so a change of one field in the builder, or
 * a door that builds its own, fails. The number of gate calls per door is pinned too: the calls after the first are core's (search's set, the store's write path), asked
 * under the full principal inside the write or the search it runs (not the run door), and a door that starts asking one more time
 * fails the count and must be read here. Limits: `amalit_read_node` builds its caller inside `runAuthoring`, where no spy sees it,
 * so its caller is compared by value only, never shown to come from `runGateAuth`. Two runs: one for a person, one for nobody
 * (the run row's `userId` is null, its principal carries none: `userId` stays `undefined`, never the App's user or a member's); the second run's write doors are refused, and still ask
 * the gate with the run's caller.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import * as accessControl from '../../../../core/mcp/access-control.js';
import * as objectStore from '../../../../core/integrations/objectstore/index.js';
import { RUN_CLIENT_PREFIX } from '../../../../auth/lib/auth/runPrincipal.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import * as runAuthoringModule from '../runAuthoring.js';
import { amalitFindNodes } from './memorySearchTools.js';
import { amalitReadNode, amalitUpdateNode } from './nodeTools.js';
import { amalitStoreFile } from './storeTools.js';
import type { RunToolContext } from './types.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let orgId: string, userId: string, appId: string, agentId: string, memoryId: string;
const memoryUrn = 'caller9594.example:notes';

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'caller9594', urn: 'caller9594.example' } })).id;
  userId = (await db.user.create({ data: { id: generateId(), githubId: 95941, githubUsername: 'caller9594', handle: 'caller9594', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'Caller9594', urn: 'caller9594.example:app', organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'Caller9594', urn: 'caller9594.example:agent', organizationId: orgId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  // The App's own memory, which the run's Agent reads and writes: every door below admits, so each one reaches its gate and acts.
  const memory = await db.memory.create({ data: { id: generateId(), urn: memoryUrn, name: 'notes', organizationId: orgId, class: 'app', appId } });
  memoryId = memory.id;
  await db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read-write' } });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'cellar', name: 'cellar note', content: 'cellar body' } });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('#9594 one caller for every run door', () => {
  it.each([
    ['a run for a person', true, { search: 2, update: 1, store: 3, read: 1 }],
    ['a run for nobody: the write doors are refused', false, { search: 1, update: 1, store: 1, read: 1 }],
  ] as const)('%s: search, read, update and store hand the gate the same four fields of the run, built by runGateAuth', async (_label, withUser, counts) => {
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId, userId: withUser ? userId : null, triggerKind: 'MANUAL',
      entryNodeUrn: 'hrn:node:caller9594.example:flow:entry', status: 'RUNNING' } });
    const c: RunToolContext = { db, run, principal: runContext(db, run), log: vi.fn() };
    // Written out from the run, not from the builder: a builder that changes, drops or adds one field fails the comparison.
    const expected = { workerCredential: null, clientId: `${RUN_CLIENT_PREFIX}${run.id}`, userId: withUser ? userId : undefined, appId, organizationId: orgId };

    const search = vi.spyOn(accessControl, 'filterReadableMemoryIds');
    const read = vi.spyOn(accessControl, 'canReadMemory');
    const write = vi.spyOn(accessControl, 'canWriteToMemory');
    const built = vi.spyOn(runAuthoringModule, 'runGateAuth');
    vi.spyOn(objectStore, 'putObject').mockResolvedValue(undefined as never);
    const node = emitNodeUrnV2(memoryUrn, 'cellar');

    /**
     * Runs one door and returns the caller it handed its gate, as plain values (a call's arguments include the database client,
     * which no assertion may print), whether `runGateAuth` built that very object from the run's principal, and how many times it
     * asked the gate after it built its caller. The door's own call is the first of those: core asks the same gate again, under the
     * full principal, inside the search or the write it runs, which is not the run door (so those later calls are counted, not read).
     * `amalit_read_node` builds inside `runAuthoring`, where no spy sees it, and asks first: all its calls count. A door that must
     * be refused (`refused`) still asks its gate first.
     */
    async function callerOf(gate: typeof read | typeof search | typeof write, door: () => Promise<unknown>, afterBuilder = true, refused = false) {
      for (const spy of [search, read, write, built]) spy.mockClear();
      if (refused) await expect(door()).rejects.toThrow(); else await door();
      const since = afterBuilder ? (built.mock.invocationCallOrder[0] ?? Infinity) : 0;
      const at = gate.mock.invocationCallOrder.findIndex(order => order > since);
      const calls = gate.mock.invocationCallOrder.filter(order => order > since).length;
      expect(at, 'the door built its caller and asked its gate').toBeGreaterThanOrEqual(0);
      const caller = gate.mock.calls[at][1] as unknown as Record<string, unknown>;
      // Search hands the builder a cache-free copy of the principal (`withoutRequestCaches`), so the run is matched by its client id.
      const fromBuilder = built.mock.calls.some(([principal], i) => principal.clientId === c.principal.clientId && built.mock.results[i].value === caller);
      const keys = Object.keys(caller).sort();
      return { keys, calls, caller: Object.fromEntries(keys.map(k => [k, typeof caller[k] === 'object' && caller[k] !== null ? '[object]' : caller[k]])), fromBuilder };
    }

    const doors = {
      search: await callerOf(search, async () => {
        const { hits } = await amalitFindNodes.execute(c, { query: 'cellar', limit: 20 }) as { hits: { urn: string }[] };
        expect(hits.map(h => h.urn)).toContain(node); // the gate was asked and admitted, not skipped on an empty set
      }),
      update: await callerOf(read, () => amalitUpdateNode.execute(c, { urn: node, content: 'cellar body, updated' }), true, !withUser),
      store: await callerOf(write, () => amalitStoreFile.execute(c, { urn: emitNodeUrnV2(memoryUrn, 'stored'), filename: 'f.txt', content: 'x' }), true, !withUser),
      read: await callerOf(read, () => amalitReadNode.execute(c, { urn: node }), false),
    };
    for (const [name, { keys, caller }] of Object.entries(doors)) {
      expect(keys, name).toEqual(Object.keys(expected).sort()); // no field dropped or added
      expect(caller, name).toEqual(expected);
    }
    for (const name of ['search', 'update', 'store'] as const) expect(doors[name].fromBuilder, name).toBe(true);
    for (const name of ['search', 'update', 'store', 'read'] as const) expect(doors[name].calls, `${name}: gate calls after its caller was built`).toBe(counts[name]);
    // A person's run: the doors really ran, the update and the store both wrote. Nobody's run: both were refused and wrote nothing.
    expect(await db.node.findUnique({ where: { loc_memoryId: { loc: 'cellar', memoryId } }, select: { content: true } })).toEqual({ content: withUser ? 'cellar body, updated' : 'cellar body' });
    expect(await db.node.count({ where: { memoryId, loc: 'stored', nodeType: 'reference' } })).toBe(withUser ? 1 : 0);
  });
});
