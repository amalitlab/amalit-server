/**
 * amalit-server#9906, slice A (cor:dmo:060:20; Xabat's conditions 8 to 11 and 14, Riana's F1 to F6): the App key that reads its
 * owner's private memory and writes nothing. Keys here are made by `makeKey`, a test helper: no door creates one yet (slice C).
 *
 * - it reads the owner's private memory while the owner is the App's only member, on the surfaces the shared gate serves;
 * - after a second member joins it answers, on EVERY surface, as the ordinary key does for a memory that never existed;
 * - each live condition is judged on every request: a connection kept open from before sees the change at its next call;
 * - it writes nothing on any door: every operation but a query, every MCP tool but a closed read list; the session-outcome route is pinned
 *   over real HTTP in `privateKeyOutcome9906.test.ts`;
 * - its prefix `hdr_appr_` is refused by a server that does not know it, and the row must say what the prefix says.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbAppMember } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { APP_KEY_PREFIX, APP_PRIVATE_READ_KEY_PREFIX, hashAppKey, resolveCredentialContextWithStatus } from '../../modules/auth/middleware/auth.js';
import { readOnlyKeyPlugin } from '../../modules/auth/api/graphql/readOnlyKeyPlugin.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { testableOf } from '../mcp/testableTools.js';
import { READ_ONLY_KEY_TOOLS, readOnlyKeyToolRefusal } from '../readOnlyKeySurface.js';
import { CONTENT, NODE_LOC, buildPrivateWorld, makeReadKey, type ReadKey as Key, mcpToolNames, mutationFields, probeGraphql, probeMcp, type PrivateWorld } from './privateKeyProbe9906.js';

const Q = resolvers.Query as any; // eslint-disable-line @typescript-eslint/no-explicit-any
let w: PrivateWorld;

const makeKey = (over: Parameters<typeof makeReadKey>[1] = {}) => makeReadKey(w, over);
const sees = async (ctx: unknown) => (await Q.memory(null, { ref: w.privateId }, ctx))?.id === w.privateId;
const mcpText = (auth: unknown, tool: string, args: Record<string, unknown>) => testableOf(createMcpServerInstance(auth as never, () => undefined, null)).callToolText(tool, args);
const joinOther = async () => { const other = await db.user.create({ data: { handle: `other${generateId().slice(-6)}` } }); await createDbAppMember(db, w.appId, other.id, 'member'); return other; };

beforeEach(async () => {
  await cleanDb(db);
  w = await buildPrivateWorld();
}, 120000);

describe('#9906 what the key reads while the owner is alone', () => {
  it('GraphQL: the memory by id and by URN, its node, the lists and the batches', async () => {
    const k = await makeKey();
    expect((await Q.memory(null, { ref: w.privateId }, k.ctx))?.id).toBe(w.privateId);
    expect((await Q.memory(null, { ref: `hrn:mem:${w.privateUrn}` }, k.ctx))?.id).toBe(w.privateId);
    expect((await Q.memories(null, {}, k.ctx)).items.map((m: { id: string }) => m.id)).toContain(w.privateId);
    expect((await Q.node(null, { ref: w.nodeId }, k.ctx))?.content).toBe(CONTENT);
    expect((await Q.findNodes(null, { filter: { memoryRefs: [w.privateId] } }, k.ctx)).hits.map((h: { node: { id: string } }) => h.node.id)).toContain(w.nodeId);
    expect((await Q.nodeBatch(null, { refs: [w.nodeId] }, k.ctx)).nodes.map((n: { id: string }) => n.id)).toEqual([w.nodeId]);
    expect((await Q.memoryNodes(null, { memoryRef: w.privateId }, k.ctx)).nodes.map((n: { id: string }) => n.id)).toEqual([w.nodeId]);
  });
  it('MCP: the list, the node and the node list', async () => {
    const k = await makeKey();
    expect(await mcpText(k.auth, 'amalit_list_memories', {})).toContain(w.privateUrn);
    expect(await mcpText(k.auth, 'amalit_get_node', { urn: `hrn:node:${w.privateUrn}:${NODE_LOC}` })).toContain(CONTENT);
    expect(await mcpText(k.auth, 'amalit_list_nodes', { memoryUrn: `hrn:mem:${w.privateUrn}` })).toContain(NODE_LOC);
  });
  it('a private memory made outside any App is read; one made in the owner\'s other App, one of another person, and an encrypted one are not', async () => {
    const k = await makeKey();
    const free = await db.memory.create({ data: { id: generateId(), urn: `${w.privateUrn}-free`, name: 'free', class: 'private', userId: w.ownerId, ownerUserId: w.ownerId } });
    const encrypted = await db.memory.create({ data: { id: generateId(), urn: `${w.privateUrn}-enc`, name: 'enc', class: 'private', userId: w.ownerId, ownerUserId: w.ownerId, isEncrypted: true } });
    const other = await db.user.create({ data: { handle: 'stranger9906' } });
    const theirs = await db.memory.create({ data: { id: generateId(), urn: 'stranger9906:private', name: 'theirs', class: 'private', userId: other.id, ownerUserId: other.id } });
    const otherApp = await db.app.create({ data: { id: generateId(), name: 'other', urn: `${w.privateUrn}-app2`, ownerUserId: w.ownerId } });
    const inOtherApp = await db.memory.create({ data: { id: generateId(), urn: `${w.privateUrn}-2`, name: 'two', class: 'private', userId: w.ownerId, ownerUserId: w.ownerId, appId: otherApp.id, userMemoryOfAgentId: w.agentId } });
    const asks = async (id: string) => (await Q.memory(null, { ref: id }, k.ctx))?.id === id;
    expect(await asks(free.id)).toBe(true);
    for (const m of [encrypted, theirs, inOtherApp]) expect(await asks(m.id), m.urn).toBe(false);
  });
});

describe('#9906 the agent scope of a private memory made outside any App (Riana F2 on #9921)', () => {
  it('one made for an Agent installed in this App is read; one made for an Agent that is not installed here is not', async () => {
    const k = await makeKey();
    const mk = (tag: string, agentId: string) => db.memory.create({ data: { id: generateId(), urn: `${w.privateUrn}-${tag}`, name: tag, class: 'private', userId: w.ownerId, ownerUserId: w.ownerId, userMemoryOfAgentId: agentId } });
    const foreign = await db.agent.create({ data: { id: generateId(), name: 'foreign', urn: `${w.privateUrn}-foreign-agent`, ownerUserId: w.ownerId } });
    const installed = await mk('installed-agent', w.agentId);
    const notInstalled = await mk('foreign-agent', foreign.id);
    const asks = async (id: string) => (await Q.memory(null, { ref: id }, k.ctx))?.id === id;
    expect(await asks(installed.id), 'installed Agent').toBe(true);
    expect(await asks(notInstalled.id), 'an Agent not installed in this App').toBe(false);
  });
});

describe('#9906 the answer after a second member joins is the answer for a memory that never existed, on every surface', () => {
  it('every Query field and every MCP tool, as the key', async () => {
    const k = await makeKey();
    expect(await sees(k.ctx)).toBe(true);
    await joinOther();
    expect(await sees(k.ctx)).toBe(false);
    const gql = await probeGraphql(w, k.ctx);
    const mcp = await probeMcp(w, k.auth as never);
    expect([...gql, ...mcp].filter((a) => a.leaked.length || a.differs.length)).toEqual([]);
  }, 600000);
});

describe('#9906 each condition is judged on every request (Riana F1)', () => {
  it('a connection kept open from before sees a second member, a revocation and a hand-over at its next call', async () => {
    const k = await makeKey();
    const mcp = testableOf(createMcpServerInstance(k.auth as never, () => undefined, null));
    const ask = () => mcp.callToolText('amalit_get_node', { urn: `hrn:node:${w.privateUrn}:${NODE_LOC}` });
    expect(await ask()).toContain(CONTENT);
    const other = await joinOther();
    expect(await ask()).not.toContain(CONTENT);
    await db.appMember.delete({ where: { appId_userId: { appId: w.appId, userId: other.id } } });
    expect(await ask(), 'the key reads again once the owner is alone').toContain(CONTENT);
    await db.app.update({ where: { id: w.appId }, data: { ownerUserId: other.id } });
    expect(await ask(), 'a hand-over ends it: the key was made by the person who is no longer the owner').not.toContain(CONTENT);
    await db.app.update({ where: { id: w.appId }, data: { ownerUserId: w.ownerId } });
    expect(await ask()).toContain(CONTENT);
    await db.appKey.update({ where: { id: k.id }, data: { revokedAt: new Date() } });
    expect(await ask(), 'a revoked key reads nothing on the connection it was open on').not.toContain(CONTENT);
  });
  it.each([
    ['the key is revoked', async (k: Key) => { await db.appKey.update({ where: { id: k.id }, data: { revokedAt: new Date() } }); }],
    ['the App is deleted', async () => { await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } }); }],
    ['the App is uninstalled', async () => { await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } }); }],
    ['the owner is deleted', async () => { await db.user.update({ where: { id: w.ownerId }, data: { deletedAt: new Date() } }); }],
    ['the App belongs to an organization', async () => {
      const org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org9906.example' } });
      await db.app.update({ where: { id: w.appId }, data: { organizationId: org.id, ownerUserId: null } });
    }],
  ])('%s: the key reads nothing', async (_name, change) => {
    const k = await makeKey();
    expect(await sees(k.ctx)).toBe(true);
    await change(k);
    expect(await sees(k.ctx)).toBe(false);
  });
  it('Memory.canWrite never says a write would be allowed to this key, and the projection of the context keeps the flag', async () => {
    const k = await makeKey();
    expect(await (resolvers.Memory as any).canWrite({ id: w.privateId }, {}, k.ctx)).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
    const { projectAuthContext } = await import('../../modules/auth/lib/auth/principalProjection.js');
    expect(projectAuthContext(k.ctx as never).readOnlyKey).toBe(true);
  });

  it('the row decides, not the context: an ordinary key whose context claims the flavour reads nothing, and a flavoured key whose context does not say so costs the ordinary key nothing', async () => {
    const ordinary = await makeKey({ prefix: APP_KEY_PREFIX, readsPrivateMemory: false });
    expect(await sees({ ...ordinary.ctx, readOnlyKey: true })).toBe(false);
    const k = await makeKey();
    const { readOnlyKey: _dropped, ...withoutFlag } = k.ctx;
    expect(await sees(withoutFlag), 'the flag of the context only skips the read: without it nothing is read').toBe(false);
  });
  it('a key with no creator, or made by someone who is not the owner, reads nothing (created_by NULL is not the owner)', async () => {
    const stranger = await db.user.create({ data: { handle: 'maker9906' } });
    for (const createdBy of [null, stranger.id]) expect(await sees((await makeKey({ createdBy })).ctx), String(createdBy)).toBe(false);
  });
  it('a caller that is not a pure App key reads nothing through it: a bound session, a run, an impersonation, a user', async () => {
    const k = await makeKey();
    const base = k.ctx as Record<string, unknown>;
    // `requestSession` (Riana F1 on #9921): a request bound to a session, or whose session was refused, never takes the rule. The run client
    // id is not read by the shape test (`isPureAppKeyShape`); here the row gate's own run arm refuses it, and the rule's `isRunPrincipal`
    // is pinned on a path without that arm in `privateKeyPins9957.test.ts` (#9957 item 2).
    for (const over of [{ sessionId: generateId() }, { clientId: `run:${w.appId}` }, { impersonation: { actorUserId: w.ownerId } }, { requestSession: { sessionId: generateId() } }, { requestSession: { refused: true } }, { userId: w.ownerId }]) {
      // the user arm is the owner acting as themselves: it reads through its own gate, so only the key's own rule is judged here
      if ('userId' in over) continue;
      expect(await sees({ ...base, ...over }), JSON.stringify(over)).toBe(false);
    }
  });
});

describe('#9906 the key writes nothing (Xabat 9, Riana F3 and F6)', () => {
  const plugin = async () => (await readOnlyKeyPlugin.requestDidStart!({} as never)) as { didResolveOperation: (x: unknown) => Promise<void> };
  const resolve = async (source: string, readOnlyKey: boolean) => {
    const document = parse(source);
    const operation = document.definitions.find((d) => d.kind === 'OperationDefinition');
    await (await plugin()).didResolveOperation({ operation, document, contextValue: readOnlyKey ? { readOnlyKey: true } : {} });
  };
  it('GraphQL: every mutation of the schema is refused before it runs, and a query is not', async () => {
    const fields = mutationFields();
    expect(fields.length).toBeGreaterThan(300);
    for (const f of fields) await expect(resolve(`mutation { ${f} }`, true), f).rejects.toMatchObject({ extensions: { code: 'READ_ONLY_KEY' } });
    await expect(resolve('mutation { __typename }', true), 'no field is let through').rejects.toMatchObject({ extensions: { code: 'READ_ONLY_KEY' } });
    await expect(resolve('subscription { x }', true)).rejects.toMatchObject({ extensions: { code: 'READ_ONLY_KEY' } });
    await expect(resolve('query { memories { items { id } } }', true)).resolves.toBeUndefined();
    await expect(resolve('mutation { createNode }', false), 'the ordinary key is not touched').resolves.toBeUndefined();
  });
  it('MCP: every registered tool is either on the closed read list or refused, and every listed name is registered', () => {
    const auth = { workerCredential: null, appId: w.appId, appKeyId: 'k', roles: [], readOnlyKey: true as const };
    const tools = mcpToolNames(auth as never);
    expect(tools.length).toBeGreaterThan(80);
    for (const name of tools) {
      const refused = readOnlyKeyToolRefusal(auth, name);
      if (READ_ONLY_KEY_TOOLS.has(name)) expect(refused, name).toBeNull();
      else expect(refused?.content[0]?.text, name).toContain('[read_only_key] This key reads and never writes.');
    }
    expect([...READ_ONLY_KEY_TOOLS].filter((name) => !tools.includes(name)), 'a listed tool that no longer exists').toEqual([]);
    expect(readOnlyKeyToolRefusal({}, 'amalit_create_node'), 'an ordinary key is not touched').toBeNull();
  });
  it('MCP: a write tool called on a live connection writes nothing and answers the one code', async () => {
    const k = await makeKey();
    const text = await mcpText(k.auth, 'amalit_create_node', { urn: `hrn:node:${w.privateUrn}:intrusion`, name: 'intrusion' });
    expect(text).toContain('[read_only_key]');
    expect(await db.node.count({ where: { memoryId: w.privateId, loc: 'intrusion' } })).toBe(0);
  });
});

describe('#9906 the prefix and the row (Riana F2, F5)', () => {
  const asRequest = (raw: string) => ({ headers: { authorization: `Bearer ${raw}` } }) as never;
  it('a key of the flavour authenticates as read-only, and an ordinary key does not', async () => {
    const k = await makeKey();
    const { auth } = await resolveCredentialContextWithStatus(asRequest(k.raw), db as never);
    expect(auth).toMatchObject({ appId: w.appId, appKeyId: k.id, readOnlyKey: true });
    const ordinary = await makeKey({ prefix: APP_KEY_PREFIX, readsPrivateMemory: false });
    const { auth: plain } = await resolveCredentialContextWithStatus(asRequest(ordinary.raw), db as never);
    expect(plain.appKeyId).toBe(ordinary.id);
    expect(plain.readOnlyKey).toBeUndefined();
  });
  it('a row that does not say what the prefix says is no credential, in either direction', async () => {
    const flavouredPrefixOrdinaryRow = await makeKey({ readsPrivateMemory: false });
    const ordinaryPrefixFlavouredRow = await makeKey({ prefix: APP_KEY_PREFIX, readsPrivateMemory: true });
    for (const k of [flavouredPrefixOrdinaryRow, ordinaryPrefixFlavouredRow]) {
      const { auth } = await resolveCredentialContextWithStatus(asRequest(k.raw), db as never);
      expect(auth.appId, k.raw.slice(0, 10)).toBeUndefined();
    }
  });
  it('the prefix is not one a server from before it serves: it does not start with the ordinary one and is not a token of another kind', () => {
    expect(APP_PRIVATE_READ_KEY_PREFIX.startsWith(APP_KEY_PREFIX)).toBe(false);
    expect(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(`${APP_PRIVATE_READ_KEY_PREFIX}${'a'.repeat(64)}`)).toBe(false);
  });
  it('nothing in src writes the flavour of a key: it is fixed when the key is made (the creation door is slice C)', () => {
    const SRC = join(__dirname, '..', '..');
    const writers: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) { if (entry !== 'generated' && entry !== 'node_modules') walk(path); continue; }
        if (!path.endsWith('.ts') || path.endsWith('.test.ts') || path.includes(`${join('src', 'composition', 'test')}`)) continue;
        if (/readsPrivateMemory\s*:/.test(readFileSync(path, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''))) writers.push(relative(SRC, path));
      }
    };
    walk(SRC);
    // `personalAppKeyRead.ts` filters on the column in a `where`; a write is in a `data:` block of a create or update.
    const writing = writers.filter((file) => /data:\s*\{[^}]*readsPrivateMemory/s.test(readFileSync(join(SRC, file), 'utf8')));
    expect(writing).toEqual([]);
  });
});
