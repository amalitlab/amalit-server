/**
 * #6715 fix forward (task AT0.14574.3): what a platform ADMIN's memory read gates cost, pinned by the number of statements
 * they send. #6826 took the platform role off an Agent's instructions; as merged, a platform admin's MCP
 * `getAccessibleMemoryIds` judged every live memory row by row (an install memory costs a query of its own) and a point read
 * of an Agent's instructions built the caller's whole access map for each memory. Production node reads slowed down after it
 * was deployed (PR #6826 comment 7774950769) and it was reverted (#7014). Nothing pinned the cost before.
 *
 * The world grows in equal units (an organization with Agents, an App that installs them, knowledge, a person-owned Agent).
 * Each gate is measured at one unit count and again at twice it: the statement count must not change, so it does not grow
 * with the number of memories. The counter sees what the gate sends through the client it is given (QueryCount3638).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { canReadMemory, filterReadableMemoryIds, getAccessibleMemoryIds } from '../../modules/core/mcp/access-control.js';
import { withMemoryAccessMemo } from '../../modules/core/lib/auth/memoryAccessMemo.js';
import { getAccessibleMemoryIds as gqlAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { QueryCount3638 } from '../../shared/test/diagnostics/queryCount3638.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import type { Context } from '../api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';

const AGENTS_PER_ORG = 10;
const KNOWLEDGE_PER_ORG = 20;
const UNITS = 4;

/** A client that reports each statement, so the counter sees what a gate sends. */
const loggedClient = () => new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
let logged: ReturnType<typeof loggedClient>;
const counter = new QueryCount3638();
let pat: { id: string };
/** A platform ADMIN who is also an ADMIN of the first organization, so she manages its Agents. */
let mia: { id: string };
let units = 0;
const orgAgentSystemIds: string[] = [];

