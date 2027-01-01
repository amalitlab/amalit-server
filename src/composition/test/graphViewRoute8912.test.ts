/**
 * amalit-server#8912: the bounded graph route, `GET /core/v1/graph/memories/:memoryId`, through the real app.
 *
 * Pins the issue's acceptance: the switch (off answers as an unknown path does), the order (most recent content change
 * first), the caps and `truncated` (set exactly when a cap cuts), the access cases (unreadable = missing, soft deletes,
 * edges only between returned nodes), the refusals (400, 429, cor:api:260:01's request id) and that no heavy column is
 * selected.
 */
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import { PrismaClient } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { GRAPH_VIEW_ADDRESS_PER_MINUTE, graphViewCeilings, graphViewOf, GraphViewConfigurationError, mountGraphViewRoute, requestedLimit, resetGraphViewAddressLimit, type GraphViewAnswer } from '../../modules/core/api/graphViewRoute.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey, type OAuthScope } from '../../modules/auth/middleware/auth.js';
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
  await resetGraphViewAddressLimit();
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

const get = (path: string, auth?: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers: { ...(auth ? { authorization: auth } : {}), ...headers } });
const route = (id: string, query = '') => `/core/v1/graph/memories/${id}${query}`;
/** A 200 answer, typed as the route's own answer. */
const answer = async (path: string, auth?: string): Promise<GraphViewAnswer> => (await get(path, auth)).json() as Promise<GraphViewAnswer>;

/**
 * amalit-server#9969: the budget of a row that sends 120 or more requests from one address before it asserts (vitest's 5 s default timed one out on a
 * loaded shard: the budget failed, not the code). A longer budget cannot let a slow loop straddle the limiter's own window: the address's count is
 * a fixed window of 60 s that starts at the address's FIRST counted request (express-rate-limit's MemoryStore keeps a `resetTime` per client and
 * recycles a client only when its own `resetTime` has passed; the store's interval only moves clients between its two maps, it resets no count), and
 * a row's budget starts at or before its first counted request. So a row still looping after 60 s has already failed by its budget before its window
 * could roll over and change an answer. No clock is needed.
 */
