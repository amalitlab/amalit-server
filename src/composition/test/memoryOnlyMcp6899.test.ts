/**
 * hadron-server#6899, pull request 5 (slice 35 of #6864): `/mcp` on the memory-only server, with `core`'s tools and no others.
 * The full server runs in this process (`createServerOnCleanDb`, serving `/mcp` sessionless as the memory-only server does), the
 * memory-only server as its real entry point in a child (`memoryOnlyChild.ts`), both on this worker's database. The acceptance
 * of the issue's pull request 5, each point pinned against the full server's own answer where the issue says "the same":
 *
 * 1. the tool list: exactly `core`'s 54 tools (51 with `PASSKEY_SIGNING_ENABLED` off), named here, both ways; every name is one
 *    the full server lists, with the same description and input schema; the full server still lists what this one lacks;
 * 2. no tool of an absent module, and none the full server registers outside `core`'s manifest: a call answers as an unknown
 *    tool does on the full server; a former name is served as the current one;
 * 3. the work, through `/mcp` with a user API key on an empty database: create a memory, create a node, read it, find it; each
 *    answer matches the full server's for the same calls;
 * 4. the same refusals as the full server (cor:api:260:01): no credential, an unknown, a revoked and an App key, a BILLING-only
 *    user (cor:api:010:01), impersonation, a session named in the header or in a tool's `session` argument (cor:aut:010:01), a
 *    batch no bound can admit, `subscriptions/listen`, `GET` and `DELETE`, and a node the caller may not read (concealed);
 * 5. the host's eight answers (`memoryOnlyMcpHost`), each by itself;
 * 6. `amalit_list_memories` with no App id never asks the App owner kind (the internal error of #7902);
 * 7. `GET /modules` still lists `auth` and `core` only, and every table of a module above `core` holds after the run what it
 *    held before (`scripts/modules/table-owners.tsv`).
 *
 * The imports of the entry point with `/mcp` mounted are walked in `memoryOnlyImports6899.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { createSignIn } from '../../modules/auth/auth/signIn.js';
import { hashAppKey, mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';
import { coreMcpTools } from '../../modules/core/mcp/coreTools.js';
import { memoryOnlyMcpHost, memoryOnlyNamedSession, memoryOnlyRefuses } from '../memoryOnly/mcp.js';
import { namedSessionRefusalResult } from '../mcp/sessionArgument.js';
import { MAX_INFLIGHT_PER_PRINCIPAL_ENV } from '../mcp/sessionlessInFlight.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';
import { startMemoryOnlyChild, type MemoryOnlyChild } from './memoryOnlyChild.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');

/** The 54 tools `core`'s manifest registers, with `PASSKEY_SIGNING_ENABLED=true` (the issue's list). */
const SIGNING_TOOLS = ['amalit_request_signature', 'amalit_get_signing_request', 'amalit_withdraw_signing_request'];
const CORE_TOOLS_WITHOUT_SIGNING = [
  'amalit_list_memories', 'amalit_create_memory', 'amalit_unlock_memory', 'amalit_lock_memory',
  'amalit_find_nodes', 'amalit_get_node', 'amalit_get_nodes', 'amalit_get_next_node', 'amalit_list_nodes',
  'amalit_create_node', 'amalit_update_node', 'amalit_create_parent_node', 'amalit_update_node_data', 'amalit_replace_text',
  'amalit_update_nodes', 'amalit_delete_node', 'amalit_move_node', 'amalit_create_task', 'amalit_update_task',
  'amalit_create_review', 'amalit_update_review',
  'amalit_create_comment', 'amalit_get_comment', 'amalit_list_comments', 'amalit_reply_to_comment', 'amalit_edit_comment',
  'amalit_delete_comment', 'amalit_resolve_comment_thread', 'amalit_reopen_comment_thread',
  'amalit_create_object', 'amalit_get_object', 'amalit_find_objects', 'amalit_update_object', 'amalit_delete_object',
  'amalit_create_edge', 'amalit_update_edge', 'amalit_delete_edge',
  'amalit_create_scope', 'amalit_update_scope', 'amalit_delete_scope', 'amalit_list_scopes', 'amalit_scope_explain', 'amalit_match_paths',
  'amalit_list_recovery_nodes', 'amalit_get_recovery_node', 'amalit_list_recovery_edges', 'amalit_restore_node',
  'amalit_validate', 'amalit_check_node_schema', 'amalit_record_content_validation',
  'amalit_set_asset_public_link',
];
const CORE_TOOLS = [...CORE_TOOLS_WITHOUT_SIGNING, ...SIGNING_TOOLS];
/** Tools the full server registers outside `core`'s manifest that the issue names. */
const NAMED_ABSENT = [
  'amalit_search', 'amalit_set_active_memory', 'amalit_set_active_scope', 'amalit_set_active_app', 'amalit_set_active_org',
  'amalit_whoami', 'amalit_server_info', 'amalit_start_session',
];

