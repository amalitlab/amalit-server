/**
 * #4534 step 4: the MCP tools are named `amalit_*`, and every `hadron_*` name a tool had is still callable, translated once
 * in front of every gate. One pin per gate that is keyed on a tool's name: called by its former name on `main` of the
 * moment without the translation, a tool is unknown; translated too late, the gate would not recognise it.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { DISABLED_TEAM_TOOLS } from '../../shared/mcp/disabledTools.js';
import { STRICT_INPUT_TOOLS } from '../../shared/mcp/amalitMcpServer.js';
import { currentToolName, FORMER_TOOL_NAMES, LIST_FORMER_TOOL_NAMES, listedTools } from '../../shared/mcp/renamedToolNames.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { sessionNamesOfRequest } from '../../modules/platform/lib/mcpNamedSession.js';
import { createMcpServerInstance, SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS } from '../mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const former = (name: string) => name.replace(/^amalit_/, 'hadron_');
let server: Server;
let base: string;
const savedMode = process.env.MCP_SERVING_MODE;
beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE;
  else process.env.MCP_SERVING_MODE = savedMode;
});

let user: { id: string };
let memory: { id: string; urn: string };
beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  user = await db.user.create({ data: { id: generateId(), handle: `t4534-${suffix}`, email: `t4534-${suffix}@example.com`, roles: ['READER'] } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'T', urn: `t4534-${suffix}.com` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  memory = await db.memory.create({ data: { id: generateId(), name: 'm', urn: `${org.urn}:m`, class: 'knowledge', organizationId: org.id } as never });
});

const auth = (): AuthContext => ({ userId: user.id, roles: ['READER'], clientId: `user:${user.id}` }) as AuthContext;
async function withClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
  const instance = createMcpServerInstance(auth() as never, () => undefined, null);
  const client = new Client({ name: 't4534', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await instance.connect(remote);
  await client.connect(local);
  try { return await run(client); } finally { await client.close(); await instance.close(); }
}
/** What the client sees of a call: the result, or the JSON-RPC error. */
async function answer(client: Client, name: string, args: Record<string, unknown> = {}) {
  try {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') };
  } catch (e) {
    return { isError: true, code: (e as { code?: number }).code, text: (e as Error).message };
  }
}

/** Tools first served after the rename: they never had a `hadron_*` name, so the table leaves them out. */
const SERVED_SINCE_THE_RENAME: string[] = [];

describe('the table of former names (#4534)', () => {
  it('holds exactly names of served tools, and tools/list answers the current names only', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); // five of them are served only where signing is on
    const listed = (await withClient((c) => c.listTools())).tools.map((t) => t.name);
    const current = FORMER_TOOL_NAMES.map(currentToolName);
    expect(current.filter((n) => !listed.includes(n))).toEqual([]);
    // Both ways: every served tool has its former name, except a tool added after the rename, which is named here.
    expect(listed.filter((n) => !current.includes(n))).toEqual(SERVED_SINCE_THE_RENAME);
    expect(listed.filter((n) => !n.startsWith('amalit_'))).toEqual([]);
    expect(LIST_FORMER_TOOL_NAMES).toBe(false);
  });

  it('the listing switch adds a copy of each renamed tool under its former name, and nothing else', () => {
    const tools = [{ name: 'amalit_get_node', description: 'd' }, { name: 'amalit_added_later', description: 'e' }];
    expect(listedTools(tools)).toEqual(tools);
    expect(listedTools(tools, true)).toEqual([...tools, { name: 'hadron_get_node', description: 'd' }]);
  });

  it('translates only a former name: any other value comes back as it was', () => {
    expect(currentToolName('hadron_get_node')).toBe('amalit_get_node');
    for (const other of ['amalit_get_node', 'hadron_added_later', 'HADRON_GET_NODE', 'hadron_get_node ', 'constructor', '', undefined, 7]) {
      expect(currentToolName(other)).toBe(other);
    }
  });

  it('a tool the deployment does not serve stays unknown under its former name (signing off)', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    await withClient(async (c) => {
      for (const name of ['amalit_create_grant', 'hadron_create_grant']) {
        const got = await answer(c, name, { session: 'x' });
        expect([got.code, got.text], name).toEqual([-32602, expect.stringContaining(`Tool ${name} not found`)]); // the sent name (#7861)
      }
    });
  });

  it('a switched-off tool is unknown under both names, and the refusal names what the caller sent', async () => {
    expect(DISABLED_TEAM_TOOLS.length).toBeGreaterThan(60);
    await withClient(async (c) => {
      for (const name of DISABLED_TEAM_TOOLS) {
        expect(FORMER_TOOL_NAMES, name).not.toContain(former(name));
        for (const sent of [name, former(name)]) {
          const got = await answer(c, sent);
          expect([got.code, got.text], sent).toEqual([-32602, expect.stringContaining(`Tool ${sent} not found`)]);
        }
      }
    });
  });
});

