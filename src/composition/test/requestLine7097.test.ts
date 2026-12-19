/**
 * hadron-server#7097 — one log line per GraphQL request and per MCP tool call, on the real server over HTTP.
 *
 * Lines are read from the logger itself (redirectLogOutput), and matched to a request by the `X-Request-Id` the server
 * minted for it. Each pin plants what must never reach a line, proves it reached the server, and then looks for it in
 * every line written.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { log, redirectLogOutput } from '../../shared/lib/log/index.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createDbAppWithKey } from '../../modules/platform/test/appWithKey.js';
import { requestTelemetryPlugin } from '../api/graphql/requestTelemetryPlugin.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';

const MARK = {
  variable: 'mk7097variable',
  operationName: 'mk7097opname',
  alias: 'mk7097alias',
  argument: 'mk7097argument',
  email: 'mk7097email@example.com',
  tool: 'mk7097tool',
};

let server: Server;
let baseUrl: string;
let lines: string[] = [];
let restoreLog: () => void;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

let userKey: string;
let appKey: string;
let jwt: string;
let mcpOnlyKey: string;
let userId: string;
const savedMode = process.env.MCP_SERVING_MODE;

beforeEach(async () => {
  lines = [];
  restoreLog = redirectLogOutput((line) => { lines.push(line); }, 'info');
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'rl-org', urn: `rl-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 70970, githubUsername: `rl-${suffix}`, email: MARK.email, roles: [] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  userKey = (await mintUserApiKey(db, { userId: user.id, label: 'rl', createdBy: user.id, issuedVia: 'portal' })).rawKey;
  appKey = (await createDbAppWithKey(db, 'rl-app', org.id)).rawKey;
  jwt = await signJwt({ sub: user.id, roles: [], email: MARK.email });
  mcpOnlyKey = (await mintUserApiKey(db, { userId: user.id, label: 'rl-mcp', createdBy: user.id, issuedVia: 'portal', oauthScopes: ['mcp'] })).rawKey;
  userId = user.id;
});

/** A session of the user that a newer one has superseded (#3818), for the refused-session lines. */
async function supersededSession(): Promise<string> {
  const M = resolvers.Mutation as Record<string, (...args: unknown[]) => Promise<{ id: string }>>;
  const ctx = { db, userId, roles: ['READER'] } as unknown as Context;
  const app = await db.app.create({ data: { ownerUserId: userId, name: 'rl-sup', urn: `hrn:app:test:rl-sup-${generateId()}` } });
  const agent = await db.agent.create({ data: { ownerUserId: userId, name: 'rl-role', urn: `hrn:agent:test:rl-role-${generateId()}` } });
  await serveAgentBootPrompt(db, agent.id, 'Synthetic boot prompt.');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'rl', slug: 'rl', heldByUserId: userId } });
  const bind = () => M.startSession({}, { input: { id: generateId(), workerRef: worker.id, tool: 'codex', force: false } }, ctx);
  const a = await bind();
  const old = new Date(Date.now() - 72 * 3600000);
  await db.session.update({ where: { id: a.id }, data: { startedAt: old, updatedAt: old } });
  await bind();
  return a.id;
}

afterEach(() => {
  restoreLog();
  vi.restoreAllMocks();
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE;
  else process.env.MCP_SERVING_MODE = savedMode;
});

const parsed = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
const requestLines = (requestId: string | null) => parsed().filter((l) => l.event === 'request' && l.requestId === requestId);
/** The lines are written when the response closes, just after the client has read it. */
const linesOf = async (requestId: string | null, count: number) => {
  await vi.waitFor(() => expect(requestLines(requestId)).toHaveLength(count));
  // Nothing more arrives for the request.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return requestLines(requestId);
};

async function graphql(body: unknown, credential?: string, headers: Record<string, string> = {}, path = '/graphql') {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'apollo-require-preflight': 'true',
      ...(credential ? { authorization: `Bearer ${credential}` } : {}), ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, requestId: res.headers.get('x-request-id'), text: await res.text() };
}