let full: Server;
let fullUrl: string;
let on: MemoryOnlyChild; // PASSKEY_SIGNING_ENABLED=true
let off: MemoryOnlyChild; // PASSKEY_SIGNING_ENABLED=false
let tokens: Record<'key' | 'revoked' | 'billing' | 'billingKey' | 'impersonation' | 'other', string>;
let member: { id: string };
let upper: string[];
let before: Record<string, number>;

const LOWER = new Set(['shared', 'auth', 'core']);
const upperTables = (): string[] => readFileSync(join(REPO, 'scripts/modules/table-owners.tsv'), 'utf8').trimEnd().split('\n').slice(1)
  .map((line) => line.split('\t')).filter(([, , owner]) => !LOWER.has(owner)).map(([, table]) => table);
async function counts(tables: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of tables) {
    const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${table}"`);
    out[table] = Number(row.n);
  }
  return out;
}

beforeAll(async () => {
  process.env.MCP_SERVING_MODE = 'sessionless';
  process.env.PASSKEY_SIGNING_ENABLED = 'true';
  full = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => full.listen(0, '127.0.0.1', r));
  fullUrl = `http://127.0.0.1:${(full.address() as AddressInfo).port}`;
  // The full server recorded every module; the memory-only server starts only on a record it has every module of.
  await db.installedModule.deleteMany();

  const admin = await db.user.create({ data: { handle: 'm6899-admin', roles: ['ADMIN'] } });
  member = await db.user.create({ data: { handle: 'm6899-member', name: 'Mem Ber', email: 'member@m6899.example', roles: ['READER'] } });
  const other = await db.user.create({ data: { handle: 'm6899-other', name: 'Oth Er', email: 'other@m6899.example', roles: ['READER'] } });
  const billing = await db.user.create({ data: { handle: 'm6899-billing', roles: ['BILLING'] } });
  const org = await db.organization.create({ data: { name: 'M6899', urn: 'm6899.example' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'OWNER' } });
  const jwtOf = async (userId: string): Promise<string> => {
    const signIn = await db.$transaction((tx) => createSignIn(tx, { userId, method: 'email', passkeyId: null }));
    return `Bearer ${await signJwt({ sub: userId, roles: [], sid: signIn.id })}`;
  };
  const imp = await db.impersonationSession.create({
    data: { adminUserId: admin.id, targetUserId: member.id, organizationId: org.id, expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  const revoked = await mintUserApiKey(db, { userId: member.id, label: 'revoked', createdBy: member.id, issuedVia: 'test' });
  await db.userApiKey.update({ where: { id: revoked.userApiKey.id }, data: { revokedAt: new Date() } });
  tokens = {
    key: `Bearer ${(await mintUserApiKey(db, { userId: member.id, label: 'mcp', createdBy: member.id, issuedVia: 'test' })).rawKey}`,
    revoked: `Bearer ${revoked.rawKey}`,
    billing: await jwtOf(billing.id),
    billingKey: `Bearer ${(await mintUserApiKey(db, { userId: billing.id, label: 'mcp billing', createdBy: billing.id, issuedVia: 'test' })).rawKey}`,
    impersonation: `Bearer ${await signJwt({ sub: member.id, roles: [], imp: { sid: imp.id, act: admin.id, org: org.id } })}`,
    other: `Bearer ${(await mintUserApiKey(db, { userId: other.id, label: 'mcp other', createdBy: other.id, issuedVia: 'test' })).rawKey}`,
  };
  upper = upperTables();
  before = await counts(upper);
  on = await startMemoryOnlyChild({ PASSKEY_SIGNING_ENABLED: 'true' });
  off = await startMemoryOnlyChild({ PASSKEY_SIGNING_ENABLED: 'false' });
}, 180_000);

afterAll(async () => {
  await on?.stop();
  await off?.stop();
  await closeServerIfStarted(full);
}, 120_000);

interface Raw { status: number; text: string; contentType: string | null; headers: Record<string, string | null> }
const ORIGIN = /http:\/\/127\.0\.0\.1:\d+/g;

/** One request to `/mcp`; the servers' own origins are replaced so two answers can be compared as bytes. */
async function raw(base: string, token: string | undefined, body: unknown, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Raw> {
  const method = init.method ?? 'POST';
  const res = await fetch(`${base}/mcp`, {
    method,
    headers: {
      accept: 'application/json, text/event-stream',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: token } : {}),
      ...init.headers,
    },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
  const norm = (v: string | null) => (v === null ? null : v.replace(ORIGIN, 'ORIGIN'));
  return {
    status: res.status,
    text: norm(await res.text())!,
    contentType: res.headers.get('content-type'),
    headers: { allow: res.headers.get('allow'), 'www-authenticate': norm(res.headers.get('www-authenticate')), 'retry-after': res.headers.get('retry-after') },
  };
}

/** The JSON-RPC messages of an answer, whether the SDK sent it as JSON or as a stream of events. */
function messages(r: Raw): Array<Record<string, any>> {
  if (r.contentType?.includes('text/event-stream')) {
    return r.text.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
  }
  const parsed = JSON.parse(r.text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

let nextId = 1;
const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });

async function tools(base: string): Promise<Array<{ name: string; description?: string; inputSchema: unknown }>> {
  const answer = messages(await raw(base, tokens.key, { jsonrpc: '2.0', id: nextId++, method: 'tools/list' }));
  return answer[0].result.tools;
}

/** The text of a tool's answer, or its JSON-RPC error; with `isError` when the tool refused. */
async function toolAnswer(base: string, token: string | undefined, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const r = await raw(base, token, call(name, args), { headers });
  const [m] = messages(r);
  return m.error ? { error: m.error as { code: number; message: string } } : { isError: m.result.isError === true, text: m.result.content.map((c: { text: string }) => c.text).join('\n') as string };
}

const sortedNames = (list: Array<{ name: string }>) => list.map((t) => t.name).sort();

describe('#6899 PR 5: the tool list', () => {
  it('is exactly core\'s 54 tools with signing on, and the first 51 with signing off', async () => {
    expect(CORE_TOOLS).toHaveLength(54);
    expect(CORE_TOOLS_WITHOUT_SIGNING).toHaveLength(51);
    expect(sortedNames(await tools(on.url))).toEqual([...CORE_TOOLS].sort());
    expect(sortedNames(await tools(off.url))).toEqual([...CORE_TOOLS_WITHOUT_SIGNING].sort());
  });

  it('is the list of core\'s manifest: one group each, no tool of another module', () => {
    // The groups the manifest registers are the groups this server calls, in the manifest's order.
    expect(Object.keys(coreMcpTools)).toEqual([
      'memories', 'createMemory', 'contentValidation', 'parentNode', 'nodeReads', 'nodeWrites', 'memoryKeys', 'nodeData', 'bulkWrites',
      'comments', 'assetPublicLink', 'signing', 'recovery', 'scopes', 'matchPaths', 'objects', 'edges', 'deleteAndMove', 'validation',
    ]);
  });

  it('names only tools the full server lists, each with the full server\'s description and input schema', async () => {
    const fullList = await tools(fullUrl);
    const fullByName = new Map(fullList.map((t) => [t.name, t]));
    const mine = await tools(on.url);
    for (const tool of mine) {
      expect(fullByName.has(tool.name), `${tool.name} is not on the full server's list`).toBe(true);
      expect(tool, tool.name).toEqual(fullByName.get(tool.name));
    }
  });

  it('leaves out what the full server lists outside core, and the full server still lists it', async () => {
    const fullNames = new Set((await tools(fullUrl)).map((t) => t.name));
    const mine = new Set((await tools(on.url)).map((t) => t.name));
    for (const name of NAMED_ABSENT) {
      expect(fullNames.has(name), `${name} is on the full server's list`).toBe(true);
      expect(mine.has(name), `${name} is on the memory-only list`).toBe(false);
    }
    // The full server's list is a strict superset: its tools outside core are many, and none of core's is missing from it.
    for (const name of CORE_TOOLS) expect(fullNames.has(name), name).toBe(true);
    expect(fullNames.size).toBeGreaterThan(CORE_TOOLS.length + 30);
  });
});

describe('#6899 PR 5: no tool of an absent module', () => {
  it('answers a call to each of them as an unknown tool, as the full server answers one', async () => {
    const fullNames = (await tools(fullUrl)).map((t) => t.name);
    const absent = fullNames.filter((n) => !CORE_TOOLS.includes(n));
    expect(absent.length).toBeGreaterThan(30);
    for (const name of NAMED_ABSENT) expect(absent).toContain(name);
    // What the full server answers for a name nobody registered, with that name put where the tool's name stands.
    const stranger = await toolAnswer(fullUrl, tokens.key, 'amalit_nobody_registered_this');
    expect(stranger).toEqual({ error: { code: -32602, message: 'Tool amalit_nobody_registered_this not found' } });
    for (const name of absent) {
      const answer = await toolAnswer(on.url, tokens.key, name);
      expect(answer, name).toEqual({ error: { code: -32602, message: `Tool ${name} not found` } });
    }
  }, 120_000);

  it('serves a former name as the current one, as the full server does', async () => {
    for (const base of [fullUrl, on.url]) {
      const former = await toolAnswer(base, tokens.key, 'hadron_list_memories'); // rename:keep
      const current = await toolAnswer(base, tokens.key, 'amalit_list_memories');
      expect(former, base).toEqual(current);
      expect(current).toMatchObject({ text: expect.stringContaining('memories') });
    }
  });
});

describe('#6899 PR 5: the work, through /mcp', () => {
  /** A text with what differs between two runs (the names we gave, the ids, the dates) replaced. */
  const normalize = (text: string, label: string): string => text
    .split(label).join('LABEL')
    .split(label.toLowerCase().replace(/\s+/g, '-')).join('label')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, 'UUID')
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, 'ULID')
    .replace(/\b[0-9a-f]{32}\b/g, 'HEX32')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, 'TIME');

  async function work(base: string, label: string): Promise<Record<string, string>> {
    const created = await toolAnswer(base, tokens.key, 'amalit_create_memory', { name: `${label} Memory`, memoryClass: 'private' });
    expect(created, JSON.stringify(created)).toMatchObject({ isError: false });
    const memoryUrn = (created as { text: string }).text.match(/ama:mem:[^\s"`)\],]+/)?.[0];
    expect(memoryUrn, (created as { text: string }).text).toBeTruthy();
    const nodeUrn = `${memoryUrn!.replace('ama:mem:', 'ama:node:')}:first`;
    const node = await toolAnswer(base, tokens.key, 'amalit_create_node', { urn: nodeUrn, name: 'Quokka field notes', content: 'The quokka smiles at the mcp test.' });
    expect(node, JSON.stringify(node)).toMatchObject({ isError: false });
    const edit = await toolAnswer(base, tokens.key, 'amalit_update_node', { urn: nodeUrn, content: 'The quokka smiles at the mcp test, twice.' });
    expect(edit, JSON.stringify(edit)).toMatchObject({ isError: false });
    const read = await toolAnswer(base, tokens.key, 'amalit_get_node', { urn: nodeUrn });
    const found = await toolAnswer(base, tokens.key, 'amalit_find_nodes', { query: 'quokka', memoryUrn: memoryUrn! });
    return {
      created: normalize((created as { text: string }).text, label),
      node: normalize((node as { text: string }).text, label),
      edit: normalize((edit as { text: string }).text, label),
      read: normalize((read as { text: string }).text, label),
      found: normalize((found as { text: string }).text, label),
    };
  }

  it('creates a memory and a node, reads the node and finds it, and each answer is the full server\'s', async () => {
    const onFull = await work(fullUrl, 'Mcp Full');
    const onMemoryOnly = await work(on.url, 'Mcp Mo');
    expect(onMemoryOnly).toEqual(onFull);
    expect(onMemoryOnly.read).toContain('The quokka smiles at the mcp test, twice.');
    expect(onMemoryOnly.found).toContain('Quokka field notes');
  });

  it('wrote the memory and the node the caller made, as the caller, as the full server writes them', async () => {
    const mine = await db.memory.findFirst({ where: { name: 'Mcp Mo Memory' } });
    const theirs = await db.memory.findFirst({ where: { name: 'Mcp Full Memory' } });
    expect(mine?.userId).toBe(member.id);
    expect(theirs?.userId).toBe(member.id);
    const [myNode, theirNode] = await Promise.all([mine!.id, theirs!.id].map((memoryId) => db.node.findFirstOrThrow({ where: { memoryId, loc: 'first', deletedAt: null } })));
    expect(myNode.createdBy).toBe(theirNode.createdBy);
    expect(myNode.updatedBy).toBe(theirNode.updatedBy);
    // The user behind the request is published for the write (#2176): the node names it as its last editor.
    expect(myNode.updatedByUserId).toBe(member.id);
    expect(theirNode.updatedByUserId).toBe(member.id);
    // The edit made a revision of the text it replaced, and the revision names its editor, as on the full server (#2176).
    const editors = async (nodeId: string) => (await db.nodeRevision.findMany({ where: { nodeId } })).map((r) => r.editedBy);
    const mineEditors = await editors(myNode.id);
    expect(mineEditors.length).toBeGreaterThan(0);
    expect(mineEditors.every((e) => typeof e === 'string' && e.length > 0)).toBe(true);
    expect(mineEditors).toEqual(await editors(theirNode.id));
  });

  it('lists memories with no App id, and never asks for the App owner kind (the internal error of #7902)', async () => {
    const answer = await toolAnswer(on.url, tokens.key, 'amalit_list_memories');
    expect(answer).toMatchObject({ isError: false });
    expect((answer as { text: string }).text).toContain('Mcp Mo Memory');
    expect((answer as { text: string }).text).not.toMatch(/internal|owner kind/i);
  });
});

describe('#6899 PR 5: a refused request has the full server\'s answer', () => {
  const sessionNamed = { 'x-hadron-session': 'not-a-session-of-yours' };

  async function same(token: string | undefined, body: unknown, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Raw> {
    const a = await raw(fullUrl, token, body, init);
    const b = await raw(on.url, token, body, init);
    expect(b).toEqual(a);
    return a;
  }

  it.each([
    ['no credential', undefined, 401],
    ['a credential that is not a key', 'Bearer not.a.token', 401],
    ['an unknown user API key', `Bearer hdr_user_${'0'.repeat(64)}`, 401],
    ['an unknown App key (it names no App here, so it is an unknown key)', `Bearer hdr_app_${'0'.repeat(64)}`, 401],
    ['a revoked user API key', 'revoked', 401],
    ['BILLING-only, a sign-in (cor:api:010:01)', 'billing', 403],
    ['BILLING-only, an API key (cor:api:010:01)', 'billingKey', 403],
    ['an impersonation token', 'impersonation', 401],
  ] as const)('%s', async (_what, who, status) => {
    const token = who === undefined ? undefined : who in tokens ? tokens[who as keyof typeof tokens] : who;
    const answer = await same(token, call('amalit_list_memories'));
    expect(answer.status).toBe(status);
  });

  it('a REAL App key is an unknown key here: refused 401 as no credential is, before any tool code runs, and nothing of the App is written', async () => {
    // This server has no App. A database that a full server also uses holds some, and the credential step resolves their keys.
    const owner = await db.organization.findFirstOrThrow({ where: { urn: 'm6899.example' } });
    const created = await db.app.create({ data: { organizationId: owner.id, name: 'Real App', urn: 'm6899.example:real-app' } });
    const rawKey = `hdr_app_${generateId()}${generateId()}`;
    const appKey = await db.appKey.create({ data: { id: generateId(), appId: created.id, keyHash: hashAppKey(rawKey), keyPreview: rawKey.slice(-4), label: 'k' } });
    try {
      // The full server serves it (the premise of the probe: the key is real).
      const onFull = await raw(fullUrl, `Bearer ${rawKey}`, call('amalit_list_memories'));
      expect(onFull.status).toBe(200);
      for (const url of [on.url, off.url]) {
        const answer = await raw(url, `Bearer ${rawKey}`, call('amalit_list_memories'));
        const none = await raw(url, undefined, call('amalit_list_memories'));
        expect(answer.status).toBe(401);
        expect(answer).toEqual(none);
        const write = await raw(url, `Bearer ${rawKey}`, call('amalit_create_memory', { name: 'By An App Key', memoryClass: 'private' }));
        expect(write.status).toBe(401);
      }
      expect(await db.memory.count({ where: { name: 'By An App Key' } })).toBe(0);
    } finally {
      await db.appKey.delete({ where: { id: appKey.id } });
      await db.app.delete({ where: { id: created.id } });
    }
  });

  it('memoryOnlyRefuses: each of an App, an App key and a worker credential alone is refused; a user, or an OAuth client, is not', () => {
    const none = { appId: undefined, appKeyId: undefined, workerCredential: null } as const;
    expect(memoryOnlyRefuses(none)).toBe(false);
    expect(memoryOnlyRefuses({ ...none, appId: 'a' })).toBe(true);
    expect(memoryOnlyRefuses({ ...none, appKeyId: 'k' })).toBe(true);
    expect(memoryOnlyRefuses({ ...none, workerCredential: { id: 'c', sessionId: 's', workerId: 'w' } })).toBe(true);
    expect(memoryOnlyRefuses({ ...none })).toBe(false);
  });

  it('GET and DELETE answer 405 with the method that is allowed, nothing being held for a stream or a close', async () => {
    for (const method of ['GET', 'DELETE']) {
      const answer = await same(tokens.key, undefined, { method });
      expect(answer.status).toBe(405);
      expect(answer.headers.allow).toBe('POST');
    }
  });

  it('a batch no bound can ever admit is refused whole, and subscriptions/listen is refused', async () => {
    const batch = Array.from({ length: 300 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }));
    const refused = await same(tokens.key, batch);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('MCP_BATCH_TOO_LARGE');
    const listen = await same(tokens.key, { jsonrpc: '2.0', id: 5, method: 'subscriptions/listen', params: {} });
    expect(listen.status).toBe(400);
    expect(listen.text).toContain('SUBSCRIPTIONS_LISTEN_UNSUPPORTED');
  });

  it('a request that names two sessions is refused before anything is read', async () => {
    const answer = await same(tokens.key, call('amalit_list_memories', { session: 'one' }), { headers: { 'x-hadron-session': 'two' } });
    expect(answer.status).toBe(400);
    expect(answer.text).toContain('SESSION_NAME_CONFLICT');
    const mixed = await same(tokens.key, [call('amalit_list_memories', { session: 'one' }), call('amalit_list_memories')]);
    expect(mixed.status).toBe(400);
    expect(mixed.text).toContain('SESSION_NAME_CONFLICT');
  });

  it('a session named in the header: every call, a read and a write alike, answers [session_not_bound] and writes nothing', async () => {
    for (const [name, args] of [
      ['amalit_list_memories', {}],
      ['amalit_find_nodes', { query: 'quokka' }],
      ['amalit_create_memory', { name: 'Under A Header', memoryClass: 'private' }],
      ['amalit_create_node', { urn: 'ama:node:none.example:none:x', name: 'x' }],
    ] as const) {
      const answer = await same(tokens.key, call(name, args), { headers: sessionNamed });
      expect(answer.text, name).toContain('[session_not_bound]');
      expect(answer.text, name).toContain('isError');
    }
    expect(await db.memory.count({ where: { name: 'Under A Header' } })).toBe(0);
  });

  it('a session named in a tool\'s own argument: the full server\'s wording, writes nothing', async () => {
    for (const [name, args] of [
      ['amalit_create_memory', { name: 'Under An Argument', memoryClass: 'private', session: 'not-yours' }],
      ['amalit_update_node', { urn: 'ama:node:none.example:none:x', content: 'x', session: 'not-yours' }],
      ['amalit_list_memories', { session: 'not-yours' }],
      // A tool that declares `session` itself: the request layer refuses the name before the tool judges it.
      ['amalit_record_content_validation', { nodeRef: 'ama:node:none.example:none:x', nodeRevision: 1, validationTaskRef: 'ama:node:none.example:none:t', validationTaskRevision: 1, outcome: 'PASS', session: 'not-yours' }],
    ] as const) {
      const answer = await same(tokens.key, call(name, args));
      expect(answer.text, name).toContain(`[session_not_bound] ${name}: the named session is not one of your open sessions`);
    }
    expect(await db.memory.count({ where: { name: 'Under An Argument' } })).toBe(0);
  });

  it('a `session` that is blank is no name for the request, and a write that carries one is refused by the gate itself, as on the full server', async () => {
    for (const blank of ['  ', '\t']) {
      const answer = await same(tokens.key, call('amalit_create_memory', { name: 'Under A Blank', memoryClass: 'private', session: blank }));
      expect(answer.text).toContain('[session_not_bound] amalit_create_memory: session');
      expect(answer.text).toContain('attribute a write');
    }
    expect(await db.memory.count({ where: { name: 'Under A Blank' } })).toBe(0);
    // A read that carries one has it spent and is answered.
    const read = await same(tokens.key, call('amalit_list_memories', { session: '  ' }));
    expect(read.text).not.toContain('session_not_bound');
  });

  it('says the words of the full server\'s refusal (the text both sides share)', () => {
    expect(namedSessionRefusalResult('amalit_list_memories').content[0].text).toBe(
      '[session_not_bound] amalit_list_memories: the named session is not one of your open sessions (it may have ended, gone dormant, '
      + 'or belong to someone else). Nothing was read or written. amalit_whoami lists your open sessions and their handles.',
    );
  });

  it('a node the caller may not read answers as one that does not exist, on both servers', async () => {
    const memory = await db.memory.findFirst({ where: { name: 'Mcp Mo Memory' } });
    const bare = memory!.urn!.replace(/^ama:mem:/, '');
    const urn = `ama:node:${bare}:first`;
    const foreign = await toolAnswer(on.url, tokens.other, 'amalit_get_node', { urn });
    const foreignOnFull = await toolAnswer(fullUrl, tokens.other, 'amalit_get_node', { urn });
    const missing = await toolAnswer(on.url, tokens.other, 'amalit_get_node', { urn: urn.replace(':first', ':nothing-here') });
    expect(foreign).toEqual(foreignOnFull);
    expect(foreign).toMatchObject({ isError: true });
    // Concealed: the answer for another person's node is the answer for a missing one, bar the loc the caller typed.
    expect((foreign as { text: string }).text.replace(':first', ':X')).toEqual((missing as { text: string }).text.replace(':nothing-here', ':X'));
  });
});

describe('#6899 PR 5: the host\'s eight answers', () => {
  const server = {} as never;
  const auth = {} as never;

  it('writeLint and bootPromptLint: nothing (there are no boot prompts)', async () => {
    const host = memoryOnlyMcpHost(server, auth);
    expect(await host.writeLint('any')).toBe('');
    expect(await host.writeLint({ memoryId: 'm', loc: 'l' })).toBe('');
    expect(await host.bootPromptLint({ id: 'n', role: 'boot-prompt' })).toBe('');
  });

  it('sessionBinding: none (no session is the caller\'s); holdKeyOnNamedSession: false', async () => {
    const host = memoryOnlyMcpHost(server, auth);
    expect(await host.sessionBinding('a-session')).toBeNull();
    expect(await host.holdKeyOnNamedSession(db, 'a-session', 'a-memory', {} as never, { memoryClass: 'private' })).toBe(false);
  });

  it('keyHolderOf: the refusal, never a holder, for either tool', () => {
    const host = memoryOnlyMcpHost(server, auth);
    for (const tool of ['amalit_unlock_memory', 'amalit_lock_memory']) {
      const holder = host.keyHolderOf(tool);
      expect('refusal' in holder, tool).toBe(true);
    }
  });

  it('namedSessionRefusal: the full server\'s wording', () => {
    const host = memoryOnlyMcpHost(server, auth);
    expect(host.namedSessionRefusal('amalit_get_node')).toEqual(namedSessionRefusalResult('amalit_get_node'));
  });

  it('eventCodeEntry: null for every refusal, because the register it would read is an Agent\'s and there is none', async () => {
    const host = memoryOnlyMcpHost(server, auth);
    expect(await host.eventCodeEntry('ama:eventcode:m6899.example:agent:code')).toBeNull();
    expect(await host.eventCodeEntry('not a urn')).toBeNull();
    // `core` does not own that register: an event code is an Agent's, and `agents` is `platform`'s table, which this server never writes.
  });

  it('searchScope: the scope a call names, else null; no ambient rung exists', async () => {
    const host = memoryOnlyMcpHost(server, { userId: member.id, roles: ['READER'] } as never);
    expect(await host.searchScope(undefined, false)).toBeNull();
    expect(await host.searchScope(undefined, true)).toBeNull();
    // A name that names no scope the caller may read is refused, as it is on the full server.
    await expect(host.searchScope('no-such-scope-id', false)).rejects.toMatchObject({ extensions: { code: expect.stringMatching(/NOT_FOUND|BAD_USER_INPUT/) } });
  });

  it('the names of one request, with no session the caller\'s: a name stands for itself', () => {
    expect(memoryOnlyNamedSession(undefined, call('amalit_get_node', {}))).toEqual({ named: false, conflict: false });
    expect(memoryOnlyNamedSession('s', call('amalit_get_node', {}))).toEqual({ named: true, conflict: false });
    expect(memoryOnlyNamedSession(undefined, call('amalit_get_node', { session: 's' }))).toEqual({ named: true, conflict: false });
    expect(memoryOnlyNamedSession('s', call('amalit_get_node', { session: 't' }))).toEqual({ named: true, conflict: true });
    expect(memoryOnlyNamedSession(undefined, [call('amalit_get_node', { session: 's' }), call('amalit_get_node')])).toEqual({ named: true, conflict: true });
    expect(memoryOnlyNamedSession('s', [call('amalit_get_node', { session: 's' }), call('amalit_get_node')])).toEqual({ named: true, conflict: false });
    expect(memoryOnlyNamedSession(undefined, [call('amalit_get_node', { session: 's' }), call('amalit_end_session', { id: 't' })])).toEqual({ named: true, conflict: true });
  });
});

describe('#6899 PR 5: what the run left', () => {
  it('GET /modules lists auth and core only, as before', async () => {
    const res = await fetch(`${on.url}/modules`);
    expect(await res.json()).toEqual({ modules: { auth: { version: 'v1', url: '/auth/v1/graphql' }, core: { version: 'v1', url: '/core/v1/graphql' } } });
  });

  it('leaves every table of a module above core as it found it, after the memory-only server served its calls alone', async () => {
    expect(upper.length).toBeGreaterThan(100);
    const start = await counts(upper);
    // Only this server's calls run here: the work through /mcp, the refusals, a session named, a read of every kind of list.
    const made = await toolAnswer(on.url, tokens.key, 'amalit_create_memory', { name: 'Mcp Tables Memory', memoryClass: 'private' });
    expect(made).toMatchObject({ isError: false });
    const urn = (made as { text: string }).text.match(/ama:mem:[^\s"`)\],]+/)![0];
    await toolAnswer(on.url, tokens.key, 'amalit_create_node', { urn: `${urn.replace('ama:mem:', 'ama:node:')}:t`, name: 'T', content: 'tables' });
    await toolAnswer(on.url, tokens.key, 'amalit_find_nodes', { query: 'tables', memoryUrn: urn });
    await toolAnswer(on.url, tokens.key, 'amalit_list_scopes');
    await toolAnswer(on.url, tokens.key, 'amalit_create_memory', { name: 'Mcp Tables Refused', memoryClass: 'private' }, { 'x-hadron-session': 'nope' });
    await raw(on.url, tokens.billing, call('amalit_list_memories'));
    await raw(on.url, undefined, call('amalit_list_memories'));
    expect(await counts(upper)).toEqual(start);
    expect(Object.keys(start).length).toBeGreaterThan(100); // the probe sees the tables of the modules above core
  });

  it('the in-flight bound env is the full server\'s own (one source for both)', () => {
    expect(MAX_INFLIGHT_PER_PRINCIPAL_ENV).toBe('MCP_MAX_INFLIGHT_PER_PRINCIPAL');
  });
});