const user = async (name: string, roles: string[] = ['READER']) =>
  db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-8).toLowerCase()}`, roles: roles as any } });

/** One unit: an organization with Agents (each a system memory), an App that installs every one of them (an install memory
 * each), knowledge memories, and a person-owned Agent. */
async function grow(): Promise<void> {
  const u = units++;
  const org = await db.organization.create({ data: { id: generateId(), name: `Org${u}`, urn: `org${u}-${generateId().toLowerCase()}.example` } });
  const { app } = await createDbAppWithKey(db, `app-${u}`, org.id);
  for (let a = 0; a < AGENTS_PER_ORG; a++) {
    const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: `sys${u}-${a}`, urn: `${org.id.toLowerCase()}:sys${a}`, organizationId: org.id } });
    const agent = await db.agent.create({ data: { id: generateId(), name: `R${u}-${a}`, urn: `${org.id.toLowerCase()}:r${a}`, organizationId: org.id, systemMemoryId: sys.id } });
    orgAgentSystemIds.push(sys.id);
    await createDbAppAgent(db, app.id, agent.id);
    await db.memory.create({ data: {
      id: generateId(), class: 'system', name: `inst${u}-${a}`, urn: `${org.id.toLowerCase()}:inst${a}`, organizationId: org.id,
      appId: app.id, installOfAgentId: agent.id, isInstallMemory: true,
    } });
  }
  // #7039 BLIND P2-4 (Jamir; ruling 7782280237): the other row kinds a gate may judge row by row, one of each per unit: the
  // App's team space (its own app-class row, isTeamSpaceRow), a Worker's memory, a session's memory, a member's personal
  // memory in the App and a group memory.
  const firstAgent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id }, select: { id: true } });
  const member = await user(`member${u}`);
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  await db.memory.create({ data: { id: generateId(), class: 'app', name: `team${u}`, urn: `${org.id.toLowerCase()}:team-space`, organizationId: org.id, appId: app.id } });
  const workerMem = await db.memory.create({ data: { id: generateId(), class: 'app', name: `wm${u}`, urn: `${org.id.toLowerCase()}:wm`, organizationId: org.id, appId: app.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: firstAgent.id, name: `W${u}`, slug: `w${u}`, memoryId: workerMem.id } as never, select: { id: true } });
  const sessionMem = await db.memory.create({ data: { id: generateId(), class: 'app', name: `sm${u}`, urn: `${org.id.toLowerCase()}:sm`, organizationId: org.id, appId: app.id } });
  await db.session.create({ data: { id: generateId(), appId: app.id, workerId: worker.id, agentId: firstAgent.id, userId: member.id, memoryId: sessionMem.id } as never });
  await db.memory.create({ data: { id: generateId(), class: 'personal', name: `pm${u}`, urn: `${org.id.toLowerCase()}:pm`, organizationId: org.id, appId: app.id, userId: member.id, userMemoryOfAgentId: firstAgent.id } as never });
  await db.memory.create({ data: { id: generateId(), class: 'group', visibility: 'GROUP', name: `g${u}`, urn: `${org.id.toLowerCase()}:g`, organizationId: org.id } });
  for (let k = 0; k < KNOWLEDGE_PER_ORG; k++) {
    await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: `k${u}-${k}`, urn: `${org.id.toLowerCase()}:k${k}`, organizationId: org.id, visibility: 'ORGANIZATION' } });
  }
  const owner = await user(`owner${u}`);
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: `psys${u}`, urn: `p${u}-${generateId().toLowerCase()}:sys`, ownerUserId: owner.id } });
  await db.agent.create({ data: { id: generateId(), name: `N${u}`, urn: `p${u}-${generateId().toLowerCase()}:n`, ownerUserId: owner.id, systemMemoryId: sys.id } });
}

const asAdmin = (id: string) => ({ userId: id, roles: ['ADMIN'], clientId: `user:${id}`, signInCredential: true }) as unknown as AuthContext;
const padmin = () => ({ userId: pat.id, roles: ['ADMIN'], clientId: `user:${pat.id}`, signInCredential: true }) as unknown as AuthContext;

async function statements(f: () => Promise<unknown>): Promise<number> {
  await f();
  counter.begin();
  await f();
  return counter.end().sqlCount;
}

/** The four costs Peter's task names, at the world's current size. Point reads run as an MCP tool call runs them: inside
 * one access-map memo (`withMemoryAccessMemo`, opened per call at the dispatch boundary). Pat manages none of the Agents,
 * so every point read needs the access map. */
async function costs() {
  const auth = padmin();
  const ctx = { ...auth, db: logged } as unknown as Context;
  const read = (ids: string[]) => withMemoryAccessMemo(async () => { for (const id of ids) await canReadMemory(logged as never, auth, id); });
  return {
    mcpAccessibleIds: await statements(() => getAccessibleMemoryIds(logged as never, auth)),
    gqlAccessibleIds: await statements(() => gqlAccessibleMemoryIds(ctx)),
    pointRead: await statements(() => read(orgAgentSystemIds.slice(0, 1))),
    // #7039 BLIND P2-4 (Jamir): Pat's GraphQL point read of an Agent's instructions he does not manage, as `node(ref:)`
    // asks it: about one access map, what any other caller pays (accepted, ruling 7782280237), and flat in the world size.
    gqlPointRead: await statements(() => gqlAccessibleMemoryIds({ ...auth, db: logged } as unknown as Context, orgAgentSystemIds[0])),
    twentyPointReads: await statements(() => read(orgAgentSystemIds.slice(0, 20))),
    twoCallsOfOneRead: await statements(async () => { await read(orgAgentSystemIds.slice(0, 1)); await read(orgAgentSystemIds.slice(0, 1)); }),
    // Mia manages the Agent: neither the MCP batch nor the GraphQL point read (what `hadron node get` asks) builds a map.
    managerBatchRead: await statements(() => filterReadableMemoryIds(logged as never, asAdmin(mia.id), [orgAgentSystemIds[0]])),
    managerGqlPointRead: await statements(() => gqlAccessibleMemoryIds({ ...asAdmin(mia.id), db: logged } as unknown as Context, orgAgentSystemIds[0])),
  };
}

beforeAll(async () => {
  await cleanDb(db);
  logged = loggedClient();
  logged.$on('query', (e) => counter.record(e.query));
  pat = await user('pat', ['ADMIN']);
  mia = await user('mia', ['ADMIN']);
}, 600_000);

describe('#6715 a platform admin\'s memory read gates cost the same at any number of memories', () => {
  it('MCP and GraphQL getAccessibleMemoryIds, one point read and 20 point reads of org Agents\' instructions', async () => {
    for (let i = 0; i < UNITS; i++) await grow();
    const org0 = await db.memory.findUniqueOrThrow({ where: { id: orgAgentSystemIds[0] }, select: { organizationId: true } });
    await db.orgMember.create({ data: { organizationId: org0.organizationId!, userId: mia.id, role: 'ADMIN' } });
    const small = await costs();
    for (let i = 0; i < UNITS; i++) await grow();
    const large = await costs();
    expect(large, JSON.stringify({ small, large })).toEqual(small);
    // One call builds the access map once: each further read of an Agent's instructions in it costs a few statements of
    // its own (the row, whether it is a definition, whether Pat manages it), not another map.
    expect((large.twentyPointReads - large.pointRead) / 19, JSON.stringify(large)).toBeLessThanOrEqual(4);
    // And the memo never outlives its call: two calls build two maps.
    expect(large.twoCallsOfOneRead, JSON.stringify(large)).toBe(2 * large.pointRead);
    // A manager's read of the Agent's instructions is a handful of statements, well under one access map.
    expect(large.managerBatchRead, JSON.stringify(large)).toBeLessThan(large.pointRead / 2);
    expect(large.managerGqlPointRead, JSON.stringify(large)).toBeLessThan(large.pointRead / 2);
    await logged.$disconnect();
  }, 600_000);
});
