/**
 * #5814 (cor:agt:070:07): "every call counts as a use: reads included, and calls the platform refuses" — here for the MCP
 * tools an App key can call. STAGE 1, the inventory: each probe is one door, driven over the REAL Streamable HTTP
 * transport (`handleMcpRequest`), which `createTestableMcpServer.callTool` bypasses, and reads `host_key_uses` after the
 * call from the outer client.
 *
 * Doors (all in `src/composition/mcp/server.ts` and the `*Tools.ts` files beside it; every one registers through the single
 * `registerTool` gate in `createMcpServerInstance`, whose `withToolErrorBoundary` is the one dispatch boundary):
 *   - ADMITTED:        a tool answers (hadron_whoami, hadron_list_memories).
 *   - REFUSED BY TOOL: a tool answers `isError` (hadron_end_session on an unknown session; hadron_get_node on an unknown urn).
 *   - THROWS:          a tool whose handler throws is a call too (covered at unit level in hostKeyUseMcp5814.test.ts).
 *   - DELEGATING:      a tool that delegates to a door that already records (hadron_end_session of a user-less session
 *                      the host key may not end: `appPrincipalSessionWriteAllowed` records the `session` refusal itself):
 *                      one call is ONE row, never two.
 *   - CONTROL:         a key that never held `host:operate` is not a host key; its calls record nothing.
 *
 * #6716 (cor:agt:070:04, QMV = A) turned the host-key probes around: a host key now gets no MCP tool at all. Its call is
 * refused at `tools/call`, before the SDK or any door sees it, as a JSON-RPC error with `data.code` HOST_KEY_MCP_REFUSED,
 * and that refusal is its one row (action `mcp`, the code, no count). The plain-key controls are unchanged.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../auth/middleware/auth.js';
import { joinHostForKey } from '../test/agentTeamHost.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});

let appId: string;
let hostKey: { id: string; raw: string };
let plainKey: { id: string; raw: string };

async function mkKey(label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const row = await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label } });
  return { id: row.id, raw };
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'inv5814', urn: `inv5814-${suffix}` } });
  const manager = await db.user.create({ data: { id: generateId(), githubId: 99_581, githubUsername: `inv-${suffix}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team` } });
  appId = app.id;
  hostKey = await mkKey('orca1');
  plainKey = await mkKey('plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await (resolvers.Mutation as any).grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
});

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'router', version: '1.0.0' } },
};
async function post(body: unknown, opts: { key: string; mcpSession?: string }) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${opts.key}`,
  };
  if (opts.mcpSession) headers['mcp-session-id'] = opts.mcpSession;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
async function open(key: string): Promise<string> {
  const res = await post(initializeBody, { key });
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key, mcpSession: id });
  return id;
}
let rpc = 10;
async function rpcCall(mcpSession: string, key: string, method: string, params: Record<string, unknown>) {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method, params }, { key, mcpSession });
  expect(res.status).toBe(200);
  const raw = await res.text();
  const data = raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw;
  return JSON.parse(data).result as any;
}
/** #6716: one tool call on an open transport, the whole JSON-RPC answer (a host key's call answers an error, no result). */
async function rawCall(mcpSession: string, key: string, name: string, args: unknown = {}) {
  const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } }, { key, mcpSession });
  expect(res.status).toBe(200);
  const raw = await res.text();
  return JSON.parse(raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? raw) as { result?: unknown; error?: { data?: { code?: string } } };
}
const HOST_KEY_MCP_REFUSED = 'HOST_KEY_MCP_REFUSED';
/** #6716: the host key's call is refused with the typed code and answers nothing. */
async function expectHostKeyRefused(mcpSession: string, name: string, args: unknown = {}) {
  const m = await rawCall(mcpSession, hostKey.raw, name, args);
  expect(m.result, JSON.stringify(m)).toBeUndefined();
  expect(m.error?.data?.code).toBe(HOST_KEY_MCP_REFUSED);
}
/** One tool call on an open transport: the tool's text and whether it was an `isError` result. */
async function call(mcpSession: string, key: string, name: string, args: Record<string, unknown> = {}) {
  const result = await rpcCall(mcpSession, key, 'tools/call', { name, arguments: args });
  return { isError: result?.isError === true, text: (result?.content?.[0]?.text ?? '') as string };
}
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });

