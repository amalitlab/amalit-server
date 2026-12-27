/**
 * amalit-server#8912: the bounded graph route, `GET /core/v1/graph/memories/:memoryId`, through the real app.
 *
 * Pins the issue's acceptance: the switch (off answers as an unknown path does), the order (most recent content change
 * first), the caps and `truncated` (set exactly when a cap cuts), the access cases (unreadable = missing, soft deletes,
 * edges only between returned nodes), the refusals (400, 429, cor:api:260:01's request id) and that no heavy column is
 * selected.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { graphViewOf, type GraphViewAnswer } from '../../modules/core/api/graphViewRoute.js';
import { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

let http: Server;
let base: string;
let reader: string;
let outsider: string;
let memoryId: string;
let otherMemoryId: string;

const ENV = ['GRAPH_VIEW_ROUTE_ENABLED', 'GRAPH_VIEW_MAX_NODES', 'GRAPH_VIEW_MAX_EDGES', 'WORKER_SESSION_CREDENTIAL_ENABLED'] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const address = http.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

beforeEach(async () => {
  await cleanDb(db);
  process.env.GRAPH_VIEW_ROUTE_ENABLED = 'true';
  delete process.env.GRAPH_VIEW_MAX_NODES;
  delete process.env.GRAPH_VIEW_MAX_EDGES;
  const org = await db.organization.create({ data: { name: 'Graph 8912', urn: 'graph8912.example' } });
  const otherOrg = await db.organization.create({ data: { name: 'Other 8912', urn: 'other8912.example' } });
  const member = await db.user.create({ data: { handle: 'g8912-member', roles: ['READER'] } });
  const stranger = await db.user.create({ data: { handle: 'g8912-stranger', roles: ['READER'] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: member.id, role: 'READER' },
    { organizationId: otherOrg.id, userId: stranger.id, role: 'OWNER' },
  ] });
  const tokenOf = async (userId: string) => {
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }));
    return `Bearer ${await signJwt({ sub: userId, roles: [], sid: signIn.id })}`;
  };
  reader = await tokenOf(member.id);
  outsider = await tokenOf(stranger.id);
  memoryId = (await db.memory.create({ data: { urn: 'graph8912.example:kb', name: 'kb', class: 'knowledge', organizationId: org.id } })).id;
  otherMemoryId = (await db.memory.create({ data: { urn: 'other8912.example:kb', name: 'kb', class: 'knowledge', organizationId: otherOrg.id } })).id;
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const get = (path: string, auth?: string) => fetch(`${base}${path}`, { headers: auth ? { authorization: auth } : {} });
const route = (id: string, query = '') => `/core/v1/graph/memories/${id}${query}`;
/** A 200 answer, typed as the route's own answer. */
const answer = async (path: string, auth?: string): Promise<GraphViewAnswer> => (await get(path, auth)).json() as Promise<GraphViewAnswer>;

/** Nodes `n0`… in `memory`, each with a distinct content time, `n0` the oldest. */
async function seed(count: number, memory = memoryId, prefix = 'n'): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, i));
    ids.push((await db.node.create({ data: { memoryId: memory, loc: `${prefix}${i}`, name: `${prefix}${i}`, nodeType: 'info', createdAt: at } })).id);
  }
  return ids;
}
const edge = (memory: string, sourceId: string, targetId: string, loc = `e-${generateId()}`) =>
  db.edge.create({ data: { memoryId: memory, sourceId, targetId, loc } });

describe('#8912: switch', () => {
  it('off: the answer equals an unknown path (status, body, content type)', async () => {
    process.env.GRAPH_VIEW_ROUTE_ENABLED = 'false';
    const off = await get(route(memoryId), reader);
    const unknown = await get(`/core/v1/graph/nothing-here/${memoryId}`, reader);
    expect(off.status).toBe(unknown.status);
    expect(off.headers.get('content-type')).toBe(unknown.headers.get('content-type'));
    expect((await off.text()).replace(route(memoryId), '<path>')).toBe((await unknown.text()).replace(`/core/v1/graph/nothing-here/${memoryId}`, '<path>'));
  });

  it('on: a readable memory answers 200 with the envelope', async () => {
    await seed(2);
    const res = await get(route(memoryId), reader);
    expect(res.status).toBe(200);
    const body = await res.json() as GraphViewAnswer;
    expect(Object.keys(body).sort()).toEqual(['edges', 'limits', 'nodes', 'truncated']);
    expect(body.limits).toEqual({ nodes: 5000, edges: 20000 });
    expect(Object.keys(body.nodes[0]).sort()).toEqual(['id', 'kind', 'name']);
  });
});

