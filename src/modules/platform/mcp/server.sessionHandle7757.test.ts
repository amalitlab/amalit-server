/**
 * #7757 — a session handle names the session wherever a session is accepted (QVB: the `session` argument, the session
 * header on /mcp and /graphql, and `amalit_end_session`'s `id`), and a write that names a session that cannot be
 * resolved is refused with a typed error and writes nothing (QVC). Over the real HTTP boundary.
 *
 * Red before the fix, by defect:
 *   D1 the `session` argument by handle was refused `[session_not_bound]`        -> "the session argument by handle"
 *   D2 the header by handle bound nothing and the write ran unattributed          -> "the header by handle", "GraphQL header by handle"
 *   D3 `amalit_end_session` with a handle said `Session not found.`               -> "amalit_end_session by handle"
 *   D4 a write with an unresolvable header succeeded unattributed                 -> "a write under an unresolvable header is refused"
 * The reverse: a handle never resolves to another user's session; a stale header locks nobody out.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

let headerName = 'x-hadron-session';
const authHeaders = (header?: string, key = token) => ({
  authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
  ...(header ? { [headerName]: header } : {}),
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
const nobody = { createdByWorkerId: null, createdByAgentId: null };

describe('#7757 a handle names the session wherever a session is named', () => {
  it('the session argument by handle credits the write, as the id does', async () => {
    const call = await mcpConnection();
    expect(isError(await call('amalit_create_node', { urn: uri('arg:id'), name: 'a', session: sessionId }))).toBe(false);
    const text = await call('amalit_create_node', { urn: uri('arg:handle'), name: 'b', session: HANDLE });
    expect(isError(text), text).toBe(false);
    expect(await attributionAt('arg:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    expect(await attributionAt('arg:id')).toEqual(await attributionAt('arg:handle'));
  });

  it('the header by handle credits the write on /mcp', async () => {
    const call = await mcpConnection();
    const text = await call('amalit_create_node', { urn: uri('hdr:handle'), name: 'h' }, HANDLE);
    expect(isError(text), text).toBe(false);
    expect(await attributionAt('hdr:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });

  it('the header by handle credits the write on /graphql', async () => {
    const r = await graphql(CREATE, createInput('gql:handle'), HANDLE);
    expect(r.body.errors).toBeUndefined();
    expect(await gqlNode('gql:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });

  it('amalit_end_session by handle ends the session', async () => {
    const call = await mcpConnection();
    const text = await call('amalit_end_session', { id: HANDLE });
    expect(isError(text), text).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
  });

  it('a handle never resolves to another person\'s session', async () => {
    const call = await mcpConnection();
    const byArg = await call('amalit_create_node', { urn: uri('foreign:arg'), name: 'f', session: FOREIGN_HANDLE });
    expect(isError(byArg), byArg).toBe(true);
    const byHeader = await call('amalit_create_node', { urn: uri('foreign:hdr'), name: 'f' }, FOREIGN_HANDLE);
    expect(isError(byHeader), byHeader).toBe(true);
    const ended = await call('amalit_end_session', { id: FOREIGN_HANDLE });
    expect(ended).toContain('Session not found');
    expect(await db.session.count({ where: { endedAt: { not: null } } })).toBe(0);
    expect(await attributionAt('foreign:arg')).toBeNull();
    expect(await attributionAt('foreign:hdr')).toBeNull();
    // and the other person's own key does resolve its own handle (the resolver is per person, not a global table)
    const theirs = await mcpConnectionAs(otherToken);
    expect(isError(await theirs('amalit_whoami', { session: FOREIGN_HANDLE }))).toBe(false);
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

describe('#7757 the same holds under the X-Amalit-Session spelling of the header', () => {
  beforeEach(() => { headerName = 'x-amalit-session'; });
  afterEach(() => { headerName = 'x-hadron-session'; });

  it('a handle credits the write, and an unresolvable name is refused, on /mcp and /graphql', async () => {
    const call = await mcpConnection();
    expect(isError(await call('amalit_create_node', { urn: uri('alias:handle'), name: 'a' }, HANDLE))).toBe(false);
    expect(await attributionAt('alias:handle')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    expect(isError(await call('amalit_create_node', { urn: uri('alias:stale'), name: 's' }, 'no-such-handle'))).toBe(true);
    expect(await attributionAt('alias:stale')).toBeNull();
    const ok = await graphql(CREATE, createInput('alias:gql'), HANDLE);
    expect(ok.body.errors).toBeUndefined();
    expect((await graphql(CREATE, createInput('alias:gql:stale'), 'no-such-handle')).body.errors?.[0]?.extensions?.code).toBe('SESSION_NOT_BOUND');
  });
});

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
    const text = await call('amalit_create_node', { urn: uri(`stale:${which}`), name: 's' }, header);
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
    expect(isError(await call('amalit_whoami', {}, sessionId))).toBe(false);
    // the late-metrics path of amalit_end_session for an ended session is kept
    const end = await call('amalit_end_session', { id: sessionId, inputTokens: 1 }, sessionId);
    expect(end).not.toContain('session_not_bound');
  });

  it('a stale header does not refuse a call whose own `session` argument resolves: the argument answers for the call', async () => {
    const call = await mcpConnection();
    const text = await call('amalit_create_node', { urn: uri('arg:over'), name: 'o', session: HANDLE }, 'no-such-handle');
    expect(isError(text), text).toBe(false);
    expect(await attributionAt('arg:over')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });

  it('GraphQL no lockout: endSession is not refused as SESSION_NOT_BOUND under a stale header, and ends a session by handle', async () => {
    const END = 'mutation($id: ID!) { endSession(id: $id) { id } }';
    const stale = await graphql(END, { id: sessionId }, 'no-such-handle');
    expect(stale.body.errors?.[0]?.extensions?.code).not.toBe('SESSION_NOT_BOUND');
    expect((await db.session.findUniqueOrThrow({ where: { id: sessionId } })).endedAt).not.toBeNull();
    // and, on a fresh open session, the handle names it where the id would (QVB, "end")
    const second = generateId();
    await db.session.create({ data: { id: second, appId: (await db.session.findUniqueOrThrow({ where: { id: sessionId } })).appId, userId: (await db.session.findUniqueOrThrow({ where: { id: sessionId } })).userId, type: 'DEVELOPER', startedAt: new Date(), handle: 'tidy-heron-33' } });
    const byHandle = await graphql(END, { id: 'tidy-heron-33' });
    expect(byHandle.body.errors, JSON.stringify(byHandle.body)).toBeUndefined();
    expect((await db.session.findUniqueOrThrow({ where: { id: second } })).endedAt).not.toBeNull();
  });

  it.each([
    ['updateSession', 'mutation($id: ID!) { updateSession(id: $id, branch: "x") { id } }'],
    ['createResumeClaim', 'mutation($id: ID!) { createResumeClaim(sessionId: $id) { __typename } }'],
    ['takeSessionCheckpoint', 'mutation($id: ID!) { takeSessionCheckpoint(sessionId: $id) }'],
    ['recordSessionOutcome', 'mutation($id: ID!) { recordSessionOutcome(sessionId: $id, outcome: 1) { id } }'],
  ])('GraphQL no lockout: %s, a mutation of a session\'s own life, is not refused SESSION_NOT_BOUND under a stale header', async (_name, mutation) => {
    const r = await graphql(mutation, { id: sessionId }, 'no-such-handle');
    expect(r.body.errors?.[0]?.extensions?.code, JSON.stringify(r.body)).not.toBe('SESSION_NOT_BOUND');
    expect(r.body.errors?.[0]?.extensions?.code).not.toBe('GRAPHQL_VALIDATION_FAILED');
  });

  it('an id of the caller\'s own that is ended is never retried as a handle (the header, and the argument)', async () => {
    // an ended session whose ID equals another open session of the same person's HANDLE: naming it must not bind the open one
    const open = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    await db.session.update({ where: { id: sessionId }, data: { handle: 'brisk-ember-44' } });
    await db.session.create({ data: { id: 'brisk-ember-44', appId: open.appId, userId: open.userId, type: 'DEVELOPER', startedAt: new Date(), endedAt: new Date() } });
    const r = await graphql(CREATE, createInput('own:ended:id'), 'brisk-ember-44');
    expect(r.body.errors?.[0]?.extensions?.code, JSON.stringify(r.body)).toBe('SESSION_NOT_BOUND');
    expect(await gqlNode('own:ended:id')).toBeNull();
  });

  it('another person\'s session whose id equals my handle does not shadow it, on /mcp and /graphql', async () => {
    const mine = await db.session.findUniqueOrThrow({ where: { id: sessionId } });
    const other = await db.user.findFirstOrThrow({ where: { handle: 'handle-other' } });
    // session ids are caller-chosen: the other person opens (and ends) sessions whose ids are my handle
    await db.session.create({ data: { id: HANDLE, appId: mine.appId, userId: other.id, type: 'DEVELOPER', startedAt: new Date() } });
    const call = await mcpConnection();
    expect(isError(await call('amalit_create_node', { urn: uri('shadow:mcp'), name: 'm' }, HANDLE))).toBe(false);
    expect(await attributionAt('shadow:mcp')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    expect((await graphql(CREATE, createInput('shadow:gql'), HANDLE)).body.errors).toBeUndefined();
    expect(await gqlNode('shadow:gql')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
    await db.session.update({ where: { id: HANDLE }, data: { endedAt: new Date() } });
    expect((await graphql(CREATE, createInput('shadow:gql:ended'), HANDLE)).body.errors).toBeUndefined();
  });

  it('a header naming another person\'s session, or none at all, does not stop /mcp initialize (the request opens; its writes are refused)', async () => {
    const foreign = await db.session.findFirstOrThrow({ where: { handle: FOREIGN_HANDLE } });
    for (const header of [foreign.id, 'no-such-handle']) {
      const init = await fetch(`${baseUrl}/mcp`, {
        method: 'POST', headers: authHeaders(header),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: '7757i', version: '1' } } }),
      });
      expect(init.status, header).toBe(200);
      const sid = init.headers.get('mcp-session-id')!;
      const write = await fetch(`${baseUrl}/mcp`, {
        method: 'POST', headers: { ...authHeaders(header), 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'amalit_create_node', arguments: { urn: uri(`init:${header}`), name: 'i' } } }),
      });
      expect(isError(await write.text()), header).toBe(true);
      expect(await attributionAt(`init:${header}`)).toBeNull();
    }
  });

  it('a mutation that mixes an exempt field with a write is still refused under a stale header', async () => {
    const mixed = await graphql(
      'mutation($i: CreateNodeInput!, $id: ID!) { endSession(id: $id) { id } createNode(input: $i) { id } }',
      { ...createInput('mixed'), id: sessionId }, 'no-such-handle',
    );
    expect(mixed.body.errors?.[0]?.extensions?.code, JSON.stringify(mixed.body)).toBe('SESSION_NOT_BOUND');
    expect(await gqlNode('mixed')).toBeNull();
  });

  it('control: a write with no header, and one naming an open session, is not refused', async () => {
    const call = await mcpConnection();
    expect(isError(await call('amalit_create_node', { urn: uri('ctl:none'), name: 'n' }))).toBe(false);
    expect(await attributionAt('ctl:none')).toEqual(nobody);
    expect(isError(await call('amalit_create_node', { urn: uri('ctl:id'), name: 'i' }, sessionId))).toBe(false);
    expect(await attributionAt('ctl:id')).toEqual({ createdByWorkerId: worker.id, createdByAgentId: agent.id });
  });
});
