/**
 * #6716 (cor:agt:070:04, QMV = A: "Refuse it: a host key gets no MCP tools"; the use record is cor:agt:070:07).
 *
 * A key that holds, or ever held, `host:operate` is refused EVERY MCP tool at `tools/call`, before the SDK looks at the
 * tool name or its arguments, with one typed refusal: a JSON-RPC error whose `data.code` is `HOST_KEY_MCP_REFUSED`. Each
 * refused call is one use row: action `mcp`, that code, no count. `tools/list` is unchanged. GraphQL is out of scope.
 *
 * Over the real Streamable HTTP transport (`handleMcpRequest`), sessionful and sessionless, single calls and a batch; the
 * later-registered tool and the failed scope lookup at the unit, over an in-memory transport into a real server instance.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey, mintUserApiKey } from '../../auth/middleware/auth.js';
import { joinHostForKey } from '../test/agentTeamHost.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../../../composition/mcp/server.js';
import { DISABLED_TEAM_TOOLS } from '../../../shared/mcp/disabledTools.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

vi.setConfig({ testTimeout: 30_000 });

const CODE = 'HOST_KEY_MCP_REFUSED';

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE; else process.env.MCP_SERVING_MODE = savedMode;
  vi.restoreAllMocks();
});

let appId: string;
let managerId: string;
let hostKey: { id: string; raw: string };
let plainKey: { id: string; raw: string };
let userKey: string;

async function mkKey(label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  const row = await db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label } });
  return { id: row.id, raw };
}
const managerCtx = () => ({ db, userId: managerId, roles: ['READER'] } as Context);
async function grantHost(keyId: string, hostId: string) {
  await joinHostForKey(db, keyId, hostId);
  await (resolvers.Mutation as any).grantAppKeyScope({}, { id: keyId, scope: 'host:operate', hostId }, managerCtx());
}

beforeEach(async () => {
  await cleanDb(db);
  delete process.env.MCP_SERVING_MODE;
  const suffix = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'r6716', urn: `r6716-${suffix}` } });
  const manager = await db.user.create({ data: { id: generateId(), githubId: 96_716, githubUsername: `r6716-${suffix}`, roles: ['READER'] }, select: { id: true } });
  managerId = manager.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.id}:team` } });
  appId = app.id;
  hostKey = await mkKey('orca1');
  plainKey = await mkKey('plain');
  await grantHost(hostKey.id, 'orca1');
  userKey = (await mintUserApiKey(db, { userId: manager.id, label: 'u', createdBy: manager.id, issuedVia: 'portal' })).rawKey;
});

const initializeBody = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'r6716', version: '1.0.0' } },
};
async function post(body: unknown, opts: { key: string; mcpSession?: string }) {
  const headers: Record<string, string> = {
    accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${opts.key}`,
  };
  if (opts.mcpSession) headers['mcp-session-id'] = opts.mcpSession;
  return fetch(`${baseUrl}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
}
/** A sessionful connection; undefined on the sessionless path, where every POST stands alone. */
async function open(key: string): Promise<string | undefined> {
  if (process.env.MCP_SERVING_MODE === 'sessionless') return undefined;
  const res = await post(initializeBody, { key });
  expect(res.status).toBe(200);
  const id = res.headers.get('mcp-session-id')!;
  await res.text();
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key, mcpSession: id });
  return id;
}
/** Every JSON-RPC message in one HTTP answer (SSE or plain JSON, a single message or a batch). */
async function messages(res: Response): Promise<any[]> {
  const raw = await res.text();
  const datas = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
  const parsed = datas.length ? datas : [JSON.parse(raw)];
  return parsed.flatMap((m) => (Array.isArray(m) ? m : [m]));
}
let rpc = 10;
const toolCall = (name: string, args: unknown = {}) => ({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name, arguments: args } });
async function call(mcpSession: string | undefined, key: string, name: string, args: unknown = {}) {
  const res = await post(toolCall(name, args), { key, mcpSession });
  expect(res.status).toBe(200);
  const [m] = await messages(res);
  return m as { result?: any; error?: { code: number; message: string; data?: { code?: string } } };
}
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });
const shapes = async (keyId: string) => (await uses(keyId)).map((x) => [x.action, x.refusedCode, x.count]);
const REFUSAL_MESSAGE = 'This App key holds, or once held, the host:operate scope, and a host key gets no MCP tools. No tool was run. Use a separate App key for MCP.';
/** The whole refusal contract: JSON-RPC -32000, data.code HOST_KEY_MCP_REFUSED, the fixed message, no result. */
function expectRefused(m: { result?: unknown; error?: { code: number; message: string; data?: { code?: string } } }) {
  expect(m.result, JSON.stringify(m)).toBeUndefined();
  expect(m.error?.code, JSON.stringify(m)).toBe(-32000);
  expect(m.error?.data?.code, JSON.stringify(m)).toBe(CODE);
  expect(m.error?.message).toBe(REFUSAL_MESSAGE);
}
/** amalit_whoami answered for real: a result, not an error, whose text says who signed in. */
function expectWhoami(m: Awaited<ReturnType<typeof call>>, signedInAs: RegExp) {
  expect(m.error, JSON.stringify(m)).toBeUndefined();
  expect(m.result?.isError, JSON.stringify(m)).toBeUndefined();
  expect(m.result?.content?.[0]?.text, JSON.stringify(m)).toMatch(signedInAs);
}

