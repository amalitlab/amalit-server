/**
 * hadron-internal#122 (cor:acl:010:04, cor:aut:020:02): the memory gates of the REAL MCP HTTP transport
 * (`handleMcpRequest`) read an App key's session binding the same way whenever the session is named, on `initialize`
 * or on a later request, and a named binding that is refused is answered as refused.
 *
 * The fixture: an App key of one App, a live session S of that App (its session memory made by `startAgentSession`), and
 * the App's shared memory. Each holds one node with its own marker.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let baseUrl: string;
let appId: string;
let agentId: string;
let orgUrn: string;
let key: string;
/** The App's shared memory and the session's memory: their URNs, one node each, and its marker. */
let shared: { urn: string; nodeUrn: string; marker: string; id: string };
let session: { id: string; urn: string; nodeUrn: string; marker: string; memoryId: string };

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

async function gql(query: string, variables: Record<string, unknown>, sessionHeader?: string) {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(sessionHeader ? { 'x-hadron-session': sessionHeader } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return (await res.json()) as { data?: Record<string, any>; errors?: Array<{ message: string; extensions?: { code?: string } }> };
}

async function seed(memoryId: string) {
  const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  const marker = `b122-${generateId().toLowerCase().slice(-10)}`;
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'note', name: 'Note', content: marker } as never });
  return { urn: memory.urn, nodeUrn: `hrn:node:${memory.urn}:note`, marker, id: memoryId };
}

