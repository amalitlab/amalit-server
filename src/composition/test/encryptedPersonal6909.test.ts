/**
 * #6909 part 1 (cor:sec:040:02, cor:dmo:060:08; QAMG confirm, 2026-12-28): a `personal` memory may be encrypted, and no
 * share reaches an encrypted memory yet.
 *
 * - The strict owner encrypts a personal memory and reads and writes it through its key; the classes with an audience
 *   (`knowledge`, `group`, `app`, `system`) are still refused.
 * - A memory with a share (reader, writer, or ended: the owner can renew an ended one) is not encrypted, and an encrypted
 *   memory is not shared; the two checks run under the memory's row lock, so neither slips past the other, in either order.
 * - While the owner holds the key, another caller who may read the memory but holds no key is not served it: no
 *   plaintext, and the lookup does not restart the key's idle clock (the "may this caller be served" check sits where the
 *   key is used).
 *
 * Some cases build the encrypted personal memory by encrypting a `private` one and changing its class in the database, so
 * that they reach the share and serve checks on `main`, where `encryptMemory` refuses `personal`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';
import { isCiphertext } from '../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
import { makeKeyVerifier } from '../../modules/core/lib/memoryUnlock.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { emptyActor, requestActorStorage, runAsActor } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';
import { signJwt } from '../../modules/auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA_KEY = Buffer.alloc(32, 69).toString('base64');
const SENTINEL = 'sentinel 6909 plaintext';

let owner: { id: string; handle: string };
let grantee: { id: string; handle: string };
let app: { id: string };
let personal: { id: string; urn: string };
const clients: Client[] = [];

const ownerCtx = (): Context => ({ workerCredential: null, db, userId: owner.id, roles: ['READER'], signInCredential: true }) as Context;
const ownerAuth = (): AuthContext => ({ workerCredential: null, userId: owner.id, roles: ['READER'], clientId: `user:${owner.id}`, signInCredential: true });
const ownerMcp = (sessionId = 'sess-owner-6909') => createTestableMcpServer(ownerAuth(), { sessionId });
/** #6055: the owner's own App's key reads the owner's personal memories, read-only. Not the owner. */
const appMcp = () => createTestableMcpServer({ workerCredential: null, appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}` });
/** The MCP door publishes the caller per HTTP request (`bindPresentedSession`); the testable server has no HTTP layer. */
const asCaller = <T>(auth: AuthContext, fn: () => T): T => requestActorStorage.run(emptyActor(), () => { publishRequestCaller(auth); return fn(); });
const settle = <T>(p: Promise<T>) => p.then((value) => ({ value }), (error: unknown) => ({ error: error as { extensions?: { code?: string }; message?: string } }));
const memoryRow = (id: string) => db.memory.findUniqueOrThrow({ where: { id } });

async function newMemory(memoryClass: 'personal' | 'private', slug: string) {
  const row = await db.memory.create({ data: {
    id: generateId(), name: slug, urn: `${owner.handle}:${slug}`, class: memoryClass,
    userId: owner.id, ownerUserId: owner.id, vectorIndexEnabled: false,
  } });
  await db.node.create({ data: { id: generateId(), memoryId: row.id, loc: 'probe', name: 'Probe', content: SENTINEL } });
  return row;
}

/** An encrypted personal memory reached without `encryptMemory`'s class gate: encrypted as private, then reclassed. */
async function encryptedPersonal(slug: string) {
  const row = await newMemory('private', slug);
  await encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx());
  await db.memory.update({ where: { id: row.id }, data: { class: 'personal' } });
  return row;
}

async function raw(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  clients.push(c);
  return c;
}
const pidOf = async (c: Client) => Number((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
/** Wait until some other backend is blocked behind `pid`: the mutation under test has reached its row lock. */
async function waitUntilBlockedBehind(pid: number): Promise<void> {
  const until = Date.now() + 10_000;
  for (;;) {
    const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (n > 0) return;
    if (Date.now() > until) throw new Error(`nothing blocked behind pid ${pid} within 10 s`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const tag = generateId().slice(-8).toLowerCase();
  owner = await db.user.create({ data: { handle: `owner6909-${tag}`, roles: ['READER'] } });
  grantee = await db.user.create({ data: { handle: `grantee6909-${tag}`, roles: ['READER'] } });
  app = await db.app.create({ data: { id: generateId(), name: 'own app', urn: `${owner.handle}:app`, ownerUserId: owner.id } });
  personal = await newMemory('personal', 'diary');
});
afterEach(async () => {
  sessionKeyCache.clear();
  for (const c of clients.splice(0)) await c.end().catch(() => undefined);
});
afterAll(() => sessionKeyCache.clear());

describe('#6909 part 1: a personal memory may be encrypted', () => {
  it('the strict owner encrypts a personal memory, then reads and writes it through its key', async () => {
    const out = await encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx());
    expect(out.isEncrypted).toBe(true);
    expect((await memoryRow(personal.id)).class).toBe('personal');
    const atRest = await db.node.findFirstOrThrow({ where: { memoryId: personal.id, loc: 'probe' } });
    expect(isCiphertext(atRest.content)).toBe(true);

    const mcp = ownerMcp();
    const asOwner = <T>(fn: () => T) => asCaller(ownerAuth(), fn);
    expect(await asOwner(() => mcp.callToolText('amalit_unlock_memory', { memoryUrn: personal.id, dataKey: DATA_KEY }))).toContain('unlocked');
    expect(await asOwner(() => mcp.callToolText('amalit_get_node', { urn: `hrn:node:${personal.urn}:probe` }))).toContain(SENTINEL);
    const write = await asOwner(() => mcp.callTool('amalit_create_node', { urn: `hrn:node:${personal.urn}:written`, name: 'Written', content: 'owner wrote 6909' }));
    expect((write as { isError?: boolean }).isError).toBeFalsy();
    const written = await db.node.findFirstOrThrow({ where: { memoryId: personal.id, loc: 'written' } });
    expect(isCiphertext(written.content)).toBe(true);
    expect(await asOwner(() => mcp.callToolText('amalit_get_node', { urn: `hrn:node:${personal.urn}:written` }))).toContain('owner wrote 6909');
  });

  it('the owning App completes no personal encryption (its completion path stays private-only)', async () => {
    // An App-held personal memory: app_id needs user_memory_of_agent_id on a personal row, so both are set, and the
    // update must succeed for the App context below to be the owning App's.
    const agent = await db.agent.create({ data: { id: generateId(), name: 'own agent', urn: `${owner.handle}:agent6909`, ownerUserId: owner.id } });
    const appCtx = { workerCredential: null, db, appId: app.id, appKeyId: generateId(), roles: ['READER'] } as Context;
    const appHeld = async (memoryClass: 'personal' | 'private', slug: string) => {
      const row = await encryptedPersonal(slug);
      await db.memory.update({ where: { id: row.id }, data: { class: memoryClass, appId: app.id, userMemoryOfAgentId: agent.id } });
      return row;
    };
    // Control: the same App completes its `private` memory under the existing key.
    const priv = await appHeld('private', 'app-completion-private');
    await expect(encryptWithSecret({}, { memoryRef: priv.id, dataKey: DATA_KEY }, appCtx)).resolves.toMatchObject({ isEncrypted: true, class: 'private' });
    // The same call on the `personal` one is refused, and the row is left as it was.
    const row = await appHeld('personal', 'app-completion');
    const before = await memoryRow(row.id);
    await expect(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, appCtx)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await memoryRow(row.id)).toEqual(before);
  });

  it('only the owner acting as themselves encrypts a personal memory (the caller its key is served to)', async () => {
    const refused: Array<[string, Context]> = [
      ['an App key carrying the owner', { ...ownerCtx(), signInCredential: undefined, appId: app.id, appKeyId: generateId() }],
      ['a Worker session of the owner', { ...ownerCtx(), sessionId: 'sess-worker-6909-enc' }],
      ['a run principal', { ...ownerCtx(), clientId: 'run:6909' }],
      ['no recognised credential', { ...ownerCtx(), signInCredential: undefined }],
    ];
    for (const [label, ctx] of refused) {
      const row = await newMemory('personal', `enc-refused-${refused.findIndex(([l]) => l === label)}`);
      await expect(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ctx), label).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect((await memoryRow(row.id)).isEncrypted, label).toBe(false);
      expect(isCiphertext((await db.node.findFirstOrThrow({ where: { memoryId: row.id, loc: 'probe' } })).content), label).toBe(false);
    }
    await expect(encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx())).resolves.toMatchObject({ isEncrypted: true });
  });

  describe('a memory that becomes personal after the first gate (a transfer between the read and the row lock)', () => {
    /** The caller's client, which reclasses the memory just before each transaction the resolver opens takes its lock. */
    const reclassedBeforeLock = (memoryId: string, ctx: Context): Context => ({
      ...ctx,
      db: new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
          return async (...args: Parameters<typeof db.$transaction>) => {
            await db.memory.update({ where: { id: memoryId }, data: { class: 'personal' } });
            return (db.$transaction as (...a: unknown[]) => unknown)(...args);
          };
        },
      }),
    }) as Context;
    const appCarryingOwner = (): Context => ({ ...ownerCtx(), signInCredential: undefined, appId: app.id, appKeyId: generateId() }) as Context;

    it('the flip under the row lock refuses it: nothing is encrypted', async () => {
      const row = await newMemory('private', 'reclass-flip');
      await expect(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, reclassedBeforeLock(row.id, appCarryingOwner())))
        .rejects.toMatchObject({ message: expect.stringContaining('signed in as themselves'), extensions: { code: 'FORBIDDEN' } });
      const after = await memoryRow(row.id);
      expect(after.class).toBe('personal');
      expect(after.isEncrypted).toBe(false);
      expect(after.keyVerifier).toBeNull();
      expect(isCiphertext((await db.node.findFirstOrThrow({ where: { memoryId: row.id, loc: 'probe' } })).content)).toBe(false);
    });

    it('the completion pass under the row lock refuses it: a plaintext node stays as it was', async () => {
      const row = await newMemory('private', 'reclass-complete');
      await encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx());
      // A node left in plaintext, which a completion would convert.
      const left = await db.node.create({ data: { id: generateId(), memoryId: row.id, loc: 'left', name: 'Left', content: SENTINEL } });
      await expect(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, reclassedBeforeLock(row.id, appCarryingOwner())))
        .rejects.toMatchObject({ message: expect.stringContaining('signed in as themselves'), extensions: { code: 'FORBIDDEN' } });
      expect(await db.node.findUniqueOrThrow({ where: { id: left.id } })).toEqual(left);
    });
  });

  it.each(['knowledge', 'group', 'app', 'system'] as const)('a %s memory is still refused, and nothing is flipped', async (memoryClass) => {
    const org = await db.organization.create({ data: { id: generateId(), name: `org ${memoryClass}`, urn: `org6909-${memoryClass}-${generateId().slice(-6).toLowerCase()}.com` } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
    const data: Record<string, unknown> = { id: generateId(), name: memoryClass, urn: `${org.urn}:${memoryClass}`, class: memoryClass, organizationId: org.id, vectorIndexEnabled: false };
    if (memoryClass === 'app') data.appId = (await db.app.create({ data: { id: generateId(), name: 'org app', urn: `${org.urn}:app`, organizationId: org.id } })).id;
    const row = await db.memory.create({ data: data as never });
    const result = await settle(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx()));
    expect('error' in result).toBe(true);
    expect((await memoryRow(row.id)).isEncrypted).toBe(false);
  });
});

describe('#6909 part 1: no share reaches an encrypted memory (QAMG)', () => {
  it.each([
    ['reader', null],
    ['writer', null],
    ['reader', 'ended'],
  ] as const)('a memory with a %s share (%s) is not encrypted, and its nodes stay plaintext', async (role, ended) => {
    await db.memoryShare.create({ data: {
      memoryId: personal.id, granteeId: grantee.id, grantorId: owner.id, role,
      ...(ended ? { endsAt: new Date(Date.now() - 60_000) } : {}),
    } });
    const result = await settle(encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx()));
    expect('error' in result && result.error.extensions?.code).toBe('MEMORY_HAS_SHARES');
    const after = await memoryRow(personal.id);
    expect(after.isEncrypted).toBe(false);
    expect(after.keyVerifier).toBeNull();
    expect((await db.node.findFirstOrThrow({ where: { memoryId: personal.id, loc: 'probe' } })).content).toBe(SENTINEL);
  });

  it('an encrypted memory is not shared, as reader or writer: nothing is written', async () => {
    const row = await encryptedPersonal('no-share');
    for (const role of ['reader', 'writer'] as const) {
      const result = await settle(M.createMemoryShare(null, { memoryRef: row.id, granteeRef: grantee.id, role }, ownerCtx()));
      expect('error' in result && result.error.extensions?.code).toBe('EncryptedMemoryNotShareableError');
    }
    expect(await db.memoryShare.count({ where: { memoryId: row.id } })).toBe(0);
  });

  it('a share row left on an encrypted memory is not renewed or re-roled', async () => {
    const row = await encryptedPersonal('legacy-share');
    const endsAt = new Date(Date.now() - 60_000);
    await db.memoryShare.create({ data: { memoryId: row.id, granteeId: grantee.id, grantorId: owner.id, role: 'reader', endsAt } });
    const later = new Date(Date.now() + 86_400_000);
    for (const args of [{ endsAt: later }, { role: 'writer' }]) {
      const result = await settle(M.updateMemoryShareRole(null, { memoryRef: row.id, granteeRef: grantee.id, ...args }, ownerCtx()));
      expect('error' in result && result.error.extensions?.code).toBe('EncryptedMemoryNotShareableError');
    }
    const share = await db.memoryShare.findFirstOrThrow({ where: { memoryId: row.id } });
    expect(share.role).toBe('reader');
    expect(share.endsAt?.getTime()).toBe(endsAt.getTime());
  });

  it('Memory.shareable is false on an encrypted personal memory', async () => {
    const row = await encryptedPersonal('shareable');
    const shareable = (resolvers as any).Memory.shareable; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(await shareable({ id: row.id }, {}, ownerCtx())).toBe(false);
    expect(await shareable({ id: personal.id }, {}, ownerCtx())).toBe(true);
  });

  it('order 1: a share that holds the memory row first is seen by encryptMemory after its wait, which refuses', async () => {
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR SHARE', [personal.id]);
    await holder.query(
      `INSERT INTO memory_shares (memory_id, grantee_id, grantor_id, role, created_at) VALUES ($1, $2, $3, 'reader', now())`,
      [personal.id, grantee.id, owner.id],
    );
    const encrypting = settle(encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx()));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    const result = await encrypting;
    expect('error' in result && result.error.extensions?.code).toBe('MEMORY_HAS_SHARES');
    expect((await memoryRow(personal.id)).isEncrypted).toBe(false);
  });

  it('order 2: an encryption that holds the memory row first is seen by createMemoryShare after its wait, which refuses', async () => {
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [personal.id]);
    await holder.query('UPDATE memories SET is_encrypted = true, key_verifier = $2 WHERE id = $1',
      [personal.id, makeKeyVerifier(parseDataKey(DATA_KEY))]);
    const sharing = settle(M.createMemoryShare(null, { memoryRef: personal.id, granteeRef: grantee.id, role: 'reader' }, ownerCtx()));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    const result = await sharing;
    expect('error' in result && result.error.extensions?.code).toBe('EncryptedMemoryNotShareableError');
    expect(await db.memoryShare.count({ where: { memoryId: personal.id } })).toBe(0);
  });
});

describe('#6909 part 1: a held key is served only to whom it may be (where the key is used)', () => {
  it('while the owner holds the key, the owner\'s App key reads no plaintext and does not keep the key alive', async () => {
    const row = await encryptedPersonal('served');
    const mcp = ownerMcp();
    const asOwner = <T>(fn: () => T) => asCaller(ownerAuth(), fn);
    expect(await asOwner(() => mcp.callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY }))).toContain('unlocked');
    expect(await asOwner(() => mcp.callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` }))).toContain(SENTINEL);

    // The idle clock, read off the entry: a served lookup moves it, an unserved one must not.
    const entry = () => (sessionKeyCache as unknown as { byMemory: Map<string, { lastUsedAt: number }> }).byMemory.get(row.id);
    entry()!.lastUsedAt -= 60_000;
    const before = entry()!.lastUsedAt;
    const appAuth = { workerCredential: null, appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}` } as AuthContext;
    const read = await asCaller(appAuth, () => appMcp().callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` }));
    expect(read).not.toContain(SENTINEL);
    expect(read).not.toContain('enc:v1:');
    expect(entry()?.lastUsedAt).toBe(before);
    // The owner is still served, and that read does move the clock.
    expect(await asOwner(() => mcp.callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` }))).toContain(SENTINEL);
    expect(entry()!.lastUsedAt).toBeGreaterThan(before);
  });

  it('while the owner holds the key, a caller the write gate admits but who is not served the key writes nothing', async () => {
    const row = await encryptedPersonal('no-key-write');
    const asOwner = <T>(fn: () => T) => asCaller(ownerAuth(), fn);
    expect(await asOwner(() => ownerMcp().callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY }))).toContain('unlocked');
    const probe = await db.node.findFirstOrThrow({ where: { memoryId: row.id, loc: 'probe' } });
    const nodesBefore = await db.node.count({ where: { memoryId: row.id } });
    entryOf(row.id)!.lastUsedAt -= 60_000;
    const clock = entryOf(row.id)!.lastUsedAt;
    // The owner's own identity in a live session of theirs: the write gate admits the owner, the key is not served to a session.
    const agent = await db.agent.create({ data: { id: generateId(), name: 'write agent', urn: `${owner.handle}:agent-write6909`, ownerUserId: owner.id } });
    const session = await db.session.create({ data: { id: generateId(), type: 'CHATBOT', userId: owner.id, agentId: agent.id, appId: app.id, createdBy: owner.id } });
    const workerAuth: AuthContext = { ...ownerAuth(), sessionId: session.id };
    const workerCtx = { ...ownerCtx(), sessionId: session.id } as Context;
    const gqlWrite = await asCaller(workerAuth, () => settle(M.updateNode({}, { input: { ref: probe.id, content: 'worker wrote 6909' } }, workerCtx)));
    expect(gqlWrite).toMatchObject({ error: { extensions: { code: 'SESSION_EXPIRED', memoryId: row.id } } });
    const gqlCreate = await asCaller(workerAuth, () => settle(M.createNode({}, { input: { memoryRef: row.id, loc: 'worker-new', name: 'W', content: 'worker wrote 6909' } }, workerCtx)));
    expect(gqlCreate).toMatchObject({ error: { extensions: { code: 'SESSION_EXPIRED', memoryId: row.id } } });
    // The owner's App key over MCP.
    const appAuth = { workerCredential: null, appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}` } as AuthContext;
    const mcpWrite = await asCaller(appAuth, () => appMcp().callTool('amalit_create_node', { urn: `hrn:node:${row.urn}:app-new`, name: 'A', content: 'app wrote 6909' }));
    // The App key reads only (#6055), so its own write gate refuses it before any key is asked for.
    expect(mcpWrite).toMatchObject({ isError: true, content: [{ text: 'Write access denied for this memory.' }] });
    // Nothing written, nothing re-keyed, and the idle clock never moved.
    expect(await db.node.findFirstOrThrow({ where: { id: probe.id } })).toEqual(probe);
    expect(await db.node.count({ where: { memoryId: row.id } })).toBe(nodesBefore);
    expect(entryOf(row.id)!.lastUsedAt).toBe(clock);
  });
});