describe('one answer for both names, gate by gate (#4534)', () => {
  it('every renamed tool: a call that names a session which is not the caller\'s gets the same answer under both names', async () => {
    // Binding tools act on `session` themselves or write a row per call; they have their own pins.
    const binds = new Set(['amalit_start_session', 'amalit_end_session']);
    const clock = (t: string) => t.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    const gated: string[] = [];
    await withClient(async (c) => {
      for (const old of FORMER_TOOL_NAMES) {
        const name = currentToolName(old);
        if (binds.has(name)) continue;
        const [a, b] = [await answer(c, name, { session: 'not-mine' }), await answer(c, old, { session: 'not-mine' })];
        expect({ ...b, text: clock(b.text) }, old).toEqual({ ...a, text: clock(a.text) });
        expect(b.text, old).not.toContain(old);
        if (b.text.startsWith('[session_not_bound]')) gated.push(name);
      }
    });
    // The tools that reach the session gate are named, so a count cannot pass on one (#7861 item 4); the rest stop at the
    // SDK's own argument check. The same list is pinned, under both names, in toolRenameFollowups7861.test.ts.
    expect(gated.sort()).toEqual(['amalit_get_instructions', 'amalit_get_question', 'amalit_list_question_logs', 'amalit_list_questions', 'amalit_run_task']);
  });

  it('writer gate: a former name writes nothing under a session that is not the caller\'s, and writes without one', async () => {
    const urn = (loc: string) => `hrn:node:${memory.urn}:${loc}`;
    await withClient(async (c) => {
      expect((await answer(c, 'hadron_create_node', { urn: urn('a'), name: 'a', session: 'not-mine' })).text).toMatch(/^\[session_not_bound\] amalit_create_node:/);
      expect(await db.node.count({ where: { memoryId: memory.id } })).toBe(0);
      expect((await answer(c, 'hadron_create_node', { urn: urn('a'), name: 'a' })).isError).toBe(false);
    });
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'a' } })).toBe(1);
  });

  it('strict input: the batch write refuses an undeclared field under its former name too', async () => {
    expect([...STRICT_INPUT_TOOLS]).toEqual(['amalit_update_nodes', 'amalit_ask_question']);
    const got = await withClient((c) => answer(c, 'hadron_update_nodes', { nodes: [`hrn:node:${memory.urn}:a`], tags: ['x'], dry_run: true, reason: 'r' }));
    expect(got.isError).toBe(true);
    expect(got.text).toMatch(/dry_run/);
  });

  it('access gate: a node the caller may not read is refused alike', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'O', urn: `o4534-${generateId().slice(-8)}.com` } });
    const hidden = await db.memory.create({ data: { id: generateId(), name: 'h', urn: `${other.urn}:h`, class: 'knowledge', organizationId: other.id } as never });
    await db.node.create({ data: { id: generateId(), memoryId: hidden.id, loc: 'x', name: 'secret-4534' } });
    await withClient(async (c) => {
      const args = { urn: `hrn:node:${hidden.urn}:x` };
      const [a, b] = [await answer(c, 'amalit_get_node', args), await answer(c, 'hadron_get_node', args)];
      expect(b).toEqual(a);
      expect(b.text).not.toContain('secret-4534');
    });
  });
});

describe('end_session, whose session argument is `id` (#4534)', () => {
  const call = (name: string, args: Record<string, unknown>) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } });
  const post = async (body: unknown, headers: Record<string, string>) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  it('the request body reader takes the target of either name', () => {
    for (const name of ['amalit_end_session', 'hadron_end_session']) {
      expect(sessionNamesOfRequest(undefined, call(name, { id: 's1' })).endIds, name).toEqual(['s1']);
    }
  });

  it('sessionless: a target that is not the session the request names conflicts under the former name; the right one ends', async () => {
    process.env.MCP_SERVING_MODE = 'sessionless';
    const authorization = `Bearer ${(await mintUserApiKey(db, { userId: user.id, label: 't', createdBy: user.id, issuedVia: 'test' })).rawKey}`;
    const mk = () => db.session.create({ data: { id: generateId(), userId: user.id, type: 'DEVELOPER' } as never });
    const [s1, s2] = [await mk(), await mk()];
    const refused = await post(call('hadron_end_session', { id: s2.id }), { authorization, 'x-amalit-session': s1.id });
    expect(refused.status, refused.text).toBe(400);
    expect(await db.session.count({ where: { userId: user.id, endedAt: null } })).toBe(2);
    const ended = await post(call('hadron_end_session', { id: s1.id }), { authorization, 'x-amalit-session': s1.id });
    expect(ended.status, ended.text).toBe(200);
    expect((await db.session.findUniqueOrThrow({ where: { id: s1.id } })).endedAt).not.toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: s2.id } })).endedAt).toBeNull();
  });

  it('the sessionless exemptions are listed by current names, which is what the gate sees', () => {
    expect([...SESSIONLESS_NO_SESSION_ARGUMENT_TOOLS].filter((n) => !n.startsWith('amalit_'))).toEqual([]);
  });
});