describe.each([['sessionful'], ['sessionless']])('#6716 a host key gets no MCP tools (%s)', (mode) => {
  beforeEach(() => {
    if (mode === 'sessionless') process.env.MCP_SERVING_MODE = 'sessionless';
  });

  it('A1: a live host key is refused a read tool and a write tool, nothing is read or written, one use row each', async () => {
    const m = await open(hostKey.raw);
    expectRefused(await call(m, hostKey.raw, 'amalit_list_memories'));
    const before = await db.memory.count();
    expectRefused(await call(m, hostKey.raw, 'amalit_create_memory', { name: 'leak', slug: 'leak6716' }));
    expect(await db.memory.count()).toBe(before);
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null], ['mcp', CODE, null]]);
    expect((await uses(hostKey.id)).every((u) => u.hostId === 'orca1' && u.appId === appId)).toBe(true);
  });

  it('A2: a key whose host:operate was revoked stays refused on MCP', async () => {
    await (resolvers.Mutation as any).revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, managerCtx());
    const m = await open(hostKey.raw);
    expectRefused(await call(m, hostKey.raw, 'amalit_whoami'));
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null]]);
  });

  it('A3: an ordinary App key and a user key work as before', async () => {
    const p = await open(plainKey.raw);
    expectWhoami(await call(p, plainKey.raw, 'amalit_whoami'), /signed in as: App .* via App Key/);
    const u = await open(userKey);
    expectWhoami(await call(u, userKey, 'amalit_whoami'), /signed in as: /);
    expect(await uses(plainKey.id)).toHaveLength(0);
  });

  it('A7: bad arguments, an unknown tool and a disabled tool get the same typed refusal, one row each', async () => {
    expect(DISABLED_TEAM_TOOLS.length).toBeGreaterThan(0);
    const m = await open(hostKey.raw);
    expectRefused(await call(m, hostKey.raw, 'amalit_get_node', { urn: 12345 }));
    expectRefused(await call(m, hostKey.raw, 'hadron_no_such_tool_6716'));
    expectRefused(await call(m, hostKey.raw, DISABLED_TEAM_TOOLS[0]!));
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null], ['mcp', CODE, null], ['mcp', CODE, null]]);
  });

  it('A5 (#6740): the tools moved to runTools.ts and validateTools.ts are refused too, and run for a plain key', async () => {
    const m = await open(hostKey.raw);
    expectRefused(await call(m, hostKey.raw, 'amalit_run_task', { task: 'hrn:node:nowhere.example:nothing:nope' }));
    expectRefused(await call(m, hostKey.raw, 'amalit_validate', { urn: 'hrn:node:nowhere.example:nothing:nope' }));
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null], ['mcp', CODE, null]]);
    // Control: the same two tools reach their own handlers for a key that never held host:operate.
    const p = await open(plainKey.raw);
    for (const name of ['amalit_run_task', 'amalit_validate']) {
      const r = await call(p, plainKey.raw, name, { task: 'hrn:node:nowhere.example:nothing:nope', urn: 'hrn:node:nowhere.example:nothing:nope' });
      expect(r.error?.data?.code, JSON.stringify(r)).not.toBe(CODE);
    }
    expect(await uses(plainKey.id)).toHaveLength(0);
  });

  it('A8: in a batch, each call is refused and recorded once; tools/list in the same batch still answers', async () => {
    const m = await open(hostKey.raw);
    const calls = [toolCall('amalit_whoami'), toolCall('amalit_list_memories'), toolCall('hadron_no_such_tool_6716')];
    const list = { jsonrpc: '2.0', id: rpc++, method: 'tools/list' };
    const res = await post([...calls, list], { key: hostKey.raw, mcpSession: m });
    expect(res.status).toBe(200);
    const answers = await messages(res);
    expect(answers).toHaveLength(4);
    // Each answer is matched to its request by id, in whatever order they come.
    const byId = new Map(answers.map((a) => [a.id, a]));
    for (const c of calls) expectRefused(byId.get(c.id));
    expect(byId.get(list.id)?.result?.tools?.length, JSON.stringify(byId.get(list.id))).toBeGreaterThan(40);
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null], ['mcp', CODE, null], ['mcp', CODE, null]]);
  });

  it('tools/list stays as it is for a host key, and is no use', async () => {
    const m = await open(hostKey.raw);
    const res = await post({ jsonrpc: '2.0', id: rpc++, method: 'tools/list' }, { key: hostKey.raw, mcpSession: m });
    const [answer] = await messages(res);
    expect(answer.result.tools.length).toBeGreaterThan(40);
    expect(await uses(hostKey.id)).toHaveLength(0);
  });
});