const LONG_LOOP_MS = 60_000;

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
  it('off: the answer equals an unknown path (status, body, every header but the request id and the date)', async () => {
    process.env.GRAPH_VIEW_ROUTE_ENABLED = 'false';
    // An unknown path of the same length, so a body that names the path has the same length too.
    const unknownPath = route(memoryId).replace('/memories/', '/memoriez/');
    expect(unknownPath.length).toBe(route(memoryId).length);
    const headersOf = (res: Response) => [...res.headers.entries()].filter(([k]) => k !== 'x-request-id' && k !== 'date');
    const off = await get(route(memoryId), reader);
    const unknown = await get(unknownPath, reader);
    expect(off.status).toBe(unknown.status);
    expect(headersOf(off)).toEqual(headersOf(unknown));
    expect((await off.text()).replace(route(memoryId), '<path>')).toBe((await unknown.text()).replace(unknownPath, '<path>'));
  });

  it('on: the answer is never cached (Cache-Control: no-store), a refusal included', async () => {
    expect((await get(route(memoryId), reader)).headers.get('cache-control')).toBe('no-store');
    expect((await get(route(generateId()), reader)).headers.get('cache-control')).toBe('no-store');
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

// #8943: the route serves GET and nothing else.
describe('#8943: HEAD and OPTIONS', () => {
  const unknown = (id: string) => `/core/v1/graph/memoriez/${id}`;
  const headersOf = (res: Response) => [...res.headers.entries()].filter(([k]) => k !== 'x-request-id' && k !== 'date');
  /** What the answer says, with the path it may name made equal: status, every header but the request id and the date, the body. */
  const shown = async (res: Response, path: string) => ({ status: res.status, headers: headersOf(res), body: (await res.text()).replace(path, '<path>') });
  const send = (method: string, path: string, auth?: string) => fetch(`${base}${path}`, { method, headers: auth ? { authorization: auth } : {} });
  /** Runs `fn` with the graph read watched: the number of reads of the nodes table it made (the read is the one `n.node_type` query). */
  const graphReadsDuring = async (fn: () => Promise<void>): Promise<number> => {
    const original = db.$queryRaw.bind(db);
    let reads = 0;
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation(((query: unknown, ...rest: unknown[]) => {
      if (typeof (query as { sql?: unknown }).sql === 'string' && (query as { sql: string }).sql.includes('n.node_type')) reads++;
      return (original as (...a: unknown[]) => unknown)(query, ...rest);
    }) as never);
    try { await fn(); } finally { spy.mockRestore(); }
    return reads;
  };

  it('HEAD is answered as an unknown path, and neither the address limit nor the caller limit counts it', async () => {
    // More than the address's 120 a minute: a counted HEAD would leave the GET after them a 429.
    for (let i = 0; i <= GRAPH_VIEW_ADDRESS_PER_MINUTE; i++) {
      expect((await fetch(`${base}${route(memoryId)}`, { method: 'HEAD', headers: { authorization: reader } })).status).toBe(404);
    }
    expect((await get(route(memoryId), reader)).status).toBe(200);
  }, LONG_LOOP_MS);

  it('HEAD does not read the graph (the 404 is not the only sign), and a GET does: the watch sees the read', async () => {
    await seed(2);
    expect(await graphReadsDuring(async () => { expect((await send('HEAD', route(memoryId), reader)).status).toBe(404); })).toBe(0);
    expect(await graphReadsDuring(async () => { expect((await send('GET', route(memoryId), reader)).status).toBe(200); })).toBe(1);
  });

  it('HEAD answers as HEAD on an unknown path, with a credential, a refused one and none', async () => {
    for (const auth of [reader, 'Bearer not-a-token', undefined]) {
      const there = await shown(await send('HEAD', route(memoryId), auth), route(memoryId));
      const nowhere = await shown(await send('HEAD', unknown(memoryId), auth), unknown(memoryId));
      expect(there, String(auth)).toEqual(nowhere);
      expect(there.status).toBe(404);
    }
  });

  // The route serves GET only: any other method is passed on, as on a path that does not exist. A method that reached the
  // limit or the read would answer 200/401/429 here, or count against the 120 an address has a minute.
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s is answered as an unknown path, reads nothing and counts against no limit', async (method) => {
    await seed(2);
    for (const auth of [reader, 'Bearer not-a-token', undefined]) {
      let there: unknown;
      let nowhere: unknown;
      const reads = await graphReadsDuring(async () => {
        there = await shown(await send(method, route(memoryId), auth), route(memoryId));
        nowhere = await shown(await send(method, unknown(memoryId), auth), unknown(memoryId));
      });
      expect(there, `${method} ${String(auth)}`).toEqual(nowhere);
      expect((there as { status: number }).status).toBe(404);
      expect(reads, `${method} ${String(auth)}`).toBe(0);
    }
    // More than the address's 120 a minute: a counted call would leave the GET after them a 429.
    for (let i = 0; i <= GRAPH_VIEW_ADDRESS_PER_MINUTE; i++) expect((await send(method, route(memoryId), reader)).status).toBe(404);
    expect((await get(route(memoryId), reader)).status).toBe(200);
  }, LONG_LOOP_MS);

  it.each(['true', 'false'])('with the switch %s, HEAD and OPTIONS on the mount alone answer as an unknown path (no Allow naming the route)', async (on) => {
    process.env.GRAPH_VIEW_ROUTE_ENABLED = on;
    // Without the server's CORS middleware, which answers every OPTIONS before any route: what the route itself adds.
    const app = express();
    mountGraphViewRoute(app, db);
    const bare = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => bare.once('listening', r));
    try {
      const at = `http://127.0.0.1:${(bare.address() as { port: number }).port}`;
      const seen = async (method: string, path: string) => {
        const res = await fetch(`${at}${path}`, { method });
        return { status: res.status, allow: res.headers.get('allow') };
      };
      for (const method of ['HEAD', 'OPTIONS']) {
        expect(await seen(method, route(memoryId)), method).toEqual(await seen(method, unknown(memoryId)));
      }
    } finally {
      await new Promise((r) => bare.close(r));
    }
  });

  it('a CORS preflight is answered the same on the route and on an unknown path, switched on or off', async () => {
    for (const on of ['true', 'false']) {
      process.env.GRAPH_VIEW_ROUTE_ENABLED = on;
      const preflight = (path: string) => fetch(`${base}${path}`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET' } });
      const [there, nowhere] = [await preflight(route(memoryId)), await preflight(unknown(memoryId))];
      expect([there.status, there.headers.get('access-control-allow-methods')]).toEqual([nowhere.status, nowhere.headers.get('access-control-allow-methods')]);
      expect(there.status).toBe(204);
      // Two nulls would be equal too: the value is there, and it is the server's own list, which names GET.
      expect(there.headers.get('access-control-allow-methods'), on).toMatch(/\bGET\b/);
    }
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

  it('nodes with the same content time come in id order, the larger id first', async () => {
    const at = new Date(Date.UTC(2026, 0, 2));
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push((await db.node.create({ data: { memoryId, loc: `tie${i}`, name: `tie${i}`, createdAt: at } })).id);
    const body = await answer(route(memoryId), reader);
    expect(body.nodes.map((n) => n.id)).toEqual([...ids].sort().reverse());
  });

  it('a request past any ceiling is clamped, however many digits it has', async () => {
    expect(requestedLimit('1' + '0'.repeat(40), 5000)).toBe(5000);
    expect(requestedLimit('10000000000', 20000)).toBe(20000);
    const body = await answer(route(memoryId, '?nodes=99999999999999999999&edges=99999999999999999999'), reader);
    expect(body.limits).toEqual({ nodes: 5000, edges: 20000 });
  });

  it('a malformed ceiling refuses (at mount, so boot refuses); an unset or empty one is the default', () => {
    for (const bad of ['0', '-1', '1.5', 'abc', ' 12', '12345678901']) {
      expect(() => graphViewCeilings({ GRAPH_VIEW_MAX_NODES: bad }), bad).toThrow(GraphViewConfigurationError);
      expect(() => graphViewCeilings({ GRAPH_VIEW_MAX_EDGES: bad }), bad).toThrow(GraphViewConfigurationError);
    }
    expect(graphViewCeilings({ GRAPH_VIEW_MAX_NODES: '', GRAPH_VIEW_MAX_EDGES: '' })).toEqual({ nodes: 5000, edges: 20000 });
    expect(graphViewCeilings({ GRAPH_VIEW_MAX_NODES: '7' })).toEqual({ nodes: 7, edges: 20000 });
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

  it('no credential reads as an anonymous caller: an organization memory answers as missing', async () => {
    expect(await notFoundBody(await get(route(memoryId)))).toEqual(await notFoundBody(await get(route(generateId()), reader)));
  });

  it('an OAuth credential limited to the MCP surface answers 403 FORBIDDEN, its reason after the fixed keys', async () => {
    const member = (await db.orgMember.findFirstOrThrow({ where: { role: 'READER' } })).userId;
    const key = (await mintUserApiKey(db, { userId: member, label: 'mcp', createdBy: member, issuedVia: 'test', oauthScopes: ['mcp'] as OAuthScope[] })).rawKey;
    const res = await get(route(memoryId), `Bearer ${key}`);
    expect(res.status).toBe(403);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({ code: 'FORBIDDEN', reason: 'OAUTH_SCOPE_INSUFFICIENT', requestId: res.headers.get('x-request-id') });
  });

  it('a billing-only principal answers 403 FORBIDDEN (cor:api:010:01), as on /graphql', async () => {
    const billing = await db.user.create({ data: { handle: 'g8912-billing', roles: ['BILLING'] } });
    const org = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId!;
    await db.orgMember.create({ data: { organizationId: org, userId: billing.id, role: 'READER' } });
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId: billing.id, method: 'email', passkeyId: null }));
    const res = await get(route(memoryId), `Bearer ${await signJwt({ sub: billing.id, roles: ['BILLING'], sid: signIn.id })}`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden', code: 'FORBIDDEN', requestId: res.headers.get('x-request-id') });
  });
});

/**
 * cor:aut:020:02: the session step that binds a named session is the composition's; this route does not run it, so a
 * request that names a session is refused outright and never served as if it named none (security seat F2 at e89d12b6).
 */
describe('#8912: a request that names a session', () => {
  let appKey: string;
  let shared: string;
  let sessionId: string;
  beforeEach(async () => {
    const org = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId!;
    const agent = await db.agent.create({ data: { organizationId: org, urn: 'graph8912.example:sb-agent', name: 'sb agent' } });
    const app = await db.app.create({ data: { organizationId: org, urn: 'graph8912.example:sb-app', name: 'sb app', appAgents: { create: { agentId: agent.id } } } });
    const sessionMemory = (await db.memory.create({ data: { organizationId: org, urn: 'graph8912.example:sb-session', name: 's', class: 'knowledge', appId: app.id } })).id;
    shared = (await db.memory.create({ data: { organizationId: org, urn: 'graph8912.example:sb-shared', name: 'sh', class: 'app', appId: app.id } })).id;
    sessionId = (await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, memoryId: sessionMemory } })).id;
    appKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(appKey), keyPreview: appKey.slice(-4) } });
    await seed(1, shared, 'sh');
  });
  const refused = async (res: Response) => {
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'This route does not take a session.', code: 'SESSION_NOT_ACCEPTED', requestId: res.headers.get('x-request-id') });
  };

  it("control: the App key with no session reads its App's shared memory", async () => {
    expect((await answer(route(shared), `Bearer ${appKey}`)).nodes).toHaveLength(1);
  });

  it("is refused with the key's own open session, on the shared memory and on the session's memory", async () => {
    await refused(await get(route(shared), `Bearer ${appKey}`, { 'x-amalit-session': sessionId }));
    const sessionMemory = (await db.session.findUniqueOrThrow({ where: { id: sessionId } })).memoryId!;
    await refused(await get(route(sessionMemory), `Bearer ${appKey}`, { 'x-amalit-session': sessionId }));
  });

  it('is refused with an unknown session, and under the old header name', async () => {
    await refused(await get(route(shared), `Bearer ${appKey}`, { 'x-amalit-session': generateId() }));
    await refused(await get(route(shared), `Bearer ${appKey}`, { 'x-hadron-session': sessionId }));
    await refused(await get(route(memoryId), reader, { 'x-amalit-session': generateId() }));
  });
});

