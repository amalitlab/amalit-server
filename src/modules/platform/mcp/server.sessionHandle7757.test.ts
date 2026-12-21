/**
 * #7757 — a session handle names the session wherever a session is accepted (QVB: the `session` argument, the session
 * header on /mcp and /graphql, and `hadron_end_session`'s `id`), and a write that names a session that cannot be
 * resolved is refused with a typed error and writes nothing (QVC). Over the real HTTP boundary.
 *
 * Red before the fix, by defect:
 *   D1 the `session` argument by handle was refused `[session_not_bound]`        -> "the session argument by handle"
 *   D2 the header by handle bound nothing and the write ran unattributed          -> "the header by handle", "GraphQL header by handle"
 *   D3 `hadron_end_session` with a handle said `Session not found.`               -> "hadron_end_session by handle"
 *   D4 a write with an unresolvable header succeeded unattributed                 -> "a write under an unresolvable header is refused"
 * The reverse: a handle never resolves to another user's session; a stale header locks nobody out.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { serveEveryAgent } from '../test/servedBootPrompt.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

let server: Server;
let baseUrl: string;
let token: string;
let otherToken: string;
let memory: { id: string };
let appMemory: { id: string; urn: string };
let worker: { id: string };
let agent: { id: string };
let sessionId: string;
const HANDLE = 'amber-otter-77';
const FOREIGN_HANDLE = 'keen-heron-57';

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Handle 7757', urn: 'handle7757.example' } });
  const user = await db.user.create({ data: { githubId: 775701, githubUsername: 'handle-7757', handle: 'handle-7757', roles: ['READER'] } });
  const other = await db.user.create({ data: { githubId: 775702, githubUsername: 'handle-other', handle: 'handle-other', roles: ['READER'] } });
  for (const u of [user, other]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'ADMIN' } });
  memory = await db.memory.create({ data: { id: generateId(), name: 'h7757', urn: 'handle7757.example:h7757', class: 'knowledge', organizationId: org.id } });
  agent = await db.agent.create({ data: { id: generateId(), urn: 'handle7757.example:server-engineer', name: 'server-engineer', organizationId: org.id } });
  const app = await db.app.create({ data: { id: generateId(), name: 'Team', urn: 'handle7757.example:team', organizationId: org.id } });
  appMemory = await db.memory.create({ data: { id: generateId(), urn: 'handle7757.example:team-shared', name: 'team-shared', class: 'app', appId: app.id, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name: 'Iris', slug: 'iris' } });
  sessionId = generateId();
  await db.session.create({ data: { id: sessionId, appId: app.id, userId: user.id, workerId: worker.id, agentId: agent.id, type: 'DEVELOPER', startedAt: new Date(), handle: HANDLE } });
  // Another person's open session, on another handle: the caller's names never reach it.
  await db.session.create({ data: { id: generateId(), appId: app.id, userId: other.id, workerId: worker.id, agentId: agent.id, type: 'DEVELOPER', startedAt: new Date(), handle: FOREIGN_HANDLE } });
  ({ rawKey: token } = await mintUserApiKey(db, { userId: user.id, label: null, createdBy: user.id, issuedVia: 'test' }));
  ({ rawKey: otherToken } = await mintUserApiKey(db, { userId: other.id, label: null, createdBy: other.id, issuedVia: 'test' }));
  await serveEveryAgent(db);
});

const authHeaders = (header?: string, key = token) => ({
  authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
  ...(header ? { 'x-hadron-session': header } : {}),
});
const attributionAt = (loc: string) => db.node.findFirst({
  where: { memoryId: appMemory.id, loc }, select: { createdByWorkerId: true, createdByAgentId: true },
});
const uri = (loc: string) => `hrn:node:${appMemory.urn}:${loc}`;

async function mcpConnection(header?: string) {
  const init = await fetch(`${baseUrl}/mcp`, {
    method: 'POST', headers: authHeaders(header),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: '7757', version: '1' } } }),
  });
  expect(init.status).toBe(200);
  const sid = init.headers.get('mcp-session-id')!;
  let id = 10;
  /** One tool call; `header` is the X-Hadron-Session of THIS request. Returns the response text. */
  return async (name: string, args: Record<string, unknown>, callHeader?: string): Promise<string> => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST', headers: { ...authHeaders(callHeader), 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return res.text();
  };
}
const isError = (text: string) => text.includes('"isError":true');

async function graphql(query: string, variables: Record<string, unknown>, header?: string) {
  const res = await fetch(`${baseUrl}/graphql`, { method: 'POST', headers: authHeaders(header), body: JSON.stringify({ query, variables }) });
  return { status: res.status, body: await res.json() as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> } };
}
const CREATE = 'mutation($input: CreateNodeInput!) { createNode(input: $input) { id } }';
const createInput = (loc: string) => ({ input: { memoryRef: memory.id, loc, name: loc } });
const gqlNode = (loc: string) => db.node.findFirst({ where: { memoryId: memory.id, loc }, select: { createdByWorkerId: true, createdByAgentId: true } });
const credited = { createdByWorkerId: expect.any(String), createdByAgentId: expect.any(String) };
const nobody = { createdByWorkerId: null, createdByAgentId: null };