describe('#6716 the check is made per call', () => {
  it('A4: a scope granted while a connection is open refuses that connection\'s next call', async () => {
    const m = await open(plainKey.raw);
    expectWhoami(await call(m, plainKey.raw, 'amalit_whoami'), /signed in as: App .* via App Key/);
    await grantHost(plainKey.id, 'orca2');
    expectRefused(await call(m, plainKey.raw, 'amalit_whoami'));
    expect(await shapes(plainKey.id)).toEqual([['mcp', CODE, null]]);
  });
});

describe('#6716 GraphQL is out of scope', () => {
  it('A6: the same host key still collects its host\'s operations over GraphQL', async () => {
    const res = await fetch(`${baseUrl}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hostKey.raw}` },
      body: JSON.stringify({ query: 'mutation($a: String!) { collectHostOperations(appRef: $a, first: 1) { id } }', variables: { a: appId } }),
    });
    const body = await res.json() as { data?: { collectHostOperations?: unknown[] }; errors?: unknown };
    expect(body.errors, JSON.stringify(body)).toBeUndefined();
    expect(body.data?.collectHostOperations).toEqual([]);
    expect((await uses(hostKey.id)).map((u) => u.action)).toContain('collect');
  });
});

describe('#6716 at the unit: one place in front of every tool', () => {
  const withClient = async <T>(appKeyId: string, register: (s: ReturnType<typeof createMcpServerInstance>) => void, fn: (c: Client) => Promise<T>): Promise<T> => {
    const instance = createMcpServerInstance({ appKeyId, appId, roles: [] } as never, () => undefined, null);
    register(instance);
    const client = new Client({ name: 'r6716-unit', version: '1' });
    const [local, remote] = InMemoryTransport.createLinkedPair();
    await instance.connect(remote);
    await client.connect(local);
    try { return await fn(client); } finally { await client.close(); await instance.close(); }
  };
  const answer = (c: Client, name: string) => c.callTool({ name, arguments: {} }).then(
    (r) => ({ ok: r as any, err: null as any }),
    (e: any) => ({ ok: null as any, err: e }),
  );

  it('A5: a tool registered later, with no check of its own, is refused for a host key and answers a plain key', async () => {
    let ran = 0;
    const late = (s: ReturnType<typeof createMcpServerInstance>) => {
      (s as unknown as { tool: (...a: unknown[]) => unknown }).tool('hadron_late_6716', 'A tool added after #6716.', { x: z.string().optional() }, async () => {
        ran += 1;
        return { content: [{ type: 'text', text: 'ran' }] };
      });
    };
    const refused = await withClient(hostKey.id, late, (c) => answer(c, 'hadron_late_6716'));
    expect(refused.ok, JSON.stringify(refused.ok)).toBeNull();
    expect(refused.err?.data?.code).toBe(CODE);
    expect(ran).toBe(0);
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null]]);
    const admitted = await withClient(plainKey.id, late, (c) => answer(c, 'hadron_late_6716'));
    expect(admitted.err).toBeNull();
    expect(ran).toBe(1);
  });

  it('A9: when the lookup of the key\'s scopes fails, the call is refused, not admitted', async () => {
    let ran = 0;
    const late = (s: ReturnType<typeof createMcpServerInstance>) => {
      (s as unknown as { tool: (...a: unknown[]) => unknown }).tool('hadron_late_6716', 'probe', { x: z.string().optional() }, async () => {
        ran += 1;
        return { content: [{ type: 'text', text: 'ran' }] };
      });
    };
    const findFirst = db.appKeyScope.findFirst.bind(db.appKeyScope);
    vi.spyOn(db.appKeyScope, 'findFirst').mockImplementation(((args: any) => {
      if (args?.where?.scope === 'host:operate' && !('revokedAt' in (args.where ?? {}))) return Promise.reject(new Error('lookup down (6716 sentinel)'));
      return findFirst(args);
    }) as never);
    const refused = await withClient(plainKey.id, late, (c) => answer(c, 'hadron_late_6716'));
    expect(refused.ok, JSON.stringify(refused.ok)).toBeNull();
    // Its own typed answer, never the host-key refusal (the key may be an ordinary one) and never the database's error.
    expect(refused.err?.code).toBe(-32603);
    expect(refused.err?.data?.code).toBe('INTERNAL_SERVER_ERROR');
    expect(String(refused.err?.message)).toMatch(/could not be checked/);
    expect(String(refused.err?.message)).not.toMatch(/sentinel|lookup down/);
    expect(ran).toBe(0);
    // The record is attempted, but a key whose scopes cannot be read cannot be placed under a host: no row.
    expect(await uses(plainKey.id)).toHaveLength(0);
  });
});