async function mcp(body: unknown, key: string, headers: Record<string, string> = {}, path = '/mcp') {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, requestId: res.headers.get('x-request-id'), session: res.headers.get('mcp-session-id'), text: await res.text() };
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rl', version: '1' } } };
const toolCall = (name: string, args: Record<string, unknown>, id = 7) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

/** Every marker, the credentials and the e-mail address are absent from every line written. */
function expectNothingPlanted(secrets: string[]) {
  const all = lines.join('\n');
  for (const value of [...Object.values(MARK), ...secrets]) expect(all, value).not.toContain(value);
}

const FIELDS = ['time', 'level', 'service', 'release', 'event', 'surface', 'name', 'op_type', 'caller', 'session', 'outcome', 'status', 'duration_ms', 'db_ops', 'db_ms', 'db_rows', 'requestId'];

describe('#7097 GraphQL: one line per request', () => {
  it('names the schema root fields, never the client operation name, an alias or a variable, and counts the database work', async () => {
    const seen: Array<{ operationName?: string; variables?: unknown }> = [];
    const start = requestTelemetryPlugin.requestDidStart!.bind(requestTelemetryPlugin);
    vi.spyOn(requestTelemetryPlugin, 'requestDidStart').mockImplementation(async (ctx) => {
      seen.push({ operationName: ctx.request.operationName, variables: ctx.request.variables });
      return start(ctx);
    });
    const r = await graphql({
      query: `query ${MARK.operationName}($v: String!) { ${MARK.alias}: me { id } __type(name: $v) { name } __typename }`,
      operationName: MARK.operationName,
      variables: { v: MARK.variable },
    }, userKey);
    expect(r.status).toBe(200);
    // They reached the server.
    expect(JSON.stringify(seen)).toContain(MARK.operationName);
    expect(JSON.stringify(seen)).toContain(MARK.variable);
    expect(r.text).toContain(MARK.alias);

    const [line] = await linesOf(r.requestId, 1);
    expect(Object.keys(line).sort()).toEqual([...FIELDS].sort());
    expect(line).toMatchObject({
      level: 'info', service: 'hadron-server', event: 'request', surface: 'graphql', name: 'query me,__type,__typename',
      op_type: 'query', caller: 'user_key', session: 'none', outcome: 'ok', status: 200, requestId: r.requestId,
    });
    // The context builder's own credential reads count.
    expect(line.db_ops).toBeGreaterThan(0);
    expect(typeof line.duration_ms).toBe('number');
    expectNothingPlanted([userKey]);
  });

  it('writes one line for a request that fails to parse, one for a refused credential, and none of their text', async () => {
    const parse = await graphql({ query: `query ${MARK.operationName} { me { ` }, jwt);
    expect(parse.status).toBe(400);
    expect(await linesOf(parse.requestId, 1)).toEqual([expect.objectContaining({ name: 'unresolved', outcome: 'GRAPHQL_PARSE_FAILED', status: 400, caller: 'sign_in' })]);

    const anonymous = await graphql({ query: '{ me { id } }' });
    expect(await linesOf(anonymous.requestId, 1)).toEqual([expect.objectContaining({ name: 'query me', caller: 'anonymous', status: 200 })]);
    expectNothingPlanted([jwt]);
  });

  it('records a session that was named and refused, and the sign-in caller kind', async () => {
    const r = await graphql({ query: '{ __typename }' }, jwt, { 'x-hadron-session': MARK.argument });
    const [line] = await linesOf(r.requestId, 1);
    expect(line).toMatchObject({ caller: 'sign_in', session: 'refused', name: 'query __typename' });
    expectNothingPlanted([jwt]);
  });
});