const KEY = () => parseDataKey(DATA_KEY);
const entryOf = (memoryId: string) => (sessionKeyCache as unknown as { byMemory: Map<string, { lastUsedAt: number }> }).byMemory.get(memoryId);

describe('#6909 part 1: the serve rule at the cache (cor:sec:040:02: a personal key is served to its owner acting as themselves only)', () => {
  const MEM = 'mem-6909-unit';
  const holdPersonal = (ownerId = owner.id) => sessionKeyCache.set('sess-owner', MEM, KEY(), { memoryClass: 'personal', ownerUserId: ownerId });

  it('a personal key is served to its owner acting as themselves, and to no other caller', () => {
    holdPersonal();
    expect(asCaller(ownerAuth(), () => sessionKeyCache.getByMemoryId(MEM))).not.toBeNull();
    const others: Array<[string, AuthContext]> = [
      ['a bound worker session', { ...ownerAuth(), sessionId: 'sess-worker-6909' }],
      ['a refused session binding', { ...ownerAuth(), sessionBindingRefused: true }],
      ['an App key carrying the user', { ...ownerAuth(), appId: app.id, appKeyId: generateId() }],
      ['a run principal', { ...ownerAuth(), clientId: 'run:6909' }],
      ['an impersonation', { ...ownerAuth(), impersonation: { adminUserId: grantee.id } as never }],
      ['another person', { ...ownerAuth(), userId: grantee.id }],
      ['a context with no recognised credential', { workerCredential: null, userId: owner.id, roles: [], clientId: `user:${owner.id}` }],
    ];
    for (const [label, auth] of others) {
      expect(asCaller(auth, () => sessionKeyCache.getByMemoryId(MEM)), label).toBeNull();
      expect(asCaller(auth, () => sessionKeyCache.hasMemory(MEM)), label).toBe(false);
    }
    expect(sessionKeyCache.getByMemoryId(MEM), 'outside any request').toBeNull();
  });

  it('a scope acting as a Worker or a run inside the owner\'s request is not served (runAsActor never inherits)', async () => {
    holdPersonal();
    const got = await requestActorStorage.run(emptyActor(), async () => {
      publishRequestCaller(ownerAuth());
      return runAsActor({ workerId: 'w-6909', agentId: null }, () => sessionKeyCache.getByMemoryId(MEM));
    });
    expect(got).toBeNull();
  });

  it('an unserved lookup leaves the idle clock where it was; a served one moves it', () => {
    holdPersonal();
    entryOf(MEM)!.lastUsedAt -= 60_000;
    const before = entryOf(MEM)!.lastUsedAt;
    asCaller({ ...ownerAuth(), userId: grantee.id }, () => sessionKeyCache.getByMemoryId(MEM));
    expect(entryOf(MEM)!.lastUsedAt).toBe(before);
    asCaller(ownerAuth(), () => sessionKeyCache.getByMemoryId(MEM));
    expect(entryOf(MEM)!.lastUsedAt).toBeGreaterThan(before);
  });

  it('private is unchanged: served outside a request and to an App-key session, as today', () => {
    sessionKeyCache.set('sess-app', 'mem-private-6909', KEY(), { memoryClass: 'private' });
    expect(sessionKeyCache.getByMemoryId('mem-private-6909')).not.toBeNull();
    expect(asCaller({ workerCredential: null, appId: app.id, appKeyId: generateId(), sessionId: 'sess-app', roles: [] } as AuthContext,
      () => sessionKeyCache.getByMemoryId('mem-private-6909'))).not.toBeNull();
  });

  it('the cache refuses a personal holding without its owner', () => {
    expect(() => sessionKeyCache.set('s', MEM, KEY(), { memoryClass: 'personal', ownerUserId: '' })).toThrow(/owner/);
    expect(sessionKeyCache.refCount(MEM)).toBe(0);
  });

  it('the sweeps read a personal key without a caller and without touching the idle clock; a memory nobody holds gives nothing', () => {
    holdPersonal();
    entryOf(MEM)!.lastUsedAt -= 60_000;
    const before = entryOf(MEM)!.lastUsedAt;
    expect(sessionKeyCache.keyForServerWork(MEM)).not.toBeNull();
    expect(entryOf(MEM)!.lastUsedAt).toBe(before);
    expect(sessionKeyCache.keyForServerWork('mem-nobody-holds')).toBeNull();
  });

  it('an owner change fails closed: the new owner is locked until they unlock, then the former owner is', () => {
    holdPersonal(owner.id);
    const newOwner = { ...ownerAuth(), userId: grantee.id };
    expect(asCaller(newOwner, () => sessionKeyCache.getByMemoryId(MEM))).toBeNull();
    sessionKeyCache.set('sess-new-owner', MEM, KEY(), { memoryClass: 'personal', ownerUserId: grantee.id });
    expect(asCaller(newOwner, () => sessionKeyCache.getByMemoryId(MEM))).not.toBeNull();
    expect(asCaller(ownerAuth(), () => sessionKeyCache.getByMemoryId(MEM))).toBeNull();
  });
});

