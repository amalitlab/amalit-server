/** amalit-server#8922 (S2a) — the storage registry mode needs: three `users` columns, `fed`'s tables and their helpers. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import {
  findUserByIdentityId, setUserIdentityId, setUserRegistrySuspended,
} from '../../auth/lib/registry/identityColumns.js';
import { deleteReceipt, readReceipt, storeReceipt } from './receiptStore.js';
import { readRegistryState, saveDirectory, setFeedCursor, touchRegistryWord } from './registryState.js';

const IDENTITY = '0123456789abcdef0123456789abcdef';

beforeEach(async () => { await cleanDb(db); });

const principal = (name: string) => db.principal.create({ data: { name, kind: 'user' } });
const user = (handle: string) => db.user.create({ data: { handle } });

describe('#8922 the three users columns', () => {
  it('the three new columns are nullable and have no default', async () => {
    const columns = await db.$queryRaw<Array<{ column_name: string; is_nullable: string; column_default: string | null }>>`
      SELECT column_name, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users'
        AND column_name IN ('identity_id', 'email_code_verified_at', 'registry_suspended_at')
      ORDER BY column_name`;
    expect(columns).toEqual(['email_code_verified_at', 'identity_id', 'registry_suspended_at']
      .map((column_name) => ({ column_name, is_nullable: 'YES', column_default: null })));
  });

  it('`identity_id` is unique and must be 32 lower-case hex characters', async () => {
    const [a, b] = [await user('s2a-a'), await user('s2a-b')];
    for (const bad of ['', IDENTITY.slice(1), `${IDENTITY}0`, IDENTITY.toUpperCase(), `g${IDENTITY.slice(1)}`]) {
      await expect(setUserIdentityId(db, a.id, bad), bad).rejects.toThrow(/chk_users_identity_id_format/);
    }
    await setUserIdentityId(db, a.id, IDENTITY);
    await expect(setUserIdentityId(db, b.id, IDENTITY)).rejects.toMatchObject({ code: 'P2002' });
    expect((await findUserByIdentityId(db, IDENTITY))?.id).toBe(a.id);
    await setUserIdentityId(db, a.id, null);
    expect(await findUserByIdentityId(db, IDENTITY)).toBeNull();
  });

  it('`setUserRegistrySuspended` sets and clears the flag by identity id, and changes nothing for an unknown id', async () => {
    const a = await user('s2a-a');
    const b = await user('s2a-b');
    await setUserIdentityId(db, a.id, IDENTITY);
    const at = new Date('2026-12-29T01:02:03.000Z');
    expect(await setUserRegistrySuspended(db, IDENTITY, at)).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).registrySuspendedAt).toEqual(at);
    expect(await setUserRegistrySuspended(db, 'f'.repeat(32), at)).toBe(0);
    expect((await db.user.findUniqueOrThrow({ where: { id: b.id } })).registrySuspendedAt).toBeNull();
    expect(await setUserRegistrySuspended(db, IDENTITY, null)).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).registrySuspendedAt).toBeNull();
  });
});

describe('#8922 registry_state', () => {
  it('`registry_state` holds one row', async () => {
    await db.registryState.create({ data: { id: 1 } });
    await expect(db.registryState.create({ data: { id: 1 } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(db.registryState.create({ data: { id: 2 } })).rejects.toThrow(/chk_registry_state_single_row/);
  });

  it('`setFeedCursor` never lowers the cursor', async () => {
    expect(await readRegistryState(db)).toBeNull();
    await setFeedCursor(db, 7n);
    await setFeedCursor(db, 3n);
    expect((await readRegistryState(db))?.feedCursor).toBe(7n);
    await setFeedCursor(db, 9n);
    expect((await readRegistryState(db))?.feedCursor).toBe(9n);
  });

  it('`saveDirectory` and `touchRegistryWord` each stamp their own time and leave the rest', async () => {
    await setFeedCursor(db, 5n);
    const before = Date.now() - 60_000;
    await saveDirectory(db, { servers: [{ id: 'eu' }] }, '"v1"');
    const saved = (await readRegistryState(db))!;
    expect(saved).toMatchObject({ feedCursor: 5n, directory: { servers: [{ id: 'eu' }] }, directoryEtag: '"v1"', lastRegistryWordAt: null });
    // A UTC instant, as Prisma reads the column, whatever the database session's zone.
    expect(saved.directoryFetchedAt!.getTime()).toBeGreaterThan(before);
    expect(saved.directoryFetchedAt!.getTime()).toBeLessThan(Date.now() + 60_000);
    await touchRegistryWord(db);
    const touched = (await readRegistryState(db))!;
    expect(touched.lastRegistryWordAt!.getTime()).toBeGreaterThan(before);
    expect(touched.directoryFetchedAt).toEqual(saved.directoryFetchedAt);
    expect(touched.feedCursor).toBe(5n);
  });
});

describe('#8922 registry_receipts', () => {
  const OLD = new Date('2026-01-02T03:04:05.000Z');
  const age = (principalId: string) => db.registryReceipt.update({ where: { principalId }, data: { storedAt: OLD } });

  it('`storeReceipt` replaces a stored chain and keeps `stored_at` when the receipt and hops are the same', async () => {
    const p = await principal('s2a-p');
    const first = { principalId: p.id, receipt: 'receipt-1', hops: ['hop-1', 'hop-2'], holderServer: 'eu' };
    await storeReceipt(db, first);
    expect(await readReceipt(db, p.id)).toMatchObject(first);
    await age(p.id);
    await storeReceipt(db, first);
    expect((await readReceipt(db, p.id))!.storedAt).toEqual(OLD);
    for (const changed of [{ ...first, receipt: 'receipt-2' }, { ...first, hops: ['hop-3'] }, { ...first, hops: [] }]) {
      await storeReceipt(db, first);
      await age(p.id);
      await storeReceipt(db, changed);
      const row = (await readReceipt(db, p.id))!;
      expect(row).toMatchObject(changed);
      expect(row.storedAt.getTime()).toBeGreaterThan(OLD.getTime());
    }
  });

  it('`deleteReceipt` removes one and is quiet when there is none', async () => {
    const p = await principal('s2a-p');
    await storeReceipt(db, { principalId: p.id, receipt: 'r', hops: [], holderServer: 'eu' });
    await deleteReceipt(db, p.id);
    await deleteReceipt(db, p.id);
    expect(await readReceipt(db, p.id)).toBeNull();
  });

  it('deleting a principal row deletes its receipt', async () => {
    const p = await principal('s2a-p');
    await storeReceipt(db, { principalId: p.id, receipt: 'r', hops: [], holderServer: 'eu' });
    await db.principal.delete({ where: { id: p.id } });
    expect(await readReceipt(db, p.id)).toBeNull();
  });
});

describe('#8922 the other registry tables', () => {
  it('deleting a user row deletes its refused links and link targets', async () => {
    const u = await user('s2a-gone');
    await db.registryRefusedLink.create({
      data: { identityId: IDENTITY, existingUserId: u.id, issuerServer: 'us', hopCount: 1, proofMethod: 'email' },
    });
    await db.registryLinkTarget.create({ data: { userId: u.id, serverId: 'us' } });
    await db.user.delete({ where: { id: u.id } });
    expect([await db.registryRefusedLink.count(), await db.registryLinkTarget.count()]).toEqual([0, 0]);
  });

  it('take their rows, and cleanDb empties them before the users they name', async () => {
    const u = await user('s2a-u');
    await db.registryClaim.create({ data: { reservation: 'token', name: 'alice', kind: 'user' } });
    await db.registryPendingLink.create({
      data: { jti: 'j1', identityId: IDENTITY, expiresAt: new Date(), linkHash: 'l', ceremonyHash: 'c', proofMethod: 'email' },
    });
    await db.registryUsedLinkId.create({ data: { jti: 'j1', expiresAt: new Date() } });
    await db.registryRefusedLink.create({
      data: { identityId: IDENTITY, existingUserId: u.id, issuerServer: 'us', hopCount: 1, proofMethod: 'email' },
    });
    await db.registryLinkTarget.create({ data: { userId: u.id, serverId: 'us' } });
    await cleanDb(db);
    expect(await Promise.all([
      db.registryClaim.count(), db.registryPendingLink.count(), db.registryUsedLinkId.count(),
      db.registryRefusedLink.count(), db.registryLinkTarget.count(), db.registryState.count(), db.registryReceipt.count(),
    ])).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
});