beforeEach(async () => {
  await cleanDb(db);
  const s = generateId().toLowerCase().slice(-8);
  orgUrn = `b122-${s}.test`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'b122', urn: orgUrn } });
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'A', urn: `${orgUrn}:a` } })).id;
  appId = (await db.app.create({
    data: { id: generateId(), organizationId: org.id, name: 'X', urn: `${orgUrn}:x`, identifyUserMethod: 'USER_ID', createUserPermission: 'IMPLICIT' },
  })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  key = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(key), keyPreview: key.slice(-4), label: 'k' } });
  const sharedId = (await db.memory.create({
    data: { urn: `${orgUrn}:shared`, name: 'shared', class: 'app', appId, organizationId: org.id, sharedMemoryOfAgentId: agentId },
  })).id;
  shared = await seed(sharedId);
  const started = await gql('mutation($a: ID!, $u: String) { startAgentSession(agentRef: $a, externalUserId: $u) { id memoryId } }', { a: agentId, u: 'mia' });
  expect(started.errors).toBeUndefined();
  const row = started.data!.startAgentSession as { id: string; memoryId: string };
  session = { ...(await seed(row.memoryId)), id: row.id, memoryId: row.memoryId };
});

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'b122', version: '1.0.0' } },
};
async function post(body: unknown, opts: { mcpSession?: string; header?: string }) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`,
  };
  if (opts.mcpSession) headers['mcp-session-id'] = opts.mcpSession;
  if (opts.header) headers['x-hadron-session'] = opts.header;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
/** Open a transport, naming `header` on `initialize` (or nothing). */
async function open(header?: string): Promise<string> {
  const res = await post(initializeBody, { header });
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { mcpSession: id, header });
  return id;
}
let rpc = 10;
async function call(mcpSession: string, name: string, args: Record<string, unknown>, header?: string) {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }, { mcpSession, header });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
  const result = JSON.parse(data).result as { isError?: boolean; content?: Array<{ text?: string }> };
  return { text: result?.content?.[0]?.text ?? '', isError: result?.isError === true };
}
const getNode = (t: string, urn: string, header?: string) => call(t, 'hadron_get_node', { urn }, header);
const listMemories = (t: string, header?: string) => call(t, 'hadron_list_memories', {}, header);
const createNode = (t: string, memoryUrn: string, header?: string) =>
  call(t, 'hadron_create_node', { urn: `hrn:node:${memoryUrn}:probe-${rpc}`, name: 'Probe', content: 'b122 probe' }, header);
// loc-scope-ok: deliberately every memory: a probe written into ANY memory (the shared one, a session one) must count.
const probes = () => db.node.count({ where: { loc: { startsWith: 'probe-' } } });
const endSession = async () => {
  expect((await gql('mutation($s: ID!) { endAgentSession(sessionId: $s) }', { s: session.id })).errors).toBeUndefined();
};
const SESSION_NOT_BOUND = /^\[session_not_bound\] /;

describe('hadron-internal#122: a pure App key, bound by a session it names on a later request', () => {
  it('CONTROL: naming no session, the key reads the App\'s shared memory and not the session\'s', async () => {
    const t = await open();
    expect((await getNode(t, shared.nodeUrn)).text).toContain(shared.marker);
    expect((await getNode(t, session.nodeUrn)).text).not.toContain(session.marker);
  });

  it('CONTROL: S named on initialize and every request: the session memory only', async () => {
    const t = await open(session.id);
    expect((await getNode(t, session.nodeUrn, session.id)).text).toContain(session.marker);
    expect((await getNode(t, shared.nodeUrn, session.id)).text).not.toContain(shared.marker);
  });

  it('CONTROL: S named on initialize only, later requests name none: still the session memory only', async () => {
    const t = await open(session.id);
    expect((await getNode(t, session.nodeUrn)).text).toContain(session.marker);
    expect((await getNode(t, shared.nodeUrn)).text).not.toContain(shared.marker);
    expect((await listMemories(t)).text).not.toContain(shared.urn);
  });

  it('S named on initialize only, later requests name none: hadron_find_nodes naming no memory finds nothing of the shared memory', async () => {
    const free = await open();
    expect((await call(free, 'hadron_find_nodes', { query: '*', allMemories: true })).text).toContain(shared.urn); // CONTROL: unbound, it lists the shared node
    const t = await open(session.id);
    const found = await call(t, 'hadron_find_nodes', { query: '*', allMemories: true });
    expect(found.text).not.toContain(shared.urn);
    expect(found.text).not.toContain(shared.marker);
  });

  it('S named on initialize only, later requests name none: a tool that builds its own context is bound too (the comment tools)', async () => {
    // The comment tools build a GraphQL context by hand (commentTools.ts), as the asset, signing, question, Agent-definition
    // and snapshot-grant tools do. That context must carry the binding the gates judge by, not this request's empty one.
    const free = await open();
    expect((await call(free, 'hadron_list_comments', { targetRef: shared.nodeUrn })).isError).toBe(false); // CONTROL: unbound, it reads
    const t = await open(session.id);
    const listed = await call(t, 'hadron_list_comments', { targetRef: shared.nodeUrn });
    expect(listed.isError).toBe(true);
    expect(listed.text).toBe((await call(t, 'hadron_list_comments', { targetRef: shared.nodeUrn }, session.id)).text);
    const written = await call(t, 'hadron_create_comment', { targetRef: shared.nodeUrn, body: 'b122 probe comment' });
    expect(written.isError).toBe(true);
    expect(written.text).toBe((await call(t, 'hadron_create_comment', { targetRef: shared.nodeUrn, body: 'b122 probe comment' }, session.id)).text);
    expect(await db.commentMeta.count()).toBe(0);
  });

  it('S named only after initialize: the session memory only, as when it is named on initialize', async () => {
    const t = await open();
    expect((await getNode(t, session.nodeUrn, session.id)).text).toContain(session.marker);
    const sharedRead = await getNode(t, shared.nodeUrn, session.id);
    expect(sharedRead.text).not.toContain(shared.marker);
    const listed = await listMemories(t, session.id);
    expect(listed.text).toContain(session.urn);
    expect(listed.text).not.toContain(shared.urn);
    const found = await call(t, 'hadron_find_nodes', { memoryUrn: shared.urn }, session.id);
    expect(found.text).not.toContain(shared.urn);
    expect(found.text).not.toContain(shared.marker);
  });

  it('S named only after initialize: no write lands, the same answers as with S named on initialize', async () => {
    // The key does not write a personal session memory either way (cor:acl:010:04 leaves that write open); what matters is
    // that the per-request binding answers each write exactly as the initialize binding does.
    const bound = await open(session.id);
    const late = await open();
    for (const urn of [shared.urn, session.urn]) {
      const control = await createNode(bound, urn, session.id);
      const answer = await createNode(late, urn, session.id);
      expect(control.isError).toBe(true);
      expect(answer.isError).toBe(true);
      expect(answer.text.replace(/probe-\d+/g, 'probe')).toBe(control.text.replace(/probe-\d+/g, 'probe'));
    }
    expect(await probes()).toBe(0);
  });

  it('an ended S named only after initialize is refused, typed, and nothing is read or written', async () => {
    const t = await open();
    await endSession();
    for (const answer of [
      await getNode(t, shared.nodeUrn, session.id),
      await getNode(t, session.nodeUrn, session.id),
      await listMemories(t, session.id),
      await createNode(t, shared.urn, session.id),
    ]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(SESSION_NOT_BOUND);
      expect(answer.text).not.toContain(shared.marker);
      expect(answer.text).not.toContain(shared.urn);
    }
    expect(await probes()).toBe(0);
  });

  it('an ended S named on initialize is refused, typed, with or without the header later', async () => {
    await endSession();
    const t = await open(session.id);
    for (const header of [session.id, undefined]) {
      const read = await getNode(t, shared.nodeUrn, header);
      expect(read.isError).toBe(true);
      expect(read.text).toMatch(SESSION_NOT_BOUND);
      expect(read.text).not.toContain(shared.marker);
    }
  });

  it('a request that names a live session decides for itself: the key is not stuck on a refusal from initialize', async () => {
    await endSession();
    const t = await open(session.id);
    const fresh = await gql('mutation($a: ID!, $u: String) { startAgentSession(agentRef: $a, externalUserId: $u) { id memoryId } }', { a: agentId, u: 'mia' });
    expect(fresh.errors).toBeUndefined();
    const s2 = fresh.data!.startAgentSession as { id: string; memoryId: string };
    const read = await getNode(t, shared.nodeUrn, s2.id);
    expect(read.text).not.toMatch(SESSION_NOT_BOUND);
    expect(read.text).not.toContain(shared.marker);
    expect((await listMemories(t, s2.id)).text).toContain((await db.memory.findUniqueOrThrow({ where: { id: s2.memoryId } })).urn);
  });
});

describe('hadron-internal#122: GraphQL, the same key and the same bindings', () => {
  const sharedNode = (header?: string) => gql('query($r: ID!) { node(ref: $r) { content } }', { r: shared.nodeUrn }, header);

  it('CONTROL: bound to S, the key does not read the App\'s shared memory', async () => {
    expect((await sharedNode(session.id)).data?.node?.content ?? null).not.toBe(shared.marker);
  });

  it('naming an ended S, the key does not read the App\'s shared memory', async () => {
    await endSession();
    expect((await sharedNode(session.id)).data?.node?.content ?? null).not.toBe(shared.marker);
  });
});