describe('#6909 part 1: who may take a personal key (cor:sec:040:02: only the owner acting as themselves)', () => {
  const sourceFiles = () => execFileSync('git', ['ls-files', 'src/**/*.ts'], { encoding: 'utf8' }).split('\n')
    .filter((f) => f && !f.endsWith('.test.ts') && !f.includes('/test/') && !f.startsWith('src/generated/'));
  const callersOf = (needle: string) => sourceFiles().filter((f) => readFileSync(f, 'utf8').includes(needle)).sort();
  /** What a reader does when a list below changes (#9384, F13): the lists are the whole set of doors, kept by hand. */
  const newCaller = (needle: string, rule: string) =>
    `a file was added to or removed from the callers of ${needle}. ${rule} If the new file is such a door, add it to ` +
    'this list in the same PR and say in the PR body why it may (cor:sec:040:02, a personal key is served to its owner ' +
    'acting as themselves only); if it is not, call the existing helper instead. A file that no longer calls it comes off ' +
    'the list. (The list comes from `git ls-files` in the working directory, which must be the repository root.)';

  it('publishUser( is called only by publishRequestCaller, so no door publishes a user without the key owner', () => {
    expect(callersOf('publishUser('), newCaller('publishUser(', 'Only publishRequestCaller publishes a user, because it publishes the key owner with it.'))
      .toEqual(['src/modules/core/lib/auth/requestCaller.ts', 'src/shared/lib/requestActor.ts']);
  });

  it('the five doors publish through publishRequestCaller', () => {
    expect(callersOf('publishRequestCaller('), newCaller('publishRequestCaller(', 'Each caller is a door that authenticates a request and publishes its caller.')).toEqual([
      'src/composition/mcp/server.ts',
      'src/composition/memoryOnly/mcp.ts',
      'src/composition/memoryOnly/server.ts',
      'src/modules/core/lib/auth/requestCaller.ts',
      'src/modules/platform/lib/requestSessionBinding.ts',
    ]);
  });

  it('keyForServerWork( is called only by the four asset sweeps', () => {
    expect(callersOf('keyForServerWork('), newCaller('keyForServerWork(', 'Only the asset sweeps, outside any request, take a personal key without its owner.')).toEqual([
      'src/modules/core/jobs/janitorAssets.ts',
      'src/modules/core/jobs/scanPendingAssets.ts',
      'src/modules/core/jobs/sweepAssetBytes.ts',
      'src/modules/core/lib/asset/purge.ts',
      'src/modules/core/lib/sessionKeyCache.ts',
    ]);
  });

  it('a worker-bound session of the owner cannot unlock a personal memory', async () => {
    const row = await encryptedPersonal('worker-unlock');
    const worker = createTestableMcpServer({ ...ownerAuth(), sessionId: 'sess-worker-unlock' }, { sessionId: 'sess-worker-unlock' });
    expect(await worker.callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY })).toContain('not found');
    expect(sessionKeyCache.refCount(row.id)).toBe(0);
  });
});

