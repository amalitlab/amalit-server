/**
 * amalit-server#9979 group 1 (follow-ups of #9738, Suspend on this server), the pins that need no mail provider: the impersonation
 * exemption of `readLiveContext`; the administrators' `ORDER BY id` lock order; the passkey window's end and the passkey revocation
 * refusing a person suspended here; suspend and lift not awaiting a delivery that never settles; the migration's copy of the audit
 * CHECK against `prisma/user-access-end-invariants.sql`. The served doors, the notice's act and the SDL are in suspendNoticeDoors9979.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { waitForLockWaiters } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import { liveTxContext } from '../../modules/auth/api/graphql/schema/authorizedTx.js';
import { setUserSuspendedHere } from '../../modules/auth/controller/operations/suspendUserHere.js';
import { createEndUserAccessMutations } from '../../modules/platform/api/graphql/schema/resolvers.endUserAccess.js';
import { portalPersonCtx } from '../../modules/auth/test/portalPerson.js';
import { insertSoftPasskey, softPasskey } from '../../modules/auth/test/softPasskey.js';
import { createCeremony } from '../../modules/auth/lib/passkeys/ceremony.js';
import { confirmFreshSignIn, recordIdpSignIn } from '../../modules/auth/lib/passkeys/freshSignIn.js';
import { bindRevokeByIdp } from '../../modules/auth/lib/passkeys/revoke.js';
import { endWindowEarly } from '../../modules/auth/lib/passkeys/endWindow.js';

const here = dirname(fileURLToPath(import.meta.url));
const h = (v: string) => createHash('sha256').update(v).digest('hex');
const mkUser = (handle: string, roles: Array<'READER' | 'ADMIN'> = ['READER'], id: string = generateId()) =>
  db.user.create({ data: { id, handle, email: `${handle}@example.test`, roles } });
const suspended = (id: string) => db.user.update({ where: { id }, data: { localSuspendedAt: new Date() } });

beforeEach(async () => { await cleanDb(db); });

describe('#9979: readLiveContext and a person suspended here', () => {
  it('refuses a suspended person\'s request, except one made under an impersonation (the person impersonated is not the one acting, #9623)', async () => {
    const sue = await mkUser('sue9979');
    await suspended(sue.id);
    const judge = (ctx: Record<string, unknown>) => db.$transaction((tx) => liveTxContext({ db, userId: sue.id, roles: [], ...ctx } as never, tx));
    await expect(judge({})).rejects.toMatchObject({ extensions: { code: 'ACCOUNT_SUSPENDED' } });
    await expect(judge({ impersonation: { adminUserId: generateId() } })).resolves.toMatchObject({ roles: expect.any(Array) });
    // the control: the same request of a person who is not suspended
    await db.user.update({ where: { id: sue.id }, data: { localSuspendedAt: null } });
    await expect(judge({})).resolves.toBeDefined();
  });
});

describe('#9979: the administrators\' rows are locked in id order', () => {
  it('while one administrator\'s row is held, the act has already locked the lower ids and none above it', async () => {
    // Inserted b, a, c: a scan with no ORDER BY reaches b first (the row held), so it would lock nothing before it waits.
    const b = await mkUser('admb9979', ['ADMIN'], 'id9979-b');
    const a = await mkUser('adma9979', ['ADMIN'], 'id9979-a');
    const c = await mkUser('admc9979', ['ADMIN'], 'id9979-c');
    const sue = await mkUser('sue9979');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => { held = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${b.id} FOR UPDATE`;
      held();
      await gate;
    });
    await holding;
    const act = setUserSuspendedHere(db, { actorUserId: a.id, targetUserId: sue.id, reason: 'order', suspend: true });
    try {
      await waitForLockWaiters(db, 1);
      const lockedNow = async (id: string): Promise<boolean> =>
        db.$transaction(async (tx) => {
          try { await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE NOWAIT`; return false; } catch { return true; }
        });
      expect(await lockedNow(a.id), 'the lower id is locked before the wait').toBe(true);
      expect(await lockedNow(c.id), 'the higher id is not reached').toBe(false);
    } finally {
      release();
      await holder;
    }
    await expect(act).resolves.toMatchObject({ changed: true });
  }, 60000);
});

describe('#9979: the passkey window and the passkey revocation refuse a person suspended here', () => {
  const C = 'ceremony-cookie-9979';
  const S = 'sign-in-cookie-9979';
  async function strongPerson() {
    const id = (await db.user.create({ data: { handle: 'pk9979', roles: [], identityProvider: 'GOOGLE', googleId: `g9979-${generateId()}` } })).id;
    await db.$executeRaw`INSERT INTO provider_sign_in_records (user_id, provider, added_via) VALUES (${id}, 'google', 'provider_fresh_sign_in')`;
    return id;
  }
  async function idp(userId: string, step: 'end-window' | 'revoke') {
    const { legId } = await recordIdpSignIn(db, { userId, method: 'google', browserNonceHash: h(S), requestedFor: step });
    expect(await confirmFreshSignIn(db, { legSecret: legId, browserNonceHash: h(S), channel: 'idp' })).toBe(true);
  }
  const revokeCeremony = async () =>
    (await db.$transaction((tx) => createCeremony(tx, { purpose: 'REVOKE', browserNonceHash: h(C), ttlSeconds: 300, challengeIsId: true }))).id;

  it('endWindowEarly: a person who is not suspended ends their window; one suspended here does not, and the window stays open', async () => {
    const ana = await strongPerson();
    const passkeyId = await insertSoftPasskey(db, ana, softPasskey(), { firstWindow: true, registrationMethod: 'github' });
    await idp(ana, 'end-window');
    await suspended(ana);
    expect(await endWindowEarly(db, { signInBrowserHash: h(S) })).toBeNull();
    expect((await db.passkeyCredential.findUniqueOrThrow({ where: { id: passkeyId } })).windowOutcome).toBeNull();
    await db.user.update({ where: { id: ana }, data: { localSuspendedAt: null } });
    expect(await endWindowEarly(db, { signInBrowserHash: h(S) })).toMatchObject({ passkeyId });
  });

  it('bindRevokeByIdp: a person suspended here is bound to nothing; lifted, the same sign-in binds them', async () => {
    const ana = await strongPerson();
    await insertSoftPasskey(db, ana, softPasskey(), { label: 'Laptop' });
    await idp(ana, 'revoke');
    await suspended(ana);
    const bind = async () => bindRevokeByIdp(db, { ceremonyId: await revokeCeremony(), ceremonyNonceHash: h(C), signInBrowserHash: h(S) });
    expect(await bind()).toBeNull();
    expect((await db.freshSignIn.findFirstOrThrow({ where: { userId: ana } })).consumedAt).toBeNull();
    await db.user.update({ where: { id: ana }, data: { localSuspendedAt: null } });
    expect(await bind()).toMatchObject({ userId: ana });
  });
});

describe('#9979: suspend and lift do not wait for the delivery', () => {
  it('a delivery that never settles holds neither answer (as End access\'s, endUserAccess9637)', async () => {
    const admin = await mkUser('adm9979', ['ADMIN']);
    await mkUser('adm2-9979', ['ADMIN']);
    const sue = await mkUser('sue9979');
    const M = createEndUserAccessMutations(() => new Promise<never>(() => {})) as unknown as Record<string, (...a: unknown[]) => Promise<{ changed: boolean }>>;
    const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('the door waited for the delivery')), 8000))]);
    const ctx = await portalPersonCtx(db, admin.id);
    expect(await within(M.suspendUserHere!({}, { userRef: sue.id, reason: 'hang' }, ctx))).toMatchObject({ changed: true });
    expect(await within(M.liftUserSuspensionHere!({}, { userRef: sue.id, reason: 'hang' }, ctx))).toMatchObject({ changed: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: sue.id } })).localSuspendedAt).toBeNull();
  }, 40000);
});

describe('#9979: the migration\'s copy of the audit CHECK is the invariants file\'s', () => {
  it('chk_user_access_end_audit_shape reads the same in 20261231180000_user_local_suspension and in prisma/user-access-end-invariants.sql', () => {
    const constraint = (file: string): string => {
      const sql = readFileSync(join(here, '../../..', file), 'utf8').replace(/^\s*--.*$/gm, '');
      const m = sql.match(/ADD CONSTRAINT chk_user_access_end_audit_shape\s+CHECK\s*\(([\s\S]*?)\);/);
      expect(m, `${file} holds the constraint`).not.toBeNull();
      return m![1]!.replace(/\s+/g, ' ').trim();
    };
    const migration = constraint('prisma/migrations/20261231180000_user_local_suspension/migration.sql');
    const invariants = constraint('prisma/user-access-end-invariants.sql');
    expect(migration.length).toBeGreaterThan(200);
    expect(migration).toBe(invariants);
  });

  it('and the database holds the constraint the file states', async () => {
    const [row] = await db.$queryRaw<Array<{ def: string }>>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_user_access_end_audit_shape'`;
    expect(row?.def).toContain("'suspend'");
    expect(row?.def).toContain("'lift'");
    expect(row?.def).toContain("'end-access'");
  });
});