describe('#5814 inventory: the doors an App key calls on /mcp', () => {
  it('the door list: every tool a host key can see is one registered gate (the inventory the record covers)', async () => {
    const m = await open(hostKey.raw);
    const listed = await rpcCall(m, hostKey.raw, 'tools/list', {});
    const names = (listed.tools as Array<{ name: string }>).map((t) => t.name).sort();
    // Not a snapshot of the catalogue (tools come and go): the probes below name the doors, and this proves the doors exist.
    for (const door of ['hadron_whoami', 'hadron_end_session', 'hadron_get_node', 'hadron_list_memories']) expect(names).toContain(door);
    expect(names.length).toBeGreaterThan(40);
  });

  it('ADMITTED, turned around by #6716: a call a tool would answer is refused for a host key; one row, mcp, HOST_KEY_MCP_REFUSED, count null', async () => {
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_whoami');
    const rows = await uses(hostKey.id);
    expect(rows.map((x) => [x.action, x.refusedCode, x.count])).toEqual([['mcp', HOST_KEY_MCP_REFUSED, null]]);
    expect(rows[0]!.hostId).toBe('orca1');
    expect(rows[0]!.appId).toBe(appId);
  });

  it('ADMITTED, empty answer, turned around by #6716: a list a tool would answer empty is refused for a host key; one row', async () => {
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_list_memories');
    expect((await uses(hostKey.id)).map((x) => [x.action, x.refusedCode])).toEqual([['mcp', HOST_KEY_MCP_REFUSED]]);
  });

  it('REFUSED BY TOOL, turned around by #6716: a call the tool would refuse is refused before the tool, one row with HOST_KEY_MCP_REFUSED', async () => {
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_get_node', { urn: 'hrn:node:nowhere.example:nothing:nope' });
    const rows = await uses(hostKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe('mcp');
    expect(rows[0]!.refusedCode).toBe(HOST_KEY_MCP_REFUSED);
  });

  it('DELEGATING, turned around by #6716: a tool whose own door would record is never reached; one row, the MCP refusal, not two', async () => {
    const session = await db.session.create({ data: { id: generateId(), appId }, select: { id: true } });
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_end_session', { id: session.id, handoff: 'x' });
    const rows = await uses(hostKey.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe('mcp');
    expect(rows[0]!.refusedCode).toBe(HOST_KEY_MCP_REFUSED);
  });

  it('CONTROL: a key that never held host:operate records nothing, whatever it calls', async () => {
    const m = await open(plainKey.raw);
    await call(m, plainKey.raw, 'hadron_whoami');
    await call(m, plainKey.raw, 'hadron_get_node', { urn: 'hrn:node:nowhere.example:nothing:nope' });
    expect(await uses(plainKey.id)).toHaveLength(0);
  });

  it('SDK ARGUMENT VALIDATION (Victor FIT, #171583), turned around by #6716: invalid arguments from a host key get the MCP refusal before the SDK validates; one row; a plain key records none', async () => {
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_get_node', { urn: 12345 });
    expect((await uses(hostKey.id)).map((x) => [x.action, x.refusedCode, x.count])).toEqual([['mcp', HOST_KEY_MCP_REFUSED, null]]);
    const p = await open(plainKey.raw);
    await call(p, plainKey.raw, 'hadron_get_node', { urn: 12345 });
    expect(await uses(plainKey.id)).toHaveLength(0);
  });

  it('UNKNOWN TOOL (blind P2, #171884), turned around by #6716: a host key naming no registered tool gets the MCP refusal, not the SDK\'s; one row', async () => {
    const m = await open(hostKey.raw);
    await expectHostKeyRefused(m, 'hadron_no_such_tool');
    expect((await uses(hostKey.id)).map((x) => [x.action, x.refusedCode, x.count])).toEqual([['mcp', HOST_KEY_MCP_REFUSED, null]]);
    const p = await open(plainKey.raw);
    await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: 'hadron_no_such_tool', arguments: {} } }, { key: plainKey.raw, mcpSession: p });
    expect(await uses(plainKey.id)).toHaveLength(0);
  });

  it('a request refused before the key authenticates is not a key use', async () => {
    const res = await post(initializeBody, { key: `${APP_KEY_PREFIX}${'0'.repeat(64)}` });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('a protocol call that is no tool call (tools/list) is not a tool use', async () => {
    const m = await open(hostKey.raw);
    await rpcCall(m, hostKey.raw, 'tools/list', {});
    expect(await uses(hostKey.id)).toHaveLength(0);
  });
});