describe('#8912: order and caps', () => {
  it('returns the most recent nodes by content change, newest first; updated_at does not move a node', async () => {
    const [n0, n1, n2, n3] = await seed(4);
    // n0's content changed last: the node_content_change trigger moves content_changed_at to now, so it is the newest.
    await db.node.update({ where: { id: n0 }, data: { content: 'changed' } });
    // n1 is touched by housekeeping only (updated_at): it keeps its place.
    await db.$executeRaw`UPDATE nodes SET updated_at = now() WHERE id = ${n1}`;
    const body = await answer(route(memoryId, '?nodes=3'), reader);
    expect(body.nodes.map((n: { id: string }) => n.id)).toEqual([n0, n3, n2]);
  });

  it('truncated.nodes is set exactly when the cap cuts, not when the count equals it', async () => {
    await seed(3);
    expect((await answer(route(memoryId, '?nodes=3'), reader)).truncated.nodes).toBe(false);
    await seed(1, memoryId, 'late');
    const body = await answer(route(memoryId, '?nodes=3'), reader);
    expect(body.nodes).toHaveLength(3);
    expect(body.truncated.nodes).toBe(true);
  });

  it('truncated.edges is set exactly when the cap cuts, not when the count equals it', async () => {
    const [a, b, c] = await seed(3);
    await edge(memoryId, a, b);
    await edge(memoryId, b, c);
    expect((await answer(route(memoryId, '?edges=2'), reader)).truncated.edges).toBe(false);
    await edge(memoryId, a, c);
    const body = await answer(route(memoryId, '?edges=2'), reader);
    expect(body.edges).toHaveLength(2);
    expect(body.truncated.edges).toBe(true);
  });

  it('edges are index pairs into the node list, and only between returned nodes', async () => {
    const [a, b, c] = await seed(3);
    await edge(memoryId, c, b);
    await edge(memoryId, a, c); // a is the oldest and is cut by nodes=2
    const body = await answer(route(memoryId, '?nodes=2'), reader);
    const ids = body.nodes.map((n: { id: string }) => n.id);
    expect(ids).toEqual([c, b]);
    expect(body.edges).toEqual([[0, 1]]);
  });

  it('the ceilings come from the environment and a larger request is clamped to them', async () => {
    process.env.GRAPH_VIEW_MAX_NODES = '2';
    process.env.GRAPH_VIEW_MAX_EDGES = '1';
    await seed(3);
    const body = await answer(route(memoryId, '?nodes=100&edges=100'), reader);
    expect(body.limits).toEqual({ nodes: 2, edges: 1 });
    expect(body.nodes).toHaveLength(2);
    expect(body.truncated.nodes).toBe(true);
  });
});

describe('#8912: access', () => {
  const notFoundBody = async (res: Response) => {
    expect(res.status).toBe(404);
    const body = await res.json() as Record<string, unknown>;
    expect(body.requestId).toBe(res.headers.get('x-request-id'));
    return { ...body, requestId: '<id>' };
  };

  it('an unreadable memory answers exactly as a missing one, naming nothing the caller sent', async () => {
    await seed(1, otherMemoryId);
    const unreadable = await notFoundBody(await get(route(otherMemoryId), reader));
    const missing = await notFoundBody(await get(route(generateId()), reader));
    expect(unreadable).toEqual(missing);
    expect(unreadable).toEqual({ error: 'Memory not found.', code: 'MEMORY_NOT_FOUND', requestId: '<id>' });
    expect(JSON.stringify(unreadable)).not.toContain(otherMemoryId);
  });

  it('a soft-deleted memory answers as missing', async () => {
    await seed(1);
    await db.memory.update({ where: { id: memoryId }, data: { deletedAt: new Date() } });
    expect(await notFoundBody(await get(route(memoryId), reader))).toEqual(await notFoundBody(await get(route(generateId()), reader)));
  });

  it('soft-deleted nodes and soft-deleted edges never appear', async () => {
    const [a, b, c] = await seed(3);
    await db.node.update({ where: { id: c }, data: { deletedAt: new Date() } });
    const gone = await edge(memoryId, a, b);
    await db.edge.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    const body = await answer(route(memoryId), reader);
    expect(body.nodes.map((n: { id: string }) => n.id).sort()).toEqual([a, b].sort());
    expect(body.edges).toEqual([]);
  });

  it('an edge into another memory never appears, and nothing of its far node is returned', async () => {
    const [a] = await seed(1);
    const [far] = await seed(1, otherMemoryId, 'far');
    await edge(memoryId, a, far);
    const res = await get(route(memoryId), reader);
    const text = await res.text();
    expect(JSON.parse(text).edges).toEqual([]);
    expect(text).not.toContain(far);
  });

  it('the owner of the other memory reads it; the reader of this one gets its own memory only', async () => {
    await seed(1, otherMemoryId, 'far');
    expect((await get(route(otherMemoryId), outsider)).status).toBe(200);
    expect((await get(route(memoryId), outsider)).status).toBe(404);
  });

  it('a refused credential answers 401 with the request id', async () => {
    const res = await get(route(memoryId), 'Bearer not-a-token');
    expect(res.status).toBe(401);
    const body = await res.json() as { code: string; requestId: string };
    expect(body.code).toBe('UNAUTHENTICATED');
    expect(body.requestId).toBe(res.headers.get('x-request-id'));
  });
});

