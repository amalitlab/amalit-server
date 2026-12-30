/**
 * cor:aut:020:02: an App key that is bound to a session stays confined to that session's memory on every MCP tool that
 * hands a GraphQL resolver a context it built by hand (`core/mcp/callContext.ts`), however the session was named.
 *
 * A pure App key gets its session binding into those contexts twice, from `mcpContextSessionFields` and again from the
 * `mcpDelegatedPrincipal` spread that closes each builder. Dropping either alone changes no value, so the unit pins on the
 * builders (`callContext7770.test.ts`, `requestSession122.test.ts`) cannot tell that both are gone. This file pins what the
 * resolver does with the binding it is handed: over the real HTTP server, one key opens a connection that names no session,
 * names session S only on a later request (or only on `initialize`), and the object tool and the scope tool must answer
 * for S's memory alone. The control is the same key with no session at all, which reaches the App's other memory: the
 * confinement is the session's, not a property of the fixture. A later request that names another session is answered for
 * that one; one naming a session that is missing or another App's is refused, on `initialize` as on a later request, and
 * a refused request leaves the connection's own binding as it was; and a name given on one request is not kept for the
 * next (cor:acl:010:04).
 *
 * The three tools called here are one for each builder of `callContext.ts`: `amalit_find_objects` (`mcpObjectCtx`),
 * `amalit_scope_explain` (`mcpScopeCtx`, which `mcpRecoveryCtx` and `mcpValidationReadCtx` extend) and
 * `amalit_create_review` (`mcpDoorCtx`). The contexts that tool files build inline around `mcpDelegatedPrincipal` are not
 * exercised here.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

type Memory = { id: string; urn: string };

interface World {
  rawKey: string;
  orgId: string;
  orgUrn: string;
  agentId: string;
  sessionId: string;
  otherSessionId: string;
  scopeId: string;
  sessionMemory: Memory;
  otherSessionMemory: Memory;
  sharedMemory: Memory;
}

let server: Server;
let base: string;
let world: World;
let nextRpcId = 1;
const openConnections: string[] = [];

/** The one object type every memory here declares, so the object tool can read its records. */
const RECORD_SCHEMA = { objectTypes: { rec: { fields: { label: { type: 'text' } } } } };

/** The MCP transport's own session id (one connection), not an App session: that one is named in `SESSION_HEADER`. */
const CONNECTION_HEADER = 'mcp-session-id';
const SESSION_HEADER = 'x-amalit-session';
const REQUEST_TIMEOUT_MS = 30_000;

beforeAll(async () => {
  server = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: `sb-${n}`, urn: `sb-${n}.example` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:sb-agent`, name: 'sb agent' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:sb-app`, name: 'sb app', appAgents: { create: { agentId: agent.id } } } });

  // The classes differ on purpose. With no session, the App key reaches its App's `app` memory (`shared-mem`) and not a
  // `knowledge` memory of the same App: only a session bound to that memory gives it (the control below shows both).
  const memory = async (slug: string, cls: 'knowledge' | 'app'): Promise<Memory> => {
    const created = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: cls, appId: app.id, schema: RECORD_SCHEMA },
      select: { id: true, urn: true },
    });
    return { id: created.id, urn: created.urn! };
  };
  const sessionMemory = await memory('session-mem', 'knowledge');
  const otherSessionMemory = await memory('other-session-mem', 'knowledge');
  const sharedMemory = await memory('shared-mem', 'app');
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, memoryId: sessionMemory.id } });
  const otherSession = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, memoryId: otherSessionMemory.id } });

  for (const [m, label] of [[sessionMemory, 'in-session'], [otherSessionMemory, 'in-other-session'], [sharedMemory, 'in-shared']] as const) {
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:one', name: label, objectType: 'rec', data: {}, properties: { label } } });
  }

  const scope = await db.scope.create({ data: { name: 'binding-pin', appId: app.id } });
  await db.scopeMemory.createMany({ data: [{ scopeId: scope.id, memoryId: sessionMemory.id, position: 0 }, { scopeId: scope.id, memoryId: sharedMemory.id, position: 1 }] });

  const rawKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(rawKey), keyPreview: rawKey.slice(-4) } });
  world = { rawKey, orgId: org.id, orgUrn: org.urn, agentId: agent.id, sessionId: session.id, otherSessionId: otherSession.id, scopeId: scope.id, sessionMemory, otherSessionMemory, sharedMemory };
});