describe('#8912: an unexpected fault', () => {
  it('answers 500 through the fault tail: the generic code, the request id, no detail', async () => {
    const original = db.$queryRaw.bind(db);
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation(((query: unknown, ...rest: unknown[]) => {
      if (typeof (query as { sql?: unknown }).sql === 'string' && (query as { sql: string }).sql.includes('n.node_type')) {
        return Promise.reject(new Error('graph8912 secret detail'));
      }
      return (original as (...a: unknown[]) => unknown)(query, ...rest);
    }) as never);
    try {
      const res = await get(route(memoryId), reader);
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain('graph8912 secret detail');
      expect(JSON.parse(text)).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', requestId: res.headers.get('x-request-id') });
    } finally {
      spy.mockRestore();
    }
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

  /** Calls until a 429, at most 121 (two windows admit at most 120); the statuses before it. */
  const untilRefused = async (auth: string): Promise<{ before: number[]; refused?: Response }> => {
    const before: number[] = [];
    for (let i = 0; i < 121; i++) {
      const res = await get(route(memoryId), auth);
      if (res.status === 429) return { before, refused: res };
      before.push(res.status);
      await res.arrayBuffer();
    }
    return { before };
  };

  it('over the rate: the first 60 are served, then a bodiless 429 with Retry-After; another caller is unaffected', async () => {
    const { before, refused } = await untilRefused(reader);
    expect(before.length).toBeGreaterThanOrEqual(60);
    expect(before.every((status) => status === 200)).toBe(true);
    expect(refused).toBeDefined();
    expect(Number(refused!.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await refused!.text()).toBe('');
    // Another caller is unaffected: judged on its own principal, not on how much of the ADDRESS's 120 a minute this file's
    // earlier calls (and a loaded shard's slow ones, which can straddle a window edge) have already spent. The address
    // limit is cleared first so the half is deterministic; the address limit itself is pinned in the next test.
    await resetGraphViewAddressLimit();
    expect((await get(route(otherMemoryId), outsider)).status).toBe(200);
  }, LONG_LOOP_MS);

  it('an address over 120 a minute is refused before its credential is read: a fresh principal, and a bad token, get 429', async () => {
    const org = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId!;
    const tokens: string[] = [];
    for (let u = 0; u < 3; u++) {
      const user = await db.user.create({ data: { handle: `g8912-addr${u}`, roles: ['READER'] } });
      await db.orgMember.create({ data: { organizationId: org, userId: user.id, role: 'READER' } });
      const signIn = await db.$transaction((tx) => createSignIn(tx, { userId: user.id, method: 'email', passkeyId: null }));
      tokens.push(`Bearer ${await signJwt({ sub: user.id, roles: [], sid: signIn.id })}`);
    }
    // 40 each: under the per-principal 60, 120 in all from this address.
    for (let i = 0; i < 120; i++) {
      const res = await get(route(memoryId), tokens[i % 3]);
      expect(res.status, `call ${i}`).toBe(200);
      await res.arrayBuffer();
    }
    // The refused request does nothing after its 429 (LOCAL delta P2 at 913b188c): no database admission runs, and no
    // bucket row is written for the fresh principal. Work after the answer would be asynchronous, so wait before judging.
    const bucketsBefore = await db.rateLimitBucket.count();
    const transactions = vi.spyOn(db, '$transaction');
    let fresh: Response;
    try {
      fresh = await get(route(memoryId), reader);
      await new Promise((r) => setTimeout(r, 300));
      expect(transactions).not.toHaveBeenCalled();
    } finally {
      transactions.mockRestore();
    }
    expect(await db.rateLimitBucket.count()).toBe(bucketsBefore);
    expect(fresh.status).toBe(429);
    expect(fresh.headers.get('retry-after')).toBe('60');
    expect(await fresh.text()).toBe('');
    // A bad token would answer 401 if its credential were read; the address limit answers first.
    expect((await get(route(memoryId), 'Bearer not-a-token')).status).toBe(429);
  }, LONG_LOOP_MS);

  it('a refused credential is counted too, per client address, before its 401', async () => {
    const { before, refused } = await untilRefused('Bearer not-a-token');
    expect(before.length).toBeGreaterThanOrEqual(60);
    expect(before.every((status) => status === 401)).toBe(true);
    expect(refused).toBeDefined();
    expect(await refused!.text()).toBe('');
    // A signed-in caller from the same address is counted by its principal, not the address.
    expect((await get(route(memoryId), reader)).status).toBe(200);
  }, LONG_LOOP_MS);
});

describe('#8912: no heavy column', () => {
  it('the route reads select no content, data, properties, description or abstract', async () => {
    const [a, b] = await seed(2);
    await edge(memoryId, a, b);
    const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
    const statements: string[] = [];
    logged.$on('query', (event) => { statements.push(event.query); });
    try {
      const read = await graphViewOf(logged, memoryId, { nodes: 10, edges: 10 });
      expect(read.nodes).toHaveLength(2);
      expect(read.edges).toHaveLength(1);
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