describe('#6909 part 1: no Git mirror on an encrypted personal memory (cor:sec:040:02)', () => {
  const UPDATE_SOURCE = (id: string) => M.updateMemory(null, { ref: id, source: 'https://github.com/example/mirror-6909' }, ownerCtx());

  it('a personal memory with a mirror binding is not encrypted', async () => {
    await db.memory.update({ where: { id: personal.id }, data: { source: 'https://github.com/example/mirror-6909' } });
    const result = await settle(encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx()));
    expect('error' in result && result.error.extensions?.code).toBe('MEMORY_HAS_GIT_MIRROR');
    expect((await memoryRow(personal.id)).isEncrypted).toBe(false);
  });

  it('an encrypted personal memory takes no binding: source, branches or token', async () => {
    const row = await encryptedPersonal('no-mirror');
    for (const run of [
      () => UPDATE_SOURCE(row.id),
      () => M.updateMemory(null, { ref: row.id, readBranch: 'main' }, ownerCtx()),
      () => M.setMemorySourceToken(null, { ref: row.id, token: 'ghp_6909' }, ownerCtx()),
    ]) {
      const result = await settle(run());
      expect('error' in result && (result.error.extensions as { reason?: string })?.reason).toBe('MEMORY_ENCRYPTED');
    }
    const after = await memoryRow(row.id);
    expect([after.source, after.readBranch, after.sourceTokenEncrypted]).toEqual([null, null, null]);
  });

  it('order 1: a binding that holds the row first is seen by encryptMemory after its wait, which refuses', async () => {
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [personal.id]);
    await holder.query('UPDATE memories SET source = $2 WHERE id = $1', [personal.id, 'https://github.com/example/mirror-6909']);
    const encrypting = settle(encryptWithSecret({}, { memoryRef: personal.id, dataKey: DATA_KEY }, ownerCtx()));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    const result = await encrypting;
    expect('error' in result && result.error.extensions?.code).toBe('MEMORY_HAS_GIT_MIRROR');
    expect((await memoryRow(personal.id)).isEncrypted).toBe(false);
  });

  it('order 2: an encryption that holds the row first is seen by updateMemory after its wait, which refuses', async () => {
    const holder = await raw();
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM memories WHERE id = $1 FOR UPDATE', [personal.id]);
    await holder.query('UPDATE memories SET is_encrypted = true, key_verifier = $2 WHERE id = $1',
      [personal.id, makeKeyVerifier(parseDataKey(DATA_KEY))]);
    const binding = settle(UPDATE_SOURCE(personal.id));
    await waitUntilBlockedBehind(await pidOf(holder));
    await holder.query('COMMIT');
    const result = await binding;
    expect('error' in result && (result.error.extensions as { reason?: string })?.reason).toBe('MEMORY_ENCRYPTED');
    expect((await memoryRow(personal.id)).source).toBeNull();
  });
});

