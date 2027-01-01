/**
 * #6233 — `amalit_unlock_memory` / `amalit_lock_memory` on sessionless `/mcp`, the key held under the NAMED session's
 * record (cor:sec:040:04, cor:acl:020:01), before T7 (#5472) makes sessionless the only path.
 *
 * Over the real HTTP boundary. What is pinned is only what this slice builds (the gate on #6233):
 *   - the named session's own unlock, read, lock cycle (single holder: MCP reads decrypt through the process-wide
 *     `getByMemoryId`, so a lock is observable only when no other session holds the key; owner-wide lock is #1259);
 *   - one pin per release path: lock, explicit end, superseded, reaper hard expiry, the key cache's idle TTL;
 *   - whose session: an ended or another user's session is refused and holds nothing; a pure App key and a non-owner
 *     stay refused (owner-only);
 *   - no named session: a typed refusal saying one is needed (replaces #5480 pin 4c);
 *   - control: a sessionful connection keeps the key under `mcp:<transport id>` and drops it on transport close;
 *   - holder namespace: the two holders never release each other's holding.
 * No isolation is asserted (the cache is per memory, process-wide: #1259). After a session ENDS, naming it is refused by
 * the session gate whatever the cache holds, so the release pins observe the cache (`refCount`) and a read through a
 * second open session of the owner, which decrypts with any resident key.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../test/appWithKey.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { sessionKeyCache } from '../../core/lib/sessionKeyCache.js';
import { encryptWithSecret } from '../test/encryptMemoryWithSecret.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { runSessionReaper } from '../jobs/reapSessions.js';

const PASS = 'open sesame 6233';
const M = resolvers.Mutation as any;

let server: Server;
let baseUrl: string;
const savedMode = process.env.MCP_SERVING_MODE;
const savedTtl = process.env.SESSION_KEY_CACHE_TTL_MS;

beforeAll(async () => {
  const app = await createServerOnCleanDb();
  server = createHttpServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });
afterEach(() => {
  if (savedMode === undefined) delete process.env.MCP_SERVING_MODE; else process.env.MCP_SERVING_MODE = savedMode;
  if (savedTtl === undefined) delete process.env.SESSION_KEY_CACHE_TTL_MS; else process.env.SESSION_KEY_CACHE_TTL_MS = savedTtl;
  sessionKeyCache.clear();
});

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let user: { id: string };
let other: { id: string };
let worker: { id: string };
let memoryId: string;
let memoryUrn: string;
let nodeUrn: string;

const sessionless = () => { process.env.MCP_SERVING_MODE = 'sessionless'; };
const mintKey = async (userId = user.id) =>
  (await mintUserApiKey(db, { userId, label: 'test', createdBy: userId, issuedVia: 'portal' })).rawKey;
const rpc = (method: string, params?: unknown, id = 2) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const call = (name: string, args: Record<string, unknown> = {}) => rpc('tools/call', { name, arguments: args }, 7);

async function post(body: unknown, opts: { key?: string; headers?: Record<string, string> } = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream', 'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}), ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean);
  let json: any = null;
  try { json = JSON.parse(data.length ? data[data.length - 1] : text); } catch { /* not JSON */ }
  return { status: res.status, text, json, sessionHeader: res.headers.get('mcp-session-id') };
}
const toolText = (r: { json: any }): string => r.json?.result?.content?.map((c: { text: string }) => c.text).join('\n') ?? '';
const isToolError = (r: { json: any }): boolean => r.json?.result?.isError === true;

const mkSession = (over: Record<string, unknown> = {}) =>
  db.session.create({ data: { id: generateId(), userId: user.id, appId: app.id, type: 'DEVELOPER', ...over } as never });

const unlock = (key: string, session?: string, headers?: Record<string, string>) =>
  post(call('amalit_unlock_memory', { memoryUrn, passphrase: PASS, ...(session ? { session } : {}) }), { key, headers });
const lock = (key: string, session?: string) =>
  post(call('amalit_lock_memory', { memoryUrn, ...(session ? { session } : {}) }), { key });