describe('#7097 MCP: one line per tool call', () => {
  it('sessionful: a call is named after its registered tool, an unknown tool is not named, and arguments never appear', async () => {
    delete process.env.MCP_SERVING_MODE;
    const init = await mcp(initialize, appKey);
    expect(init.status).toBe(200);
    expect(await linesOf(init.requestId, 1)).toEqual([expect.objectContaining({ surface: 'mcp', name: 'initialize', caller: 'app_key', outcome: 'ok' })]);
    const headers = { 'mcp-session-id': init.session!, 'mcp-protocol-version': '2025-06-18' };

    const known = await mcp(toolCall('hadron_create_node', { urn: 'hrn:node:rl.com:mem:a', name: 'a', content: MARK.argument, session: MARK.argument }), appKey, headers);
    expect(known.text).toContain(MARK.argument); // it reached the tool
    const [knownLine] = await linesOf(known.requestId, 1);
    expect(Object.keys(knownLine).sort()).toEqual([...FIELDS].sort());
    expect(knownLine).toMatchObject({ surface: 'mcp', name: 'hadron_create_node', op_type: 'tools/call', caller: 'app_key', outcome: 'session_not_bound', status: 200 });
    expect(knownLine.db_ops).toBeGreaterThan(0);

    const unknown = await mcp(toolCall(MARK.tool, { a: MARK.argument }), appKey, headers);
    expect(unknown.text).toContain(MARK.tool); // it reached the server
    expect(await linesOf(unknown.requestId, 1)).toEqual([expect.objectContaining({ name: 'tools/call (unknown tool)', outcome: 'INVALID_PARAMS' })]);
    expectNothingPlanted([appKey]);
  });

  it('sessionless: a batch of two calls writes two lines, each with its own counts', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const r = await mcp([toolCall('hadron_whoami', {}, 1), toolCall('hadron_get_node', { urn: `hrn:node:rl.com:mem:${MARK.argument}` }, 2)], userKey);
    expect(r.status).toBe(200);
    const batch = await linesOf(r.requestId, 2);
    expect(batch.map((l) => l.name).sort()).toEqual(['hadron_get_node', 'hadron_whoami']);
    for (const line of batch) expect(line).toMatchObject({ caller: 'user_key', surface: 'mcp', status: 200 });
    expectNothingPlanted([userKey]);
  });
});

describe('#7097 requests refused before any handler still write their line (#7151 LOCAL F1, F2)', () => {
  it('GraphQL: malformed JSON and a query over the source cap', async () => {
    const malformed = await graphql(`{"query": "{ me { id } }", "variables": {"v": "${MARK.variable}"`, userKey);
    expect(malformed.status).toBe(400);
    expect(await linesOf(malformed.requestId, 1)).toEqual([expect.objectContaining({ surface: 'graphql', name: 'unresolved', outcome: 'HTTP_400', status: 400 })]);
    const big = await graphql({ query: `{ __typename } # ${'x'.repeat(40_000)}` }, userKey);
    expect(big.status).toBe(413);
    expect(await linesOf(big.requestId, 1)).toEqual([expect.objectContaining({ surface: 'graphql', outcome: 'HTTP_413', status: 413 })]);
    expectNothingPlanted([userKey]);
  });

  it('GraphQL: a request Apollo serves under a subpath or another case of its mount writes its line', async () => {
    for (const path of ['/graphql/x', '/graphql//', '/graphql/x/y', '/GraphQL/x']) {
      const r = await graphql({ query: '{ me { id } }' }, userKey, {}, path);
      expect(r.status, path).toBe(200);
      expect(await linesOf(r.requestId, 1), path).toEqual([expect.objectContaining({ surface: 'graphql', name: 'query me', outcome: 'ok', status: 200 })]);
    }
  });

  it('MCP: malformed JSON writes a line', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const r = await mcp(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${MARK.tool}"`, userKey);
    expect(r.status).toBe(400);
    expect(await linesOf(r.requestId, 1)).toEqual([expect.objectContaining({ surface: 'mcp', status: 400, outcome: 'HTTP_400' })]);
    expectNothingPlanted([userKey]);
  });

  it.each(['sessionless', 'sessionful'])('%s: a tools/call the SDK refuses on its schema is not ok, and in a batch keeps its own line', async (mode) => {
    let headers: Record<string, string> = {};
    if (mode === 'sessionless') process.env.MCP_SERVING_MODE = 'sessionless';
    else {
      delete process.env.MCP_SERVING_MODE;
      const init = await mcp(initialize, userKey);
      await linesOf(init.requestId, 1);
      headers = { 'mcp-session-id': init.session!, 'mcp-protocol-version': '2025-06-18' };
    }
    const noName = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { arguments: { a: MARK.argument } } }, userKey, headers);
    expect(noName.text).toContain('-32602');
    expect(await linesOf(noName.requestId, 1)).toEqual([expect.objectContaining({ name: 'tools/call (refused)', op_type: 'tools/call', outcome: 'INVALID_PARAMS', status: 200 })]);

    const unknownMethod = await mcp({ jsonrpc: '2.0', id: 4, method: 'mk7097/made-up', params: {} }, userKey, headers);
    expect(await linesOf(unknownMethod.requestId, 1)).toEqual([expect.objectContaining({ name: 'other', outcome: 'METHOD_NOT_FOUND' })]);

    if (mode === 'sessionless') {
      const batch = await mcp([toolCall('hadron_whoami', {}, 5), { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 7 } }], userKey, headers);
      const lines = await linesOf(batch.requestId, 2);
      expect(lines.map((l) => [l.name, l.outcome]).sort()).toEqual([['hadron_whoami', 'ok'], ['tools/call (refused)', 'INVALID_PARAMS']]);
    }
    expectNothingPlanted([userKey]);
  });
});