describe('#6909 part 1: the owner reads an encrypted personal memory over GraphQL (cor:sec:040:02, cor:sec:040:04)', () => {
  let server: Server;
  let url: string;
  beforeAll(async () => {
    server = createHttpServer(await createServerOnCleanDb());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/graphql`;
  });
  afterAll(async () => { await closeServerIfStarted(server); });

  it('with the key held by the owner\'s MCP unlock, the owner reads the values node (loc data) through the GraphQL door', async () => {
    const row = await encryptedPersonal('values');
    await db.node.create({ data: { id: generateId(), memoryId: row.id, loc: 'data', name: 'Data', content: 'values 6909' } });
    // Encrypt the data node as encryptMemory would have: re-run the completion under the owner's key.
    await encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ownerCtx()).catch(() => undefined);
    expect(await asCaller(ownerAuth(), () => ownerMcp().callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY }))).toContain('unlocked');
    const read = async (bearer: string) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ query: 'query($ref: ID!, $m: ID!) { node(ref: $ref, memoryRef: $m) { content } }', variables: { ref: 'probe', m: row.id } }),
      });
      return JSON.stringify(await response.json());
    };
    expect(await read(await signJwt({ sub: owner.id, roles: ['READER'] }))).toContain(SENTINEL);
  });
});