afterEach(async () => {
  // Every connection is closed before anything is asserted, so one failed close neither leaves the others open nor hides
  // behind them.
  const closes = await Promise.allSettled(openConnections.splice(0).map(async (connection) => {
    const closed = await fetch(`${base}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${world.rawKey}`, [CONNECTION_HEADER]: connection },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await closed.text();
    return closed.status;
  }));
  expect(closes).toEqual(closes.map(() => ({ status: 'fulfilled', value: 200 })));
});

const post = (body: unknown, headers: Record<string, string>) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { authorization: `Bearer ${world.rawKey}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
});

interface RpcAnswer {
  id?: number;
  error?: unknown;
  result?: { content?: Array<{ text?: string }> };
}

/** The JSON-RPC answer to request `id`, from a plain JSON body or from the event stream's frame that carries that id. */
async function answerTo(res: Response, id: number): Promise<RpcAnswer> {
  const body = await res.text();
  expect(res.status, body).toBe(200);
  const frames = res.headers.get('content-type')?.startsWith('application/json')
    ? [body]
    : body.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter((data) => data !== '');
  const answer = frames.map((f) => JSON.parse(f) as RpcAnswer).find((f) => f.id === id);
  if (!answer || answer.error) throw new Error(`no result for request ${id}: ${body}`);
  return answer;
}

/** A connection opened with `initialize`, which names a session only when `sessionOnInitialize` is given. */
async function connect(sessionOnInitialize?: string): Promise<string> {
  const id = nextRpcId++;
  const opened = await post(
    { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'binding-pin', version: '1' } } },
    sessionOnInitialize ? { [SESSION_HEADER]: sessionOnInitialize } : {},
  );
  await answerTo(opened, id);
  const connection = opened.headers.get(CONNECTION_HEADER);
  expect(connection).toBeTruthy();
  openConnections.push(connection!);
  const initialized = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { [CONNECTION_HEADER]: connection! });
  await initialized.text();
  expect(initialized.status).toBe(202);
  return connection!;
}

/** One tool call on a connection; `session` is the session this request names, if any. A tool's refusal is its text. */
async function call(connection: string, tool: string, args: Record<string, unknown>, session?: string): Promise<string> {
  const id = nextRpcId++;
  const res = await post(
    { jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } },
    { [CONNECTION_HEADER]: connection, ...(session ? { [SESSION_HEADER]: session } : {}) },
  );
  const text = ((await answerTo(res, id)).result?.content ?? []).map((c) => c.text ?? '').join('\n');
  expect(text, `${tool} answered with no text`).not.toBe(''); // so that a `not.toContain` below cannot pass on nothing
  return text;
}

/** What the object tool answers for a memory the caller does not reach: the empty page, naming nothing. */
const EMPTY_PAGE = { objects: [], total: 0 };
const NOT_FOUND = 'Memory not found.';
/** The scope tool's line for one memory it left out (`scopeTools.ts`); it counts and never names. */
const ONE_DROPPED = /^[ \t]*\(1 memory dropped\b/m;

const findObjects = (connection: string, memoryUrn: string, session?: string) => call(connection, 'amalit_find_objects', { memoryUrn, type: 'rec' }, session);
const createReview = (connection: string, memoryUrn: string, session?: string) =>
  call(connection, 'amalit_create_review', { urn: `hrn:node:${memoryUrn}:review-one`, name: 'binding review' }, session);
const explain = (connection: string, session?: string) => call(connection, 'amalit_scope_explain', { scope: world.scopeId }, session);
const expectNoObjects = async (connection: string, memoryUrn: string, session?: string) => {
  const text = await findObjects(connection, memoryUrn, session);
  expect(text).toMatch(/^\{/); // a refusal is plain text: show it, not a `SyntaxError` from the parse below
  expect(JSON.parse(text)).toEqual(EMPTY_PAGE);
};

describe('an App key with no session reaches the App\'s shared memory and not the session\'s (the control)', () => {
  it('the object tool answers for the shared memory and the scope tool lists it, with the session\'s memory dropped', async () => {
    const connection = await connect();
    expect(await findObjects(connection, world.sharedMemory.urn)).toContain('in-shared');
    await expectNoObjects(connection, world.sessionMemory.urn);
    const lines = await explain(connection);
    expect(lines).toContain(world.sharedMemory.urn);
    expect(lines).not.toContain(world.sessionMemory.urn);
    expect(lines).toMatch(ONE_DROPPED);
    // The governed door concludes at the same resolver gate: this key does not see the session's memory there either.
    expect(await createReview(connection, world.sessionMemory.urn)).toBe(NOT_FOUND);
  });
});

describe.each([
  ['names the session only on a later request', async () => ({ connection: await connect(), session: world.sessionId })],
  ['names the session on initialize and none after', async () => ({ connection: await connect(world.sessionId), session: undefined })],
])('an App key that %s', (_label, open) => {
  it('the object tool answers for the session\'s memory and not for the shared one', async () => {
    const { connection, session } = await open();
    expect(await findObjects(connection, world.sessionMemory.urn, session)).toContain('in-session');
    await expectNoObjects(connection, world.sharedMemory.urn, session);
  });

  it('the scope tool lists the session\'s memory, counts the shared one as dropped and does not name it', async () => {
    const { connection, session } = await open();
    const lines = await explain(connection, session);
    expect(lines).toContain(world.sessionMemory.urn);
    expect(lines).not.toContain(world.sharedMemory.urn);
    expect(lines).toMatch(ONE_DROPPED);
  });

  it('the governed door\'s resolver sees the session\'s memory (it refuses the write there) and does not see the shared one', async () => {
    const { connection, session } = await open();
    const nodesBefore = await db.node.count({ where: { memoryId: world.sessionMemory.id } });
    expect(await createReview(connection, world.sharedMemory.urn, session)).toBe(NOT_FOUND);
    // Past the tool's own check, the resolver finds the session's memory because its context carries the session, and answers
    // for the write itself. A context that dropped the session would answer NOT_FOUND here, as for the key with no session.
    // Only the code is pinned, not the sentence. This relies on the key holding no write right on that memory: a grant that
    // gave it one would turn this probe into a real write, which the node count catches.
    const refusal = await createReview(connection, world.sessionMemory.urn, session);
    expect(refusal).not.toBe(NOT_FOUND);
    expect(refusal).toMatch(/^\[forbidden\] /);
    expect(await db.node.count({ where: { memoryId: world.sessionMemory.id } })).toBe(nodesBefore);
  });
});

describe('what a later request names decides for that request alone', () => {
  it('another session of the App, named after initialize named one, is answered for its own memory only', async () => {
    const connection = await connect(world.sessionId);
    expect(await findObjects(connection, world.otherSessionMemory.urn, world.otherSessionId)).toContain('in-other-session');
    await expectNoObjects(connection, world.sessionMemory.urn, world.otherSessionId);
    await expectNoObjects(connection, world.sharedMemory.urn, world.otherSessionId);
  });

  it('a session named on one request is not kept for the next one', async () => {
    const connection = await connect();
    expect(await findObjects(connection, world.sessionMemory.urn, world.sessionId)).toContain('in-session');
    await expectNoObjects(connection, world.sessionMemory.urn);
    expect(await findObjects(connection, world.sharedMemory.urn)).toContain('in-shared');
  });

  const otherAppsSession = async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: world.orgId, urn: `${world.orgUrn}:sb-other-app`, name: 'sb other app', appAgents: { create: { agentId: world.agentId } } } });
    return (await db.session.create({ data: { id: generateId(), appId: app.id, agentId: world.agentId } })).id;
  };

  /** Every tool, over the session's memory and the shared one, answers the binding refusal. */
  const expectRefusedOnEveryTool = async (connection: string, session?: string) => {
    for (const answer of [
      await findObjects(connection, world.sessionMemory.urn, session),
      await findObjects(connection, world.sharedMemory.urn, session),
      await explain(connection, session),
      await createReview(connection, world.sessionMemory.urn, session),
    ]) {
      expect(answer).toMatch(/^\[session_not_bound\] /);
    }
  };

  describe.each([
    ['that does not exist', async () => generateId()],
    ['of another App', otherAppsSession],
  ])('a session %s', (_label, sessionId) => {
    it('is refused on every tool, also on a connection that initialize bound', async () => {
      const named = await sessionId();
      for (const connection of [await connect(), await connect(world.sessionId)]) {
        await expectRefusedOnEveryTool(connection, named);
      }
    });

    it('named on initialize leaves every later request that names none refused', async () => {
      const connection = await connect(await sessionId());
      await expectRefusedOnEveryTool(connection);
    });

    it('refused on one request leaves the connection bound to the session initialize named', async () => {
      const connection = await connect(world.sessionId);
      await expectRefusedOnEveryTool(connection, await sessionId());
      expect(await findObjects(connection, world.sessionMemory.urn)).toContain('in-session');
      await expectNoObjects(connection, world.sharedMemory.urn);
    });
  });
});