describe('#8912: refusals', () => {
  it('a malformed nodes= or edges= answers 400 INVALID_LIMIT without echoing the value', async () => {
    for (const q of ['?nodes=0', '?nodes=-1', '?nodes=1.5', '?nodes=abc', '?edges=1e3', '?nodes=%2012', '?nodes=1&nodes=2']) {
      const res = await get(route(memoryId, q), reader);
      expect(res.status, q).toBe(400);
      const body: unknown = await res.json();
      expect(body, q).toEqual({ error: 'nodes and edges must be positive whole numbers.', code: 'INVALID_LIMIT', requestId: res.headers.get('x-request-id') });
    }
  });

  it('over the rate: a bodiless 429 with Retry-After', async () => {
    let refused: Response | undefined;
    // 60 a minute; two windows admit at most 120, so a 429 comes within 121 calls even across a window boundary.
    for (let i = 0; i < 121 && !refused; i++) {
      const res = await get(route(memoryId), reader);
      if (res.status === 429) refused = res;
      else await res.arrayBuffer();
    }
    expect(refused).toBeDefined();
    expect(Number(refused!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused!.text()).toBe('');
  });
});

describe('#8912: no heavy column', () => {
  it('the route reads select no content, data, properties, description or abstract', async () => {
    const [a, b] = await seed(2);
    await edge(memoryId, a, b);
    const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    const statements: string[] = [];
    logged.$on('query', (event) => { statements.push(event.query); });
    try {
      const answer = await graphViewOf(logged, memoryId, { nodes: 10, edges: 10 });
      expect(answer.nodes).toHaveLength(2);
      expect(answer.edges).toHaveLength(1);
    } finally {
      await logged.$disconnect();
    }
    expect(statements.length).toBe(2);
    for (const sql of statements) expect(sql).not.toMatch(/\b(content|data|properties|description|abstract)\b/);
  });
});

/**
 * #7701 item 7: a worker session's credential reaches this route as it reaches `memoryNodes` (a listed door): the caller's
 * whole context goes to the shared gate, which narrows it to its App's organization. Its holder's other organization and
 * its holder's personal memory answer as missing ones.
 */
describe('#8912: a worker session credential', () => {
  it("reads its App's organization's memory, and not its holder's other organization or personal memory", async () => {
    process.env.WORKER_SESSION_CREDENTIAL_ENABLED = 'true';
    resetCredentialSwitchOnMemo();
    const home = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId!;
    const away = (await db.memory.findUniqueOrThrow({ where: { id: otherMemoryId } })).organizationId!;
    const holder = (await db.user.create({ data: { handle: 'g8912-holder', roles: ['READER'] } })).id;
    await db.orgMember.createMany({ data: [
      { organizationId: home, userId: holder, role: 'ADMIN' },
      { organizationId: away, userId: holder, role: 'ADMIN' },
    ] });
    const personal = (await db.memory.create({ data: { urn: 'graph8912.example:mine', name: 'mine', class: 'personal', organizationId: home, userId: holder } })).id;
    const appId = (await db.app.create({ data: { organizationId: home, name: 'Team', urn: 'graph8912.example:team' } })).id;
    await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
    const agent = await db.agent.create({ data: { organizationId: home, name: 'Engineer', urn: 'hrn:agent:graph8912:eng' } });
    await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
    await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const workingMemory = (await db.memory.create({ data: { urn: 'graph8912.example:ann', name: 'ann', class: 'app', organizationId: home, appId } })).id;
    const workerId = (await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'Ann', slug: 'ann', role: 'engineer', memoryId: workingMemory, heldByUserId: holder },
    })).id;
    await recordCredentialSwitchOn(db);
    const session = await (resolvers.Mutation as any).startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, { db, userId: holder, roles: ['READER'] } as Context);
    const credential = `Bearer ${(resolvers as any).Session.credential(session) as string}`;

    expect((await get(route(memoryId), credential)).status).toBe(200);
    const missing = await (await get(route(generateId()), credential)).json() as Record<string, unknown>;
    for (const id of [otherMemoryId, personal]) {
      const res = await get(route(id), credential);
      expect(res.status, id).toBe(404);
      expect({ ...(await res.json() as Record<string, unknown>), requestId: 0 }).toEqual({ ...missing, requestId: 0 });
    }
  });
});
