/**
 * #9384 PR 2 (#6909 part 1 follow-ups, cor:sec:040:02, cor:dmo:060:08): four pins on behaviour #9257 built but left
 * unpinned. Each names the mutant that turns it red.
 *
 * - `keyForServerWork` drops an idle `personal` key: removing its expiry check serves the asset sweeps a key past its TTL.
 * - `Memory.shareable`'s fast path (class and `isEncrypted` both selected) answers false for an encrypted personal memory:
 *   dropping `!g.isEncrypted` there answers true.
 * - `runInChildActorScope` keeps the request's key owner, so a tool call in its own child scope still serves the owner:
 *   removing the copy fails closed (the owner reads the memory locked).
 * - `deleteMemoryShare` still removes a share row left on an encrypted memory, for the owner and for the grantee: a
 *   leftover row there can't be renewed or re-roled, so deleting it must stay possible.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { generateId } from '../../shared/lib/id.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
import { parseDataKey } from '../../shared/lib/crypto.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { emptyActor, requestActorStorage, runInChildActorScope } from '../../shared/lib/requestActor.js';
import { publishRequestCaller } from '../../modules/core/lib/auth/requestCaller.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const Mem = resolvers.Memory as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const DATA_KEY = Buffer.alloc(32, 84).toString('base64');
const KEY = () => parseDataKey(DATA_KEY);
const MEM = 'mem-9384-pins';

let owner: { id: string; handle: string };
let grantee: { id: string; handle: string };

const ownerAuth = (): AuthContext => ({ workerCredential: null, userId: owner.id, roles: ['READER'], clientId: `user:${owner.id}`, signInCredential: true });
const ctxOf = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true }) as Context;
/** The request the MCP and GraphQL doors open: a fresh actor holder, with the caller published from its auth. */
const asCaller = <T>(auth: AuthContext, fn: () => T): T => requestActorStorage.run(emptyActor(), () => { publishRequestCaller(auth); return fn(); });
const entryOf = (memoryId: string) => (sessionKeyCache as unknown as { byMemory: Map<string, { lastUsedAt: number }> }).byMemory.get(memoryId);
const holdPersonal = () => sessionKeyCache.set('sess-owner-9384', MEM, KEY(), { memoryClass: 'personal', ownerUserId: owner.id });

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const tag = generateId().slice(-8).toLowerCase();
  owner = await db.user.create({ data: { handle: `owner9384-${tag}`, roles: ['READER'] } });
  grantee = await db.user.create({ data: { handle: `grantee9384-${tag}`, roles: ['READER'] } });
});
afterEach(() => {
  sessionKeyCache.clear();
  vi.unstubAllEnvs();
});
afterAll(() => sessionKeyCache.clear());

describe('#9384: keyForServerWork drops a personal key past its idle TTL', () => {
  it('serves the held key without touching its idle clock, and none once the entry is past the TTL', () => {
    vi.stubEnv('SESSION_KEY_CACHE_TTL_MS', '60000');
    holdPersonal();
    entryOf(MEM)!.lastUsedAt -= 30_000;
    const clock = entryOf(MEM)!.lastUsedAt;
    // Outside any request, as the asset sweeps run: no caller, and still served (the sweep's own lookup).
    expect(sessionKeyCache.keyForServerWork(MEM)).not.toBeNull();
    expect(entryOf(MEM)!.lastUsedAt).toBe(clock);

    entryOf(MEM)!.lastUsedAt -= 31_000; // 61 s idle against a 60 s TTL
    expect(sessionKeyCache.keyForServerWork(MEM)).toBeNull();
    // Dropped at the point of use, not left for the sweep: the owner is not served it either.
    expect(entryOf(MEM)).toBeUndefined();
    expect(sessionKeyCache.refCount(MEM)).toBe(0);
    expect(asCaller(ownerAuth(), () => sessionKeyCache.getByMemoryId(MEM))).toBeNull();
  });
});

describe('#9384: Memory.shareable answers false for an encrypted memory on its fast path', () => {
  // The fast path never reads the database: a call that reaches it fails the test.
  const noDb = { db: new Proxy({}, { get: () => { throw new Error('the fast path read the database'); } }) } as unknown as Context;

  it('class and isEncrypted both selected: an encrypted personal memory is not shareable, a plaintext one is', async () => {
    expect(await Mem.shareable({ id: 'm-enc', class: 'personal', isEncrypted: true }, {}, noDb)).toBe(false);
    expect(await Mem.shareable({ id: 'm-plain', class: 'personal', isEncrypted: false }, {}, noDb)).toBe(true);
    expect(await Mem.shareable({ id: 'm-private', class: 'private', isEncrypted: false }, {}, noDb)).toBe(false);
  });
});

describe('#9384: runInChildActorScope keeps the request\'s key owner', () => {
  it('the owner\'s tool call in its own child scope is still served the held personal key', async () => {
    holdPersonal();
    const served = await asCaller(ownerAuth(), () => runInChildActorScope(() => sessionKeyCache.getByMemoryId(MEM)));
    expect(served).not.toBeNull();
    // Control: the same child scope under a caller who is not the owner is served nothing.
    const other: AuthContext = { workerCredential: null, userId: grantee.id, roles: ['READER'], clientId: `user:${grantee.id}`, signInCredential: true };
    expect(await asCaller(other, () => runInChildActorScope(() => sessionKeyCache.getByMemoryId(MEM)))).toBeNull();
  });
});

describe('#9384: deleteMemoryShare still removes a share left on an encrypted memory', () => {
  /** A personal memory of the owner's with a share to the grantee, then encrypted (as private, reclassed). */
  async function encryptedWithLeftoverShare(slug: string) {
    const row = await db.memory.create({ data: {
      id: generateId(), name: slug, urn: `${owner.handle}:${slug}`, class: 'private',
      userId: owner.id, ownerUserId: owner.id, vectorIndexEnabled: false,
    } });
    await encryptWithSecret({}, { memoryRef: row.id, dataKey: DATA_KEY }, ctxOf(owner.id));
    await db.memory.update({ where: { id: row.id }, data: { class: 'personal' } });
    await db.memoryShare.create({ data: { memoryId: row.id, granteeId: grantee.id, grantorId: owner.id, role: 'reader' } });
    expect((await db.memory.findUniqueOrThrow({ where: { id: row.id } })).isEncrypted).toBe(true);
    return row;
  }
  const shareCount = (memoryId: string) => db.memoryShare.count({ where: { memoryId } });

  it('the owner deletes the grantee\'s share', async () => {
    const row = await encryptedWithLeftoverShare('owner-deletes');
    await M.deleteMemoryShare(null, { memoryRef: row.id, granteeRef: grantee.id }, ctxOf(owner.id));
    expect(await shareCount(row.id)).toBe(0);
  });

  it('the grantee leaves (their own row, no granteeRef)', async () => {
    const row = await encryptedWithLeftoverShare('grantee-leaves');
    await M.deleteMemoryShare(null, { memoryRef: row.id }, ctxOf(grantee.id));
    expect(await shareCount(row.id)).toBe(0);
  });
});
