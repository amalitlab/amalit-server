/**
 * #1880 (S4): what a worker session's credential reaches (QMG A), over the real HTTP server, on GraphQL and on MCP.
 * Holder Leo holds worker Ann of the Team App of organization "home". Leo also administers "away", owns a personal
 * memory in "home" and a free-standing private one, and may write in a chat of "away". The credential reaches what Leo
 * may reach in "home", plus PUBLIC knowledge to read; not Leo's personal or private memories, and not "away" — except a
 * post in another team's chat while Leo may write there (cor:agt:020:04). Leo's own token keeps all of it.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { AUTHORIZATION_DENIED_CODE } from '../../modules/auth/lib/auth/authorizationDenied.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import { filterReadableMemoryRecords, MEMORY_RECORD_GATE_SELECT, requireMemoryManageAccess } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from '../../modules/platform/lib/workerSessionCredential.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = { [SWITCH]: process.env[SWITCH], MCP_SERVING_MODE: process.env.MCP_SERVING_MODE };

type Mem = { id: string; urn: string; nodeId: string; loc: string };
let server: Server, baseUrl: string;
let holder: string, key: string, cred: string;
let home: Mem, away: Mem, personal: Mem, privateMem: Mem, publicAway: Mem, annMemory: Mem, benMemory: Mem;
let awayChat: string, strangerChat: string, awayAppId: string, awayAgentId: string;
let homeOrgId: string, teamAppId: string, teamAgentId: string, annWorkerId: string, annSessionId: string;
let s: string;

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => closeServerIfStarted(server));
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  provideAuthNeeds();
});

/** A memory with one node whose content carries a word only it has, so a search names it. */
async function memory(slug: string, data: Record<string, unknown>): Promise<Mem> {
  const urn = `r4-${s}.test:${slug}`;
  const row = await db.memory.create({ data: { id: generateId(), urn, name: slug, ...data } as never });
  const loc = `note-${slug}`;
  const node = await db.node.create({ data: { id: generateId(), memoryId: row.id, loc, name: loc, ownerRepo: 'test/repo', tags: [], content: `needle${slug}` } });
  return { id: row.id, urn, nodeId: node.id, loc };
}