const read = async (key: string, session: string) =>
  toolText(await post(call('amalit_get_node', { urn: nodeUrn, contentScope: 'all', session }), { key }));

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const suffix = generateId().slice(-8);
  user = await db.user.create({ data: { id: generateId(), githubId: 62331, githubUsername: `ul-${suffix}`, roles: ['READER'] } });
  other = await db.user.create({ data: { id: generateId(), githubId: 62332, githubUsername: `ul2-${suffix}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { id: generateId(), name: 'ul-org', urn: `ul-${suffix}.com` } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: other.id, role: 'CONTRIBUTOR' } });
  // A person's own App, so a worker of it can be bound and superseded (#1617 C) by the same person.
  app = await db.app.create({ data: { id: generateId(), ownerUserId: user.id, name: 'Unlock 6233', urn: `hrn:app:test:ul-${suffix}` } });
  const agent = await db.agent.create({ data: { ownerUserId: user.id, name: 'Role', urn: `hrn:agent:test:ul-${suffix}` } });
  await serveAgentBootPrompt(db, agent.id, 'Synthetic boot prompt.');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ul', slug: 'ul', heldByUserId: user.id } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, name: 'vault', urn: `${org.urn}:vault`, class: 'private', userId: user.id },
  });
  memoryId = memory.id;
  memoryUrn = memory.urn;
  nodeUrn = `hrn:node:${org.urn}:vault:secret-note`;
  await db.node.create({
    data: { id: generateId(), memoryId, loc: 'secret-note', name: 'Secret note', content: 'the plaintext secret 6233', abstract: 'A secret summary.', tags: [] },
  });
  await encryptWithSecret({}, { memoryRef: memoryId, passphrase: PASS }, { db, roles: ['READER'], userId: user.id } as Context);
  sessionKeyCache.clear();
});

describe('#6233 the named session\'s own unlock, read, lock cycle (single holder)', () => {
  it('unlock naming a session holds the key under that session\'s record; a read naming it decrypts; lock drops it', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession({ handle: 'amber-vault-11' });
    expect(await read(key, s.id)).toContain('Locked: encrypted memory');

    const u = await unlock(key, s.id);
    expect(isToolError(u), toolText(u)).toBe(false);
    expect(toolText(u)).toContain('unlocked');
    // The holder is the Session record id itself: the id every session-end path already evicts by.
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);
    expect(sessionKeyCache.refCount(memoryId)).toBe(1);
    expect(await read(key, s.id)).toContain('the plaintext secret 6233');

    const l = await lock(key, s.id);
    expect(isToolError(l), toolText(l)).toBe(false);
    expect(toolText(l)).toContain('locked');
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    const after = await read(key, s.id);
    expect(after).toContain('Locked: encrypted memory');
    expect(after).not.toContain('the plaintext secret 6233');
  });

  it('the session can be named by handle or by the X-Hadron-Session header, and the holder is the same record', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession({ handle: 'brisk-vault-22' });
    expect(isToolError(await unlock(key, 'brisk-vault-22'))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);
    sessionKeyCache.clear();
    expect(isToolError(await unlock(key, undefined, { 'x-hadron-session': s.id }))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);
  });

  it('the key is never echoed', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    const u = await unlock(key, s.id);
    expect(u.text).not.toContain(PASS);
    expect(toolText(await lock(key, s.id))).not.toContain(PASS);
  });
});

describe('#6233 every release path leaves no key resident', () => {
  /** Unlock under `s`, and prove a second, open session of the owner reads plaintext through the resident key. */
  async function unlockedUnder(key: string, s: { id: string }) {
    const witness = await mkSession();
    expect(isToolError(await unlock(key, s.id))).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(1);
    expect(await read(key, witness.id)).toContain('the plaintext secret 6233');
    return witness;
  }
  const releasedFor = async (key: string, witness: { id: string }) => {
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    expect(sessionKeyCache.getByMemoryId(memoryId)).toBeNull();
    expect(await read(key, witness.id)).toContain('Locked: encrypted memory');
  };

  it('amalit_lock_memory', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    const witness = await unlockedUnder(key, s);
    expect(isToolError(await lock(key, s.id))).toBe(false);
    await releasedFor(key, witness);
  });

  it('an explicit end of the session (amalit_end_session)', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    const witness = await unlockedUnder(key, s);
    const end = await post(call('amalit_end_session', { id: s.id }), { key });
    expect(isToolError(end), toolText(end)).toBe(false);
    expect((await db.session.findUniqueOrThrow({ where: { id: s.id } })).endedAt).not.toBeNull();
    await releasedFor(key, witness);
  });

  it('the session superseded by a rebind of its worker', async () => {
    sessionless();
    const key = await mintKey();
    const ctx = (): Context => ({ workerCredential: null, db, userId: user.id, roles: ['READER'] });
    const bind = () => M.startSession({}, { input: { id: generateId(), workerRef: worker.id, tool: 'codex', force: true } }, ctx());
    const a = await bind();
    const witness = await unlockedUnder(key, a);
    const b = await bind();
    expect(await db.session.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ endReason: 'superseded', supersededBySessionId: b.id });
    await releasedFor(key, witness);
  });

  it('hard expiry by the session reaper', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    const witness = await unlockedUnder(key, s);
    await db.session.update({ where: { id: s.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    expect((await runSessionReaper(db)).expired).toBe(1);
    await releasedFor(key, witness);
  });

  it('the key cache\'s own idle TTL (SESSION_KEY_CACHE_TTL_MS)', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    expect(isToolError(await unlock(key, s.id))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);
    process.env.SESSION_KEY_CACHE_TTL_MS = '1';
    await new Promise((r) => setTimeout(r, 20));
    const out = await read(key, s.id);
    expect(out).toContain('Locked: encrypted memory');
    expect(out).not.toContain('the plaintext secret 6233');
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });
});

describe('#6233 whose session: the shared gate, and the owner-only rule', () => {
  it('an ended session, or another user\'s, is refused and holds no key; the caller\'s open session holds one', async () => {
    sessionless();
    const key = await mintKey();
    const ended = await mkSession({ endedAt: new Date(), endReason: 'ended' });
    const foreign = await mkSession({ userId: other.id });
    for (const named of [ended.id, foreign.id]) {
      const r = await unlock(key, named);
      expect(isToolError(r), named).toBe(true);
      expect(toolText(r)).toMatch(/^\[session_not_bound\]/);
      expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    }
    const own = await mkSession();
    expect(isToolError(await unlock(key, own.id))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, own.id)).toBe(true);
    expect(sessionKeyCache.hasForSession(memoryId, foreign.id)).toBe(false);
  });

  it('a session that ends after the request layer admitted it: the unlock is refused, never answered as held, and holds nothing', async () => {
    sessionless();
    const key = await mintKey();
    const s = await mkSession();
    // End the session at the hold's own re-read (the one findFirst asking for this session open, by id only), i.e.
    // after the request layer validated it and after the key was set: the window an end's eviction has already passed.
    const original = db.session.findFirst.bind(db.session);
    const spy = vi.spyOn(db.session, 'findFirst').mockImplementation((async (args: any) => {
      const w = args?.where;
      if (w?.id === s.id && w.endedAt === null && w.deletedAt === null && Object.keys(args?.select ?? {}).join() === 'id') {
        await db.session.update({ where: { id: s.id }, data: { endedAt: new Date(), endReason: 'ended' } });
      }
      return original(args);
    }) as never);
    try {
      const r = await unlock(key, s.id);
      expect(isToolError(r), toolText(r)).toBe(true);
      expect(toolText(r)).toMatch(/^\[session_not_bound\]/);
      expect(toolText(r)).not.toContain('unlocked');
    } finally { spy.mockRestore(); }
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('a non-owner naming their own open session is refused as not found and holds nothing', async () => {
    sessionless();
    const key = await mintKey(other.id);
    // Their own App, so the session is one of theirs the gate admits; the memory is still not theirs.
    const own = await db.app.create({ data: { id: generateId(), ownerUserId: other.id, name: 'Theirs', urn: `hrn:app:test:ul-other-${generateId().slice(-8)}` } });
    const theirs = await mkSession({ userId: other.id, appId: own.id });
    const r = await unlock(key, theirs.id);
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toContain('Memory not found.');
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('a non-owner naming their own open session cannot lock it: not found, the same as a missing memory (#6660)', async () => {
    sessionless();
    const ownerKey = await mintKey();
    const s = await mkSession();
    expect(isToolError(await unlock(ownerKey, s.id))).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(1);

    const key = await mintKey(other.id);
    const own = await db.app.create({ data: { id: generateId(), ownerUserId: other.id, name: 'Theirs', urn: `hrn:app:test:ul-other-${generateId().slice(-8)}` } });
    const theirs = await mkSession({ userId: other.id, appId: own.id });
    const refused = await lock(key, theirs.id);
    expect(isToolError(refused), toolText(refused)).toBe(true);
    expect(toolText(refused)).toContain('Memory not found.');
    // No existence oracle (cor:api:140:03): a memory that does not exist answers identically, error flag included.
    const missing = await post(call('amalit_lock_memory', { memoryUrn: `${org.urn}:no-such-vault`, session: theirs.id }), { key });
    expect(refused.json.result).toEqual(missing.json.result);
    expect(sessionKeyCache.refCount(memoryId)).toBe(1);
  });

  it('a pure App key stays refused under the owner-only rule', async () => {
    sessionless();
    const { rawKey } = await createDbAppWithKey(db, 'App key 6233', org.id);
    const r = await post(call('amalit_unlock_memory', { memoryUrn, passphrase: PASS }), { key: rawKey });
    expect(isToolError(r)).toBe(true);
    expect(toolText(r)).toContain('requires a user-authenticated MCP connection');
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });
});

describe('#6233 no named session (replaces #5480 pin 4c)', () => {
  it('lock and unlock refuse with a typed answer saying a named session is needed, and hold nothing', async () => {
    sessionless();
    const key = await mintKey();
    for (const name of ['amalit_unlock_memory', 'amalit_lock_memory']) {
      const r = await post(call(name, { memoryUrn, passphrase: PASS }), { key });
      expect(isToolError(r), name).toBe(true);
      expect(toolText(r)).toMatch(new RegExp(`^\\[session_required\\] ${name}:`));
      expect(toolText(r)).not.toContain('No active MCP session.');
    }
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('the sessionless tool list gives both tools the session argument', async () => {
    sessionless();
    const key = await mintKey();
    const tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> =
      (await post(rpc('tools/list'), { key })).json.result.tools;
    for (const name of ['amalit_unlock_memory', 'amalit_lock_memory']) {
      const t = tools.find((x) => x.name === name)!;
      expect((t.inputSchema.properties?.session as { type?: string } | undefined)?.type, name).toBe('string');
    }
  });
});

describe('#6233 control: sessionful serving keeps today\'s behaviour, in a namespace of its own', () => {
  async function connect(key: string) {
    delete process.env.MCP_SERVING_MODE;
    const init = await post({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't6233', version: '1' } },
    }, { key });
    expect(init.status).toBe(200);
    const sid = init.sessionHeader!;
    const headers = { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' };
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { key, headers });
    return { sid, headers };
  }

  it('the key is held under mcp:<transport id> and dropped when the transport closes', async () => {
    const key = await mintKey();
    const { sid, headers } = await connect(key);
    const u = await post(call('amalit_unlock_memory', { memoryUrn, passphrase: PASS }), { key, headers });
    expect(isToolError(u), toolText(u)).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, `mcp:${sid}`)).toBe(true);
    expect(sessionKeyCache.refCount(memoryId)).toBe(1);
    const closed = await fetch(`${baseUrl}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${key}`, ...headers } });
    expect(closed.status).toBeLessThan(300);
    await expect.poll(() => sessionKeyCache.refCount(memoryId)).toBe(0);
  });

  it('a sessionful lock and a named-session lock each release only their own holding', async () => {
    const key = await mintKey();
    const { sid, headers } = await connect(key);
    expect(isToolError(await post(call('amalit_unlock_memory', { memoryUrn, passphrase: PASS }), { key, headers }))).toBe(false);
    sessionless();
    const s = await mkSession();
    expect(isToolError(await unlock(key, s.id))).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(2);

    delete process.env.MCP_SERVING_MODE;
    expect(isToolError(await post(call('amalit_lock_memory', { memoryUrn }), { key, headers }))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, `mcp:${sid}`)).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(true);

    expect(isToolError(await post(call('amalit_unlock_memory', { memoryUrn, passphrase: PASS }), { key, headers }))).toBe(false);
    sessionless();
    expect(isToolError(await lock(key, s.id))).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, s.id)).toBe(false);
    expect(sessionKeyCache.hasForSession(memoryId, `mcp:${sid}`)).toBe(true);
  });
});