// #6858 F1 (cor:agt:070:07: "calls the platform refuses" count): the SDK checks a `tools/call` envelope before any of our
// handlers run, so a malformed one used to get its `-32602` with no typed refusal and no use row, even from a host key.
const MALFORMED_ENVELOPES: Array<[string, (id: number) => unknown]> = [
  ['no params', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call' })],
  ['no name', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { arguments: {} } })],
  ['a numeric name', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 12345, arguments: {} } })],
  ['arguments a string', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'amalit_whoami', arguments: 'nope' } })],
  ['arguments an array', (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'amalit_whoami', arguments: [] } })],
];
describe.each([['sessionful'], ['sessionless']])('#6858 F1: a malformed tools/call is refused for a host key, before the SDK\'s envelope check (%s)', (mode) => {
  beforeEach(() => {
    if (mode === 'sessionless') process.env.MCP_SERVING_MODE = 'sessionless';
  });
  const send = async (key: string, session: string | undefined, build: (id: number) => unknown) => {
    const res = await post(build(rpc++), { key, mcpSession: session });
    expect(res.status).toBe(200);
    const [m] = await messages(res);
    return m as { result?: unknown; error?: { code: number; message: string; data?: { code?: string } } };
  };

  it.each(MALFORMED_ENVELOPES)('a host key sending %s gets the typed refusal and one use row', async (_name, build) => {
    const m = await open(hostKey.raw);
    expectRefused(await send(hostKey.raw, m, build));
    expect(await shapes(hostKey.id)).toEqual([['mcp', CODE, null]]);
  });

  it.each(MALFORMED_ENVELOPES)('control: a plain App key and a user key sending %s keep the SDK\'s -32602 and leave no row', async (_name, build) => {
    const p = await open(plainKey.raw);
    const plain = await send(plainKey.raw, p, build);
    expect(plain.error?.code, JSON.stringify(plain)).toBe(-32602);
    expect(plain.error?.data?.code).toBeUndefined();
    const u = await open(userKey);
    const user = await send(userKey, u, build);
    expect(user.error?.code, JSON.stringify(user)).toBe(-32602);
    expect(user.error?.data?.code).toBeUndefined();
    expect(await uses(plainKey.id)).toHaveLength(0);
    expect(await uses(hostKey.id)).toHaveLength(0);
  });
});