/** A team App of `organizationId` with its team space and a chat in it. */
async function teamChat(organizationId: string, name: string): Promise<{ appId: string; agentId: string; channelId: string }> {
  const app = await db.app.create({ data: { organizationId, name, urn: `r4-${s}.test:${name}` } });
  const agent = await db.agent.create({ data: { organizationId, name: `${name} agent`, urn: `hrn:agent:r4-${s}:${name}`, visibility: 'ORGANIZATION' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  const space = await db.memory.create({
    data: { id: generateId(), organizationId, urn: `r4-${s}.test:${name}-shared`, name: `${name} shared`, class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  const channel = await ensureChannelWithRoot(db, { memoryId: space.id, loc: 'chats:team', name: 'team', createdBy: holder });
  return { appId: app.id, agentId: agent.id, channelId: channel.channel.id };
}

beforeEach(async () => {
  connections.clear();
  process.env[SWITCH] = 'true';
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  s = generateId().slice(-8);
  holder = (await db.user.create({ data: { handle: `leo-${s}`, roles: ['READER'] } })).id;
  const org = async (name: string, role: 'ADMIN' | null) => {
    const id = (await db.organization.create({ data: { name, urn: `${name}-${s}.test` } })).id;
    if (role) await db.orgMember.create({ data: { organizationId: id, userId: holder, role } });
    return id;
  };
  const homeOrg = await org('home', 'ADMIN');
  const awayOrg = await org('away', 'ADMIN');
  const strangerOrg = await org('stranger', null);

  homeOrgId = homeOrg;
  const appId = (await db.app.create({ data: { organizationId: homeOrg, name: 'Team', urn: `r4-${s}.test:team` } })).id;
  teamAppId = appId;
  await db.appMember.create({ data: { appId, userId: holder, role: 'owner' } });
  const agent = await db.agent.create({ data: { organizationId: homeOrg, name: 'Engineer', urn: `hrn:agent:r4-${s}:eng` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  teamAgentId = agent.id;

  home = await memory('home', { organizationId: homeOrg, class: 'knowledge', visibility: 'ORGANIZATION' });
  away = await memory('away', { organizationId: awayOrg, class: 'knowledge', visibility: 'ORGANIZATION' });
  personal = await memory('personal', { organizationId: homeOrg, class: 'personal', userId: holder });
  privateMem = await memory('private', { ownerUserId: holder, class: 'private', userId: holder });
  publicAway = await memory('public', { organizationId: awayOrg, class: 'knowledge', visibility: 'PUBLIC' });

  const awayTeam = await teamChat(awayOrg, 'awayteam');
  await db.appMember.create({ data: { appId: awayTeam.appId, userId: holder, role: 'member' } });
  awayChat = awayTeam.channelId;
  awayAppId = awayTeam.appId;
  awayAgentId = awayTeam.agentId;
  strangerChat = (await teamChat(strangerOrg, 'strangerteam')).channelId;

  key = (await mintUserApiKey(db, { userId: holder, label: 't', createdBy: holder, issuedVia: 'portal' })).rawKey;
  await recordCredentialSwitchOn(db);
  // Two workers of the App, each with its own working memory; Leo holds both.
  annMemory = await memory('ann-wm', { organizationId: homeOrg, class: 'app', appId });
  benMemory = await memory('ben-wm', { organizationId: homeOrg, class: 'app', appId });
  const worker = (name: string, memoryId: string) => db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name, slug: name.toLowerCase(), role: 'engineer', memoryId, heldByUserId: holder },
  });
  const workerId = (await worker('Ann', annMemory.id)).id;
  annWorkerId = workerId;
  await worker('Ben', benMemory.id);
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId } }, { db, userId: holder, roles: ['READER'] } as Context);
  cred = S.credential(session) as string;
  annSessionId = session.id as string;
});

const http = async (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(baseUrl + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, ...headers },
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
};
const gql = (token: string, query: string, variables: Record<string, unknown> = {}) => http('/graphql', token, { query, variables });
const codeOf = (r: { json: any }) => r.json?.errors?.[0]?.extensions?.code;

async function open(token: string): Promise<string> {
  const r = await fetch(baseUrl + '/mcp', {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
  });
  await r.text();
  expect(r.status).toBe(200);
  return r.headers.get('mcp-session-id')!;
}
// One MCP connection per token and test (a case used to open one per call, and one needed 30 s). The server answers each
// request afresh (the "moved App" case below), so reusing a connection keeps no reach.
const connections = new Map<string, Promise<string>>();
const connection = (token: string): Promise<string> => {
  let id = connections.get(token);
  if (!id) connections.set(token, (id = open(token)));
  return id;
};
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  delete process.env.MCP_SERVING_MODE;
  const r = await http('/mcp', token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } }, { 'mcp-session-id': await connection(token) });
  const result = r.json?.result;
  return { text: result?.content?.map((c: { text: string }) => c.text).join('\n') ?? JSON.stringify(r.json?.error ?? r.text), isError: result?.isError === true || !result };
}

// ── The five probes of one memory, on each surface ─────────────────────────────────────────────────────────────────
const READ = 'query($id: ID!) { node(ref: $id) { id } }';
const LIST = '{ memories(limit: 200) { items { id } } }';
const SEARCH = 'query($q: String) { findNodes(query: $q, limit: 50) { hits { node { id } } } }';
const WRITE = 'mutation($input: CreateNodeInput!) { createNode(input: $input) { id } }';

async function viaGraphql(token: string, m: Mem) {
  const read = (await gql(token, READ, { id: m.nodeId })).json?.data?.node?.id === m.nodeId;
  // The memory's record (`Query.memory`, the record gate) answers as its content does.
  const record = (await gql(token, 'query($id: ID!) { memory(ref: $id) { id } }', { id: m.id })).json?.data?.memory?.id === m.id;
  const listed = ((await gql(token, LIST)).json?.data?.memories?.items ?? []).some((x: { id: string }) => x.id === m.id);
  const found = ((await gql(token, SEARCH, { q: `needle${m.urn.split(':').pop()}` })).json?.data?.findNodes?.hits ?? [])
    .some((h: { node: { id: string } }) => h.node.id === m.nodeId);
  const w = await gql(token, WRITE, { input: { memoryRef: m.id, loc: `w-${generateId().slice(-6)}`, name: 'w' } });
  return { read: read && record, recordOnly: record && !read, listed, found, wrote: !!w.json?.data?.createNode?.id };
}

