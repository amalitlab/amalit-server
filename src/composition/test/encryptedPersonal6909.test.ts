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
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA_KEY = Buffer.alloc(32, 69).toString('base64');
const SENTINEL = 'sentinel 6909 plaintext';

let owner: { id: string; handle: string };
let grantee: { id: string; handle: string };
let app: { id: string };
let personal: { id: string; urn: string };
const clients: Client[] = [];

const ownerCtx = (): Context => ({ workerCredential: null, db, userId: owner.id, roles: ['READER'] }) as Context;
const ownerAuth = (): AuthContext => ({ workerCredential: null, userId: owner.id, roles: ['READER'], clientId: `user:${owner.id}` });
const ownerMcp = (sessionId = 'sess-owner-6909') => createTestableMcpServer(ownerAuth(), { sessionId });
/** #6055: the owner's own App's key reads the owner's personal memories, read-only. Not the owner. */
const appMcp = () => createTestableMcpServer({ workerCredential: null, appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}` });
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
    expect(await mcp.callToolText('amalit_unlock_memory', { memoryUrn: personal.id, dataKey: DATA_KEY })).toContain('unlocked');
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${personal.urn}:probe` })).toContain(SENTINEL);
    const write = await mcp.callTool('amalit_create_node', { urn: `hrn:node:${personal.urn}:written`, name: 'Written', content: 'owner wrote 6909' });
    expect(write.isError).toBeFalsy();
    const written = await db.node.findFirstOrThrow({ where: { memoryId: personal.id, loc: 'written' } });
    expect(isCiphertext(written.content)).toBe(true);
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${personal.urn}:written` })).toContain('owner wrote 6909');
  });

  it('the owning App completes no personal encryption (its completion path stays private-only)', async () => {
    const row = await encryptedPersonal('app-completion');
    await db.memory.update({ where: { id: row.id }, data: { appId: app.id } }).catch(() => undefined);
    const appCtx = { workerCredential: null, db, appId: app.id, appKeyId: generateId(), roles: ['READER'] } as Context;
    const result = await settle(encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, appCtx));
    expect('error' in result).toBe(true);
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
    expect(await mcp.callToolText('amalit_unlock_memory', { memoryUrn: row.id, dataKey: DATA_KEY })).toContain('unlocked');
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` })).toContain(SENTINEL);

    // The idle clock, read off the entry: a served lookup moves it, an unserved one must not.
    const entry = () => (sessionKeyCache as unknown as { byMemory: Map<string, { lastUsedAt: number }> }).byMemory.get(row.id);
    entry()!.lastUsedAt -= 60_000;
    const before = entry()!.lastUsedAt;
    const read = await appMcp().callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` });
    expect(read).not.toContain(SENTINEL);
    expect(read).not.toContain('enc:v1:');
    expect(entry()?.lastUsedAt).toBe(before);
    // The owner is still served, and that read does move the clock.
    expect(await mcp.callToolText('amalit_get_node', { urn: `hrn:node:${row.urn}:probe` })).toContain(SENTINEL);
    expect(entry()!.lastUsedAt).toBeGreaterThan(before);
  });
});