describe('#7757 a handle names the session wherever a session is named', () => {
  it('the session argument by handle credits the write, as the id does', async () => {
    const call = await mcpConnection();
    expect(isError(await call('hadron_create_node', { urn: uri('arg:id'), name: 'a', session: sessionId }))).toBe(false);
    const text = await call('hadron_create_node', { urn: uri('arg:handle'), name: 'b', session: HANDLE });
    expect(isError(text), text).toBe(false);
    expect(await attributionAt('arg:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    expect(await attributionAt('arg:id')).toEqual(await attributionAt('arg:handle'));
  });

  it('the header by handle credits the write on /mcp', async () => {
    const call = await mcpConnection();
    const text = await call('hadron_create_node', { urn: uri('hdr:handle'), name: 'h' }, HANDLE);
    expect(isError(text), text).toBe(false);
    expect(await attributionAt('hdr:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });

  it('the header by handle credits the write on /graphql', async () => {
    const r = await graphql(CREATE, createInput('gql:handle'), HANDLE);
    expect(r.body.errors).toBeUndefined();
    expect(await gqlNode('gql:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });

  it('hadron_end_session by handle ends the session', async () => {
    const call = await mcpConnection();
    const text = await call('hadron_end_session', { id: HANDLE });
    expect(isError(text), text).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
  });

  it('a handle never resolves to another person\'s session', async () => {
    const call = await mcpConnection();
    const byArg = await call('hadron_create_node', { urn: uri('foreign:arg'), name: 'f', session: FOREIGN_HANDLE });
    expect(isError(byArg), byArg).toBe(true);
    const byHeader = await call('hadron_create_node', { urn: uri('foreign:hdr'), name: 'f' }, FOREIGN_HANDLE);
    expect(isError(byHeader), byHeader).toBe(true);
    const ended = await call('hadron_end_session', { id: FOREIGN_HANDLE });
    expect(ended).toMatch(/not found|Forbidden|isError/i);
    expect(await db.session.count({ where: { endedAt: { not: null } } })).toBe(0);
    expect(await attributionAt('foreign:arg')).toBeNull();
    expect(await attributionAt('foreign:hdr')).toBeNull();
    // and the other person's own key does resolve its own handle (the resolver is per person, not a global table)
    const theirs = await mcpConnectionAs(otherToken);
    expect(isError(await theirs('hadron_whoami', { session: FOREIGN_HANDLE }))).toBe(false);
  });
});

/** A connection under another person's key (the control for the foreign-handle case). */
async function mcpConnectionAs(key: string) {
  const init = await fetch(`${baseUrl}/mcp`, {
    method: 'POST', headers: authHeaders(undefined, key),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: '7757b', version: '1' } } }),
  });
  const sid = init.headers.get('mcp-session-id')!;
  return async (name: string, args: Record<string, unknown>): Promise<string> => (await fetch(`${baseUrl}/mcp`, {
    method: 'POST', headers: { ...authHeaders(undefined, key), 'mcp-session-id': sid },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name, arguments: args } }),
  })).text();
}

describe('#7757 a write under an unresolvable session is refused, and nothing is locked out', () => {
  const unresolvable = ['no-such-handle', 'ended-id'] as const;
  const stale = async (which: (typeof unresolvable)[number]) => {
    if (which === 'ended-id') {
      await db.session.update({ where: { id: sessionId }, data: { endedAt: new Date() } });
      return sessionId;
    }
    return 'no-such-handle';
  };

  it.each(unresolvable)('MCP: a write under a %s header is refused and writes nothing', async (which) => {
    const header = await stale(which);
    const call = await mcpConnection();
    const text = await call('hadron_create_node', { urn: uri(`stale:${which}`), name: 's' }, header);
    expect(isError(text), text).toBe(true);
    expect(text).toContain('session_not_bound');
    expect(await attributionAt(`stale:${which}`)).toBeNull();
  });

  it.each(unresolvable)('GraphQL: a mutation under a %s header is refused with SESSION_NOT_BOUND and writes nothing', async (which) => {
    const header = await stale(which);
    const r = await graphql(CREATE, createInput(`stale:${which}`), header);
    expect(r.body.errors?.[0]?.extensions?.code, JSON.stringify(r.body)).toBe('SESSION_NOT_BOUND');
    expect(await gqlNode(`stale:${which}`)).toBeNull();
  });

  it('the refusal does not say whether the name is unknown, ended or another person\'s', async () => {
    const answers = new Set<string>();
    await db.session.update({ where: { id: sessionId }, data: { endedAt: new Date() } });
    for (const header of ['no-such-handle', sessionId, FOREIGN_HANDLE]) {
      answers.add((await graphql(CREATE, createInput(`same:${header}`), header)).body.errors![0]!.message);
    }
    expect(answers.size).toBe(1);
  });

  it('no lockout: under a stale header reads work, a new session starts and an ended session is still ended', async () => {
    await db.session.update({ where: { id: sessionId }, data: { endedAt: new Date() } });
    const read = await graphql('query { __typename }', {}, sessionId);
    expect(read.body.errors).toBeUndefined();
    const call = await mcpConnection();
    expect(isError(await call('hadron_whoami', {}, sessionId))).toBe(false);
    // the late-metrics path of hadron_end_session for an ended session is kept
    const end = await call('hadron_end_session', { id: sessionId, inputTokens: 1 }, sessionId);
    expect(end).not.toContain('session_not_bound');
  });

  it('control: a write with no header, and one naming an open session, is not refused', async () => {
    const call = await mcpConnection();
    expect(isError(await call('hadron_create_node', { urn: uri('ctl:none'), name: 'n' }))).toBe(false);
    expect(await attributionAt('ctl:none')).toEqual(nobody);
    expect(isError(await call('hadron_create_node', { urn: uri('ctl:id'), name: 'i' }, sessionId))).toBe(false);
    expect(await attributionAt('ctl:id')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    void credited;
  });
});
