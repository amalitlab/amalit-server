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
 * confinement is the session's, not a property of the fixture.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

interface World {
  rawKey: string;
  sessionId: string;
  scopeId: string;
  sessionMemory: { id: string; urn: string };
  sharedMemory: { id: string; urn: string };
}

let server: Server;
let base: string;
let w: World;
let rpc = 1;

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
  const memory = (slug: string, cls: 'knowledge' | 'app', appId: string) =>
    db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: cls, appId } as never, select: { id: true, urn: true } });

  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:sb-agent`, name: 'sb agent' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:sb-app`, name: 'sb app', appAgents: { create: { agentId: agent.id } } } });
  const sessionMemory = await memory('session-mem', 'knowledge', app.id);
  const sharedMemory = await memory('shared-mem', 'app', app.id);
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, memoryId: sessionMemory.id } });

  for (const [m, label] of [[sessionMemory, 'in-session'], [sharedMemory, 'in-shared']] as const) {
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'rec:one', name: label, objectType: 'rec', data: {}, properties: { label } } as never });
  }
  await db.memory.update({ where: { id: sessionMemory.id }, data: { schema: { objectTypes: { rec: { fields: { label: { type: 'text' } } } } } as never } });
  await db.memory.update({ where: { id: sharedMemory.id }, data: { schema: { objectTypes: { rec: { fields: { label: { type: 'text' } } } } } as never } });

  const scope = await db.scope.create({ data: { name: 'binding-pin', appId: app.id } });
  await db.scopeMemory.createMany({ data: [{ scopeId: scope.id, memoryId: sessionMemory.id, position: 0 }, { scopeId: scope.id, memoryId: sharedMemory.id, position: 1 }] });

  const rawKey = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(rawKey), keyPreview: rawKey.slice(-4) } });
  w = { rawKey, sessionId: session.id, scopeId: scope.id, sessionMemory, sharedMemory };
});

const post = (body: unknown, headers: Record<string, string>) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { authorization: `Bearer ${w.rawKey}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

/** A connection opened with `initialize`, which names the session only when `onInitialize` is given. */
async function connect(onInitialize?: string): Promise<string> {
  const opened = await post(
    { jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'binding-pin', version: '1' } } },
    onInitialize ? { 'x-amalit-session': onInitialize } : {},
  );
  expect(opened.status).toBe(200);
  const id = opened.headers.get('mcp-session-id')!;
  await (await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-session-id': id })).text();
  return id;
}

/** One tool call on a connection; `named` is the session this request names, if any. */
async function call(connection: string, tool: string, args: Record<string, unknown>, named?: string): Promise<string> {
  const res = await post(
    { jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: tool, arguments: args } },
    { 'mcp-session-id': connection, ...(named ? { 'x-amalit-session': named } : {}) },
  );
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  const json = JSON.parse(line ? line.slice(6) : text) as { result?: { content?: Array<{ text?: string }> } };
  return (json.result?.content ?? []).map((c) => c.text ?? '').join('\n');
}

/** What the object tool answers for a memory the caller does not reach: the empty page, naming nothing. */
const EMPTY = JSON.stringify({ objects: [], total: 0 }, null, 2);
const findObjects = (connection: string, memoryUrn: string, named?: string) => call(connection, 'amalit_find_objects', { memoryUrn, type: 'rec' }, named);
const NOT_FOUND = 'Memory not found.';
const createReview = (connection: string, memoryUrn: string, named?: string) =>
  call(connection, 'amalit_create_review', { urn: `hrn:node:${memoryUrn}:review-one`, name: 'binding review' }, named);
const explain = (connection: string, named?: string) => call(connection, 'amalit_scope_explain', { scope: w.scopeId }, named);

describe('an App key with no session reaches the App\'s shared memory and not the session\'s (the control)', () => {
  it('the object tool answers for the shared memory and the scope tool lists it, with the session\'s memory dropped', async () => {
    const connection = await connect();
    expect(await findObjects(connection, w.sharedMemory.urn)).toContain('in-shared');
    expect(await findObjects(connection, w.sessionMemory.urn)).toEqual(EMPTY);
    const lines = await explain(connection);
    expect(lines).toContain(w.sharedMemory.urn);
    expect(lines).not.toContain(w.sessionMemory.urn);
    expect(lines).toContain('1 memory dropped');
    // The governed door concludes at the same resolver gate: this key does not see the session's memory there either.
    expect(await createReview(connection, w.sessionMemory.urn)).toBe(NOT_FOUND);
  });
});

describe.each([
  ['names the session only on a later request', () => connect(), (c: string, s: string) => [c, s] as const],
  ['names the session on initialize and none after', () => connect(w.sessionId), (c: string) => [c, undefined] as const],
])('an App key that %s', (_label, open, pick) => {
  it('the object tool answers for the session\'s memory and not for the shared one', async () => {
    const [connection, named] = pick(await open(), w.sessionId);
    expect(await findObjects(connection, w.sessionMemory.urn, named)).toContain('in-session');
    expect(await findObjects(connection, w.sharedMemory.urn, named)).toEqual(EMPTY);
  });

  it('the scope tool lists the session\'s memory, counts the shared one as dropped and does not name it', async () => {
    const [connection, named] = pick(await open(), w.sessionId);
    const lines = await explain(connection, named);
    expect(lines).toContain(w.sessionMemory.urn);
    expect(lines).not.toContain(w.sharedMemory.urn);
    expect(lines).toContain('1 memory dropped');
  });
  it('the governed door\'s resolver sees the session\'s memory (it refuses the write there) and does not see the shared one', async () => {
    const [connection, named] = pick(await open(), w.sessionId);
    expect(await createReview(connection, w.sharedMemory.urn, named)).toBe(NOT_FOUND);
    // Past the tool's own check, the resolver finds the session's memory because its context carries the session, and answers for
    // the write itself. A context that dropped the session would answer NOT_FOUND here, as for the key with no session.
    expect(await createReview(connection, w.sessionMemory.urn, named)).toBe('[forbidden] Forbidden: no write access to this memory');
  });
});
