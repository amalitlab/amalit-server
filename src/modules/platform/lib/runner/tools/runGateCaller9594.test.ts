/**
 * amalit-server#9594 (security F1 of #9539): every door of a run that asks the shared memory gate hands it one caller, the one
 * `runGateAuth` builds from the run principal: search (`filterReadableMemoryIds`), `amalit_read_node` (`canReadMemory` through
 * `runReadsNode`), `amalit_update_node` (`canReadMemory` through `loadFlowNode`) and `amalit_store_file` (`canWriteToMemory`).
 * The gates are spied on, never replaced: each door runs for real and the caller it passed is compared with the four fields of
 * the run written out here, so a change of one field in the builder, or a door that builds its own, fails.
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

let orgId: string, userId: string, appId: string, agentId: string;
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
  const memory = await db.memory.create({ data: { id: generateId(), urn: memoryUrn, name: 'notes', organizationId: orgId, class: 'knowledge',
    visibility: 'ORGANIZATION' } });
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'cellar', name: 'cellar note', content: 'cellar body' } });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('#9594 one caller for every run door', () => {
  it('search, read, update and store hand the gate the same four fields of the run, built by runGateAuth', async () => {
    const run = await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId, userId, triggerKind: 'MANUAL',
      entryNodeUrn: 'hrn:node:caller9594.example:flow:entry', status: 'RUNNING' } });
    const c: RunToolContext = { db, run, principal: runContext(db, run), log: vi.fn() };
    // Written out from the run, not from the builder: a builder that changes, drops or adds one field fails the comparison.
    const expected = { workerCredential: null, clientId: `${RUN_CLIENT_PREFIX}${run.id}`, userId, appId, organizationId: orgId };

    const search = vi.spyOn(accessControl, 'filterReadableMemoryIds');
    const read = vi.spyOn(accessControl, 'canReadMemory');
    const write = vi.spyOn(accessControl, 'canWriteToMemory');
    const built = vi.spyOn(runAuthoringModule, 'runGateAuth');
    vi.spyOn(objectStore, 'putObject').mockResolvedValue(undefined as never);
    const node = emitNodeUrnV2(memoryUrn, 'cellar');

    /** Runs one door and returns the caller its gate saw first, and whether `runGateAuth` built that very object from the principal. */
    async function callerOf(gate: typeof read | typeof search | typeof write, door: () => Promise<unknown>) {
      for (const spy of [search, read, write, built]) spy.mockClear();
      await door();
      expect(gate).toHaveBeenCalled();
      const caller = gate.mock.calls[0][1];
      const fromBuilder = built.mock.calls.some(([principal], i) => principal === c.principal && built.mock.results[i].value === caller);
      return { caller, fromBuilder };
    }

    const doors = {
      search: await callerOf(search, async () => {
        const { hits } = await amalitFindNodes.execute(c, { query: 'cellar', limit: 20 }) as { hits: { urn: string }[] };
        expect(hits.map(h => h.urn)).toContain(node); // the gate was asked and admitted, not skipped on an empty set
      }),
      update: await callerOf(read, () => amalitUpdateNode.execute(c, { urn: node, content: 'cellar body, updated' })),
      store: await callerOf(write, () => amalitStoreFile.execute(c, { urn: emitNodeUrnV2(memoryUrn, 'stored'), filename: 'f.txt', content: 'x' })),
      // `amalit_read_node` asks through `runReadsNode`, which calls the builder inside its own file (no spy sees that call).
      read: await callerOf(read, () => amalitReadNode.execute(c, { urn: node })),
    };
    for (const [name, { caller }] of Object.entries(doors)) expect(caller, name).toStrictEqual(expected);
    for (const name of ['search', 'update', 'store'] as const) expect(doors[name].fromBuilder, name).toBe(true);
    // The doors really ran: the update and the store both wrote.
    expect(await db.node.findFirst({ where: { loc: 'cellar' }, select: { content: true } })).toEqual({ content: 'cellar body, updated' });
    expect(await db.node.count({ where: { loc: 'stored', nodeType: 'reference' } })).toBe(1);
  });
});