describe('#7097 refusals record their code, caller and session (#7151 LOCAL F3, F4)', () => {
  it('GraphQL: a context refusal keeps its code and names the caller read before it', async () => {
    const r = await graphql({ query: '{ me { id } }' }, mcpOnlyKey);
    expect(r.status).toBe(403);
    expect(await linesOf(r.requestId, 1)).toEqual([expect.objectContaining({ caller: 'user_key', outcome: 'FORBIDDEN', status: 403 })]);
    expectNothingPlanted([mcpOnlyKey]);
  });

  it('GraphQL and MCP: a superseded session is refused, with its code', async () => {
    const stale = await supersededSession();
    const g = await graphql({ query: '{ __typename }' }, jwt, { 'x-hadron-session': stale });
    expect(g.status).toBe(409);
    expect(await linesOf(g.requestId, 1)).toEqual([expect.objectContaining({ session: 'refused', outcome: 'SESSION_SUPERSEDED', status: 409 })]);

    process.env.MCP_SERVING_MODE = 'sessionless';
    const m = await mcp(toolCall('hadron_whoami', {}), jwt, { 'x-hadron-session': stale });
    expect(m.status).toBe(409);
    expect(await linesOf(m.requestId, 1)).toEqual([expect.objectContaining({ surface: 'mcp', session: 'refused', outcome: 'SESSION_SUPERSEDED', status: 409 })]);
  });
});

describe('#7097 a failing logger changes nothing', () => {
  const normalize = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>');

  it('answers and refuses exactly as with the line on', async () => {
    const run = async () => {
      const out: Array<{ status: number; text: string }> = [];
      for (const [body, credential] of [
        [{ query: '{ me { githubUsername } }' }, userKey],
        [{ query: '{ me { githubUsername } }' }, undefined],
        [{ query: '{ me { githubUsername } }' }, 'hdr_user_notakey'],
        [{ query: '{ nope }' }, userKey],
      ] as const) {
        const r = await graphql(body, credential);
        out.push({ status: r.status, text: normalize(r.text) });
      }
      process.env.MCP_SERVING_MODE = 'sessionless';
      const m = await mcp(toolCall('hadron_whoami', {}), userKey);
      out.push({ status: m.status, text: normalize(m.text) });
      delete process.env.MCP_SERVING_MODE;
      return out;
    };
    const withLine = await run();
    await vi.waitFor(() => expect(parsed().filter((l) => l.event === 'request')).toHaveLength(5));

    vi.spyOn(log, 'info').mockImplementation(() => { throw new Error('logger down'); });
    vi.spyOn(log, 'warn').mockImplementation(() => { throw new Error('logger down'); });
    const withThrowingLogger = await run();
    expect(withThrowingLogger).toEqual(withLine);
  });
});