async function viaMcp(token: string, m: Mem) {
  const get = await tool(token, 'amalit_get_node', { urn: `hrn:node:${m.urn}:${m.loc}` });
  const list = await tool(token, 'amalit_list_memories', {});
  const find = await tool(token, 'amalit_find_nodes', { query: `needle${m.urn.split(':').pop()}`, allMemories: true });
  const write = await tool(token, 'amalit_create_node', { urn: `hrn:node:${m.urn}:w-${generateId().slice(-6)}`, name: 'w' });
  return { read: !get.isError && get.text.includes(m.loc), recordOnly: false, listed: list.text.includes(m.urn), found: find.text.includes(m.loc), wrote: !write.isError };
}

const ALL = { read: true, recordOnly: false, listed: true, found: true, wrote: true };
const NONE = { read: false, recordOnly: false, listed: false, found: false, wrote: false };

describe('#1880 S4: the reach of a worker session credential (QMG A)', () => {
  for (const [surface, probe] of [['GraphQL', viaGraphql], ['MCP', viaMcp]] as const) {
    describe(surface, () => {
      it("is refused its holder's personal and private memories", async () => {
        expect(await probe(cred, personal)).toEqual(NONE);
        expect(await probe(cred, privateMem)).toEqual(NONE);
      });

      it("is refused the memories of its holder's other organization", async () => {
        expect(await probe(cred, away)).toEqual(NONE);
      });

      it('is served a memory of the organization that owns its App, as its holder may reach it', async () => {
        expect(await probe(cred, home)).toEqual(ALL);
      });

      it("writes its own worker's working memory, and only reads another worker's (arm 4)", async () => {
        const own = await probe(cred, annMemory);
        const other = await probe(cred, benMemory);
        expect({ read: own.read, wrote: own.wrote }).toEqual({ read: true, wrote: true });
        expect({ read: other.read, wrote: other.wrote }).toEqual({ read: true, wrote: false });
      }, 30_000);

      it('loses through its holder\'s own gates what its holder no longer reaches (the rule only narrows)', async () => {
        // Leo leaves "home" but keeps the App, so the credential stays live (S2b, cor:agt:020:09); "home"'s memory goes.
        await db.orgMember.deleteMany({ where: { organizationId: homeOrgId, userId: holder } });
        expect((await probe(cred, home)).read).toBe(false);
      });

      it('reads, searches and lists PUBLIC knowledge, and never writes it', async () => {
        const got = await probe(cred, publicAway);
        // The rule admits PUBLIC knowledge to read, search and list; only writing is refused (listing is asserted below).
        expect({ read: got.read, found: got.found, wrote: got.wrote }).toEqual({ read: true, found: true, wrote: false });
        expect(got.listed).toBe(true);
      });
    });
  }

  it("lists none of its holder's own memories under ownedByMe", async () => {
    const owned = async (token: string) => ((await gql(token, '{ memories(filter: { ownedByMe: true }) { items { id } } }')).json?.data?.memories?.items ?? [])
      .map((m: { id: string }) => m.id);
    expect(await owned(key)).toContain(privateMem.id);
    expect(await owned(cred)).not.toContain(privateMem.id);
  });

  it("leaves its holder's own token unchanged", async () => {
    for (const probe of [viaGraphql, viaMcp]) {
      for (const m of [away, home]) expect(await probe(key, m), m.urn).toEqual(ALL);
      // A plain search does not return personal-class nodes to a person's own token either (as on main); the rest stays.
      for (const m of [personal, privateMem]) {
        const got = await probe(key, m);
        expect({ read: got.read, listed: got.listed, wrote: got.wrote }, m.urn).toEqual({ read: true, listed: true, wrote: true });
      }
      expect((await probe(key, benMemory)).wrote, 'another worker memory').toBe(true);
      expect((await probe(key, publicAway)).read).toBe(true);
    }
  }, 30_000);

  it('deletes only within its reach, on both transports', async () => {
    const alive = async (m: Mem) => (await db.node.findUniqueOrThrow({ where: { id: m.nodeId } })).deletedAt === null;
    for (const m of [away, publicAway, personal, benMemory]) {
      const g = await gql(cred, 'mutation($n: ID!) { deleteNode(nodeRef: $n) }', { n: m.nodeId });
      expect(g.json?.data?.deleteNode ?? null, `GraphQL ${m.urn}`).toBeNull();
      const t = await tool(cred, 'amalit_delete_node', { urn: `hrn:node:${m.urn}:${m.loc}` });
      expect(t.isError, `MCP ${m.urn}`).toBe(true);
      expect(await alive(m), m.urn).toBe(true);
    }
    expect((await gql(cred, 'mutation($n: ID!) { deleteNode(nodeRef: $n) }', { n: home.nodeId })).json?.data?.deleteNode).toBe(true);
    expect(await alive(home)).toBe(false);
  }, 30_000);

  it("never writes another organization's App's install memory, on either transport (Liam's probe)", async () => {
    // Leo administers "away" and is a member of its App: his own token writes the install memory's first node.
    const made = await gql(key, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { id } }',
      { i: { install: { appRef: awayAppId, agentRef: awayAgentId }, loc: 'prompts:lane', name: 'Lane', content: 'theirs' } });
    expect(made.json?.errors).toBeUndefined();
    const nodeId = made.json.data.createNode.id as string;
    const { memoryId } = await db.node.findUniqueOrThrow({ where: { id: nodeId } });
    const installUrn = (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn;
    const nodes = () => db.node.count({ where: { memoryId, deletedAt: null } });
    const before = await nodes();
    const create = 'mutation($i: CreateNodeInput!) { createNode(input: $i) { id } }';
    const refused = [
      await gql(cred, create, { i: { memoryRef: memoryId, loc: 'prompts:mine', name: 'x' } }),
      await gql(cred, 'mutation($i: UpdateNodeInput!) { updateNode(input: $i) { id } }', { i: { ref: nodeId, content: 'ours' } }),
      await gql(cred, create, { i: { install: { appRef: awayAppId, agentRef: awayAgentId }, loc: 'prompts:other', name: 'x' } }),
    ];
    for (const [i, r] of refused.entries()) expect(r.json?.data ?? null, `GraphQL write ${i}`).toBeNull();
    expect((await tool(cred, 'amalit_create_node', { urn: `hrn:node:${installUrn}:prompts:mcp`, name: 'x' })).isError).toBe(true);
    expect((await tool(cred, 'amalit_update_node', { urn: `hrn:node:${installUrn}:prompts:lane`, content: 'ours' })).isError).toBe(true);
    expect(await nodes()).toBe(before);
    expect((await db.node.findUniqueOrThrow({ where: { id: nodeId } })).content).toBe('theirs');
  }, 30_000);

  it("writes the first node of its own App's install memory, which the write creates (Bridget's N3)", async () => {
    const agentId = teamAgentId;
    expect(await db.memory.count({ where: { appId: teamAppId, isInstallMemory: true } })).toBe(0);
    const r = await gql(cred, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { id } }',
      { i: { install: { appRef: teamAppId, agentRef: agentId }, loc: 'prompts:lane', name: 'Lane', content: 'ours' } });
    expect(r.json?.errors).toBeUndefined();
    const { memoryId } = await db.node.findUniqueOrThrow({ where: { id: r.json.data.createNode.id } });
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).isInstallMemory).toBe(true);
  });

  it("manages only what it may write, and sees who may read what it may read (Bridget's D3)", async () => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: annSessionId } });
    const ctx = { db, userId: holder, roles: [], appId: teamAppId, sessionId: annSessionId, workerCredential: { id: credential.id, sessionId: annSessionId, workerId: annWorkerId } } as unknown as Context;
    const row = (m: Mem) => db.memory.findUniqueOrThrow({ where: { id: m.id } });
    // Ben's working memory: read, never written (arm 4), so a READER-level ask passes and an ADMIN-level one is refused.
    await expect(requireMemoryManageAccess(ctx, await row(benMemory), 'READER')).resolves.toBeUndefined();
    await expect(requireMemoryManageAccess(ctx, await row(benMemory), 'ADMIN')).rejects.toMatchObject({ extensions: { code: AUTHORIZATION_DENIED_CODE } });
    await expect(requireMemoryManageAccess(ctx, await row(home), 'ADMIN')).resolves.toBeUndefined();
    // Another organization's memory, at any level.
    await expect(requireMemoryManageAccess(ctx, await row(away), 'READER')).rejects.toMatchObject({ extensions: { code: AUTHORIZATION_DENIED_CODE } });
    // The holder's own ask, with no credential, passes where the credential's is refused: the refusal is the credential's.
    const own = { db, userId: holder, roles: [], appId: teamAppId } as unknown as Context;
    await expect(requireMemoryManageAccess(own, await row(benMemory), 'ADMIN')).resolves.toBeUndefined();
  });

  it("answers each MCP request afresh on one connection: a moved App's old reach is not kept (Byron's local delta P3)", async () => {
    delete process.env.MCP_SERVING_MODE;
    const sessionId = await open(cred);
    const get = async () => {
      const r = await http('/mcp', cred, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'amalit_get_node', arguments: { urn: `hrn:node:${home.urn}:${home.loc}` } } }, { 'mcp-session-id': sessionId });
      const result = r.json?.result;
      return result?.isError !== true && !!result && (result.content ?? []).some((c: { text: string }) => c.text.includes(home.loc));
    };
    expect(await get()).toBe(true);
    // The worker's App moves to "away": on the same connection, "home" is no longer its owner's.
    const awayOrgId = (await db.memory.findUniqueOrThrow({ where: { id: away.id } })).organizationId!;
    await db.app.update({ where: { id: teamAppId }, data: { organizationId: awayOrgId } });
    expect(await get()).toBe(false);
  });

  it("deletes no comment outside its reach, also in a memory it reads (Byron's local delta P3-2: deleteComment reaches the manage gate)", async () => {
    const comment = async (token: string, nodeId: string) => {
      const made = await gql(token, 'mutation($t: ID!) { createComment(targetRef: $t, body: "theirs") { id } }', { t: nodeId });
      expect(made.json?.errors).toBeUndefined();
      const id = made.json.data.createComment.id as string;
      return { id, revSeq: (await db.node.findUniqueOrThrow({ where: { id } })).revSeq };
    };
    const remove = (token: string, c: { id: string; revSeq: number }) =>
      gql(token, 'mutation($c: ID!, $e: Int!) { deleteComment(commentRef: $c, expectedRevision: $e) { id } }', { c: c.id, e: c.revSeq });
    const alive = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).deletedAt === null;
    // "away" is not even readable by the credential. "publicAway" is: read, not written, so only the manage gate's entry
    // check (the credential judged as writing) stops the delete there. Each refusal is the gate's own code (#8121): "away"
    // answers like a missing comment (the memory's existence is not disclosed), "publicAway" says it needs write access.
    // Any other error, an internal one included, would also leave the comment alive and must not pass.
    const refused: Record<string, { id: string; revSeq: number }> = {};
    for (const [m, code] of [[away, 'COMMENT_NOT_FOUND'], [publicAway, 'COMMENT_FORBIDDEN']] as const) {
      const theirs = (refused[m.urn] = await comment(key, m.nodeId));
      const r = await remove(cred, theirs);
      expect(r.json?.data ?? null, m.urn).toBeNull();
      expect(codeOf(r), m.urn).toBe(code);
      expect(await alive(theirs.id), m.urn).toBe(true);
    }
    // Controls: the very comment the credential was refused is the holder's to delete with the holder's own token, and
    // the credential deletes a comment in its own reach.
    const held = refused[publicAway.urn];
    expect((await remove(key, held)).json?.data?.deleteComment?.id).toBe(held.id);
    const mine = await comment(cred, home.nodeId);
    expect((await remove(cred, mine)).json?.data?.deleteComment?.id).toBe(mine.id);
  });

  it("narrows the batch record gate once for the list, to its reach (Bridget's blind delta P2 4)", async () => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: annSessionId } });
    const asCredential = { db, userId: holder, roles: [], appId: teamAppId, sessionId: annSessionId, workerCredential: { id: credential.id, sessionId: annSessionId, workerId: annWorkerId } } as unknown as Context;
    const rows = await db.memory.findMany({ where: { id: { in: [home.id, away.id, personal.id, privateMem.id] } }, select: MEMORY_RECORD_GATE_SELECT });
    const ids = async (ctx: Context) => (await filterReadableMemoryRecords(ctx, rows)).map((r) => r.id).sort();
    // The holder's own gates admit all four; the credential keeps "home" alone.
    expect(await ids({ db, userId: holder, roles: [] } as unknown as Context)).toEqual([home.id, away.id, personal.id, privateMem.id].sort());
    expect(await ids(asCredential)).toEqual([home.id]);
  });

  it('asks the reach rule once for a whole list of records, not once per row', async () => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: annSessionId } });
    const asCredential = { db, userId: holder, roles: [], appId: teamAppId, sessionId: annSessionId, workerCredential: { id: credential.id, sessionId: annSessionId, workerId: annWorkerId } } as unknown as Context;
    const rows = await db.memory.findMany({ where: { id: { in: [home.id, away.id, personal.id, privateMem.id] } }, select: MEMORY_RECORD_GATE_SELECT });
    const was = coreNeeds.use('memoryAccessRules');
    const rules = was();
    const asked: number[] = [];
    coreNeeds.provide('memoryAccessRules', 'platform', () => ({
      ...rules,
      sessionCredentialReach: { ...rules.sessionCredentialReach, allows: (ask) => { asked.push(ask.memoryIds.length); return rules.sessionCredentialReach.allows(ask); } },
    }));
    try {
      expect((await filterReadableMemoryRecords(asCredential, rows)).map((r) => r.id)).toEqual([home.id]);
      // One ask, naming all four rows. Judging per row would be four asks of one row each, with the same answer.
      expect(asked).toEqual([4]);
    } finally {
      coreNeeds.provide('memoryAccessRules', 'platform', was);
    }
  });

  it("takes part only in its own App's owner's Apps, whatever Apps its holder takes part in", async () => {
    const credential = await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId: annSessionId } });
    const ctx = (over: object) => ({ db, userId: holder, roles: [], ...over }) as unknown as Context;
    const asCredential = ctx({ appId: teamAppId, sessionId: annSessionId, workerCredential: { id: credential.id, sessionId: annSessionId, workerId: annWorkerId } });
    const away = await db.app.findUniqueOrThrow({ where: { id: awayAppId } });
    const own = await db.app.findUniqueOrThrow({ where: { id: teamAppId } });
    expect(await isAppParticipant(ctx({}), away)).toBe(true);
    expect(await isAppParticipant(asCredential, away)).toBe(false);
    expect(await isAppParticipant(asCredential, own)).toBe(true);
    // Over HTTP, an App-participation read of the other organization's App (its team work).
    const work = (token: string, appRef: string) => gql(token, 'query($a: ID!) { teamWorkItems(appRef: $a) { total } }', { a: appRef });
    expect((await work(key, awayAppId)).json?.errors).toBeUndefined();
    expect((await work(cred, awayAppId)).json?.data?.teamWorkItems ?? null).toBeNull();
    expect((await work(cred, teamAppId)).json?.errors).toBeUndefined();
  });

  it("posts nowhere but a team space on its holder's word alone: a chat in its holder's personal memory or another worker's is refused", async () => {
    const post = (channelRef: string) =>
      gql(cred, 'mutation($c: ID!, $s: ID) { createChannelMessage(channelRef: $c, body: "hello", sessionRef: $s) { seq } }', { c: channelRef, s: annSessionId });
    for (const host of [personal, benMemory]) {
      const chat = (await ensureChannelWithRoot(db, { memoryId: host.id, loc: 'chats:side', name: 'side', createdBy: holder })).channel.id;
      const r = await post(chat);
      expect(r.json?.data?.createChannelMessage ?? null, host.urn).toBeNull();
      expect(r.json?.errors?.[0]?.extensions?.code, host.urn).toBe(host === personal ? 'CHANNEL_NOT_FOUND' : 'FORBIDDEN');
    }
  });

  it("posts in another team's chat while its holder may write there, and is refused when not", async () => {
    const post = (channelRef: string) =>
      gql(cred, 'mutation($c: ID!, $s: ID) { createChannelMessage(channelRef: $c, body: "hello", sessionRef: $s) { seq authorWorkerId authorAppId } }', { c: channelRef, s: annSessionId });
    const allowed = await post(awayChat);
    expect(allowed.json?.errors).toBeUndefined();
    // Attributed to the worker, and marked as from another App (cor:agt:020:04).
    expect(allowed.json?.data?.createChannelMessage).toMatchObject({ authorWorkerId: annWorkerId, authorAppId: teamAppId });
    expect(allowed.json?.data?.createChannelMessage?.seq).toBeGreaterThan(0);
    const refused = await post(strangerChat);
    expect(refused.json?.data?.createChannelMessage ?? null).toBeNull();
    expect(refused.json?.errors?.[0]?.extensions?.code).toBe('CHANNEL_NOT_FOUND');
    // Reading that other organization's chat is not posting: it stays refused.
    const read = await gql(cred, 'query($c: ID!) { channelMessages(channelRef: $c) { items { seq } } }', { c: awayChat });
    expect(read.json?.data?.channelMessages ?? null).toBeNull();
  });
});

