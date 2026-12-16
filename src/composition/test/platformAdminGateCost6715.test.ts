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
import { canReadMemory, getAccessibleMemoryIds } from '../../modules/core/mcp/access-control.js';
import { getAccessibleMemoryIds as gqlAccessibleMemoryIds } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { QueryCount3638 } from '../../shared/test/diagnostics/queryCount3638.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import type { Context } from '../api/graphql/schema/resolvers.js';

const AGENTS_PER_ORG = 10;
const KNOWLEDGE_PER_ORG = 20;
const UNITS = 4;

/** A client that reports each statement, so the counter sees what a gate sends. */
const loggedClient = () => new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
let logged: ReturnType<typeof loggedClient>;
const counter = new QueryCount3638();
let pat: { id: string };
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
  for (let k = 0; k < KNOWLEDGE_PER_ORG; k++) {
    await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: `k${u}-${k}`, urn: `${org.id.toLowerCase()}:k${k}`, organizationId: org.id, visibility: 'ORGANIZATION' } });
  }
  const owner = await user(`owner${u}`);
  const sys = await db.memory.create({ data: { id: generateId(), class: 'system', name: `psys${u}`, urn: `p${u}-${generateId().toLowerCase()}:sys`, ownerUserId: owner.id } });
  await db.agent.create({ data: { id: generateId(), name: `N${u}`, urn: `p${u}-${generateId().toLowerCase()}:n`, ownerUserId: owner.id, systemMemoryId: sys.id } });
}

const padmin = () => ({ userId: pat.id, roles: ['ADMIN'], clientId: `user:${pat.id}`, signInCredential: true }) as unknown as AuthContext;

async function statements(f: () => Promise<unknown>): Promise<number> {
  await f();
  counter.begin();
  await f();
  return counter.end().sqlCount;
}

/** The four costs Peter's task names, at the world's current size. */
async function costs() {
  const auth = padmin();
  const ctx = { ...auth, db: logged } as unknown as Context;
  return {
    mcpAccessibleIds: await statements(() => getAccessibleMemoryIds(logged as never, auth)),
    gqlAccessibleIds: await statements(() => gqlAccessibleMemoryIds(ctx)),
    pointRead: await statements(() => canReadMemory(logged as never, auth, orgAgentSystemIds[0])),
    twentyPointReads: await statements(async () => {
      for (const id of orgAgentSystemIds.slice(0, 20)) await canReadMemory(logged as never, auth, id);
    }),
  };
}

beforeAll(async () => {
  await cleanDb(db);
  logged = loggedClient();
  logged.$on('query', (e) => counter.record(e.query));
  pat = await user('pat', ['ADMIN']);
}, 600_000);

describe('#6715 a platform admin\'s memory read gates cost the same at any number of memories', () => {
  it('MCP and GraphQL getAccessibleMemoryIds, one point read and 20 point reads of org Agents\' instructions', async () => {
    for (let i = 0; i < UNITS; i++) await grow();
    const small = await costs();
    for (let i = 0; i < UNITS; i++) await grow();
    const large = await costs();
    expect(large, JSON.stringify({ small, large })).toEqual(small);
    await logged.$disconnect();
  }, 600_000);
});