describe('#7162 which paths open a request scope, and which get the large-body limit', () => {
  it.each([
    ['/mcp', 1],
    ['/MCP/', 1],
    ['/mcp/x', 0],
    ['/mcpx', 0],
  ])('MCP POST %s writes %i line(s)', async (path, count) => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const r = await mcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, userKey, {}, path);
    expect(await linesOf(r.requestId, count)).toHaveLength(count);
  });

  it.each([['/graphql', 1], ['/GraphQL/', 1], ['/graphql/x', 1], ['/graphqlx', 0], ['/graphq', 0]])('GraphQL POST %s writes %i line(s)', async (path, count) => {
    const r = await graphql({ query: '{ me { id } }' }, userKey, {}, path);
    expect(await linesOf(r.requestId, count)).toHaveLength(count);
  });

  // The default parser limit is 100 kB, the GraphQL mounts' is 25 MB. Express and the scope middleware match a mount in any
  // case, so the parser must as well: `/GraphQL` is the same endpoint as `/graphql`.
  it.each(['/graphql', '/GraphQL', '/GRAPHQL/', '/graphql/x'])('%s takes a 150 kB body, as the mount does', async (path) => {
    const r = await graphql({ query: '{ me { id } }', variables: { pad: 'x'.repeat(150_000) } }, userKey, {}, path);
    expect(r.status, path).toBe(200);
    expect(await linesOf(r.requestId, 1), path).toEqual([expect.objectContaining({ surface: 'graphql', outcome: 'ok', status: 200 })]);
  });

  it('a path that is no mount keeps the 100 kB limit', async () => {
    const res = await fetch(`${baseUrl}/graphqlx`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'x'.repeat(150_000) }) });
    expect(res.status).toBe(413);
  });
});

describe('#7162 a tool handler that throws writes exactly one line, named for the tool', () => {
  it.each(['sessionless', 'sessionful'])('%s', async (mode) => {
    let headers: Record<string, string> = {};
    if (mode === 'sessionless') process.env.MCP_SERVING_MODE = 'sessionless';
    else {
      delete process.env.MCP_SERVING_MODE;
      const init = await mcp(initialize, userKey);
      await linesOf(init.requestId, 1);
      headers = { 'mcp-session-id': init.session!, 'mcp-protocol-version': '2025-06-18' };
    }
    // hadron_whoami reads the caller's handle for its `signed in as:` line, a read the credential check does not make.
    const realFindUnique = db.user.findUnique.bind(db.user) as (args: unknown) => Promise<unknown>;
    vi.spyOn(db.user, 'findUnique').mockImplementation(((args: { select?: { handle?: unknown } } | undefined) =>
      args?.select?.handle ? Promise.reject(new Error(`${MARK.argument} the database is gone`)) : realFindUnique(args)) as never);
    const r = await mcp(toolCall('hadron_whoami', {}, 9), userKey, headers);
    expect(r.status).toBe(200);
    expect(r.text).toContain('isError');
    const [line] = await linesOf(r.requestId, 1);
    expect(line).toMatchObject({ surface: 'mcp', name: 'hadron_whoami', op_type: 'tools/call', outcome: 'TOOL_ERROR', status: 200 });
    expectNothingPlanted([userKey]);
  });

  it('sessionful: each request on one session writes its own line with its own outcome', async () => {
    delete process.env.MCP_SERVING_MODE;
    const init = await mcp(initialize, userKey);
    await linesOf(init.requestId, 1);
    const headers = { 'mcp-session-id': init.session!, 'mcp-protocol-version': '2025-06-18' };
    const first = await mcp({ jsonrpc: '2.0', id: 11, method: 'mk7162/made-up', params: {} }, userKey, headers);
    const second = await mcp({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { arguments: {} } }, userKey, headers);
    const third = await mcp(toolCall('hadron_whoami', {}, 13), userKey, headers);
    expect(await linesOf(first.requestId, 1)).toEqual([expect.objectContaining({ name: 'other', outcome: 'METHOD_NOT_FOUND' })]);
    expect(await linesOf(second.requestId, 1)).toEqual([expect.objectContaining({ name: 'tools/call (refused)', outcome: 'INVALID_PARAMS' })]);
    expect(await linesOf(third.requestId, 1)).toEqual([expect.objectContaining({ name: 'hadron_whoami', outcome: 'ok' })]);
  });
});
