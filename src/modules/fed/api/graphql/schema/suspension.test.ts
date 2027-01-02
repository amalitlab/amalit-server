/**
 * amalit-server#8935 (S10) — the two fields and the read side: who may call them, the fresh sign-in, the island, and `User.registrySuspended`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { provisionEmailUser } from '../../../../auth/auth/userProvision.js';
import { joinFake, leaveFake, type JoinedFake } from '../../../test/registryFixture.js';

let fake: JoinedFake;
let admin: string;
let person: string;

type Fn = (...a: unknown[]) => Promise<any>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;
const U = resolvers.User as unknown as Record<string, Fn>;

const ctxOf = (userId: string, extra: Record<string, unknown> = {}, ageMs = 0, roles: string[] = ['ADMIN']): Context =>
  ({ workerCredential: null, db, userId, roles, portalHumanUserId: userId, login: { method: 'email', at: Date.now() - ageMs }, ...extra }) as unknown as Context;
const suspend = (ctx: Context, userId = person) => M.suspendIdentity!(null, { userRef: userId }, ctx);

beforeEach(async () => {
  fake = await joinFake(undefined, { canSuspend: true });
  admin = (await db.user.create({ data: { email: 'admin@example.test', handle: 'adm', roles: ['ADMIN'] } })).id;
  person = (await provisionEmailUser(db, 'person@example.test')).id;
});
afterEach(() => { leaveFake(); });

describe('suspendIdentity and unsuspendIdentity', () => {
  it('a platform admin on a fresh sign-in suspends, then lifts', async () => {
    expect(await suspend(ctxOf(admin))).toEqual({ userId: person, state: 'SUSPENDED' });
    expect(await M.unsuspendIdentity!(null, { userRef: person }, ctxOf(admin, {}, 9 * 60_000))).toEqual({ userId: person, state: 'ACTIVE' });
  });

  it('refuses a reader, an owner of an org only, an impersonation and a worker credential, however fresh their sign-in', async () => {
    for (const ctx of [
      ctxOf(admin, {}, 0, ['READER']), ctxOf(admin, {}, 0, []),
      ctxOf(admin, { impersonation: { actorUserId: 'x' } }), ctxOf(admin, { workerCredential: { workerId: 'w' } }),
    ]) {
      await expect(suspend(ctx)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
    expect(fake.fake.calls().filter((c) => c.path.includes('suspend'))).toEqual([]);
  });

  it('needs a fresh sign-in: an 11-minute-old one, an API key, an App key and a session are refused', async () => {
    for (const ctx of [ctxOf(admin, {}, 11 * 60_000), ctxOf(admin, { apiKeyId: 'k' }), ctxOf(admin, { appId: 'a' }), ctxOf(admin, { sessionId: 's' })]) {
      await expect(suspend(ctx)).rejects.toMatchObject({ extensions: { code: 'FRESH_SIGN_IN_REQUIRED' } });
    }
  });

  it('a non-admin naming an unknown email, an unknown handle or a real user gets FORBIDDEN on both, before any user lookup', async () => {
    const reader = ctxOf(admin, {}, 0, ['READER']);
    for (const ref of ['nobody@example.test', 'no-such-handle', person]) {
      await expect(M.suspendIdentity!(null, { userRef: ref }, reader)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      await expect(M.unsuspendIdentity!(null, { userRef: ref }, reader)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
  });

  it('a user deleted here since can still be lifted through the field, by id or by handle; a suspend of the same ref is refused', async () => {
    await suspend(ctxOf(admin));
    const handle = (await db.user.findUniqueOrThrow({ where: { id: person } })).handle;
    await db.user.update({ where: { id: person }, data: { deletedAt: new Date() } });
    await expect(suspend(ctxOf(admin))).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    expect(await M.unsuspendIdentity!(null, { userRef: handle ?? person }, ctxOf(admin))).toEqual({ userId: person, state: 'ACTIVE' });
  });

  it('an unknown user is NOT_FOUND (by id, handle or email), a platform OWNER may suspend, and a stale sign-in, an App key or an impersonation is refused on unsuspend too', async () => {
    for (const ref of ['no-such-id', 'no-such-handle', 'nobody@example.test']) {
      await expect(suspend(ctxOf(admin), ref)).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
      await expect(M.unsuspendIdentity!(null, { userRef: ref }, ctxOf(admin))).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    }
    const owner = (await db.user.create({ data: { email: 'owner@example.test', handle: 'own', roles: ['OWNER'] } })).id;
    expect(await suspend(ctxOf(owner, {}, 0, ['OWNER']))).toEqual({ userId: person, state: 'SUSPENDED' });
    // #10020 (5), #10055: each refusal by its code, on both mutations. A stale sign-in and an App key are refused by the fresh sign-in; an
    // impersonation carries no platform role and is refused before it.
    for (const [ctx, code] of [
      [ctxOf(admin, {}, 11 * 60_000), 'FRESH_SIGN_IN_REQUIRED'],
      [ctxOf(admin, { appKeyId: 'a' }), 'FRESH_SIGN_IN_REQUIRED'],
      [ctxOf(admin, { impersonation: { actorUserId: 'x' } }), 'FORBIDDEN'],
    ] as const) {
      await expect(M.unsuspendIdentity!(null, { userRef: person }, ctx)).rejects.toMatchObject({ extensions: { code } });
      await expect(suspend(ctx)).rejects.toMatchObject({ extensions: { code } });
    }
  });

  it('a blank ref and an email that names two accounts are BAD_USER_INPUT on both mutations', async () => {
    await db.user.create({ data: { email: 'Twin@example.test', handle: 'twin-a' } });
    await db.user.create({ data: { email: 'twin@example.test', handle: 'twin-b' } });
    for (const ref of ['  ', 'TWIN@example.test']) {
      await expect(suspend(ctxOf(admin), ref)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      await expect(M.unsuspendIdentity!(null, { userRef: ref }, ctxOf(admin))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
  });

  it('an admin cannot suspend themselves', async () => {
    await expect(suspend(ctxOf(admin), admin)).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('on an island both mutations refuse with ISLAND and make no outbound call', async () => {
    leaveFake();
    const before = fake.fake.calls().length;
    await expect(suspend(ctxOf(admin))).rejects.toMatchObject({ extensions: { code: 'ISLAND' } });
    await expect(M.unsuspendIdentity!(null, { userRef: person }, ctxOf(admin))).rejects.toMatchObject({ extensions: { code: 'ISLAND' } });
    expect(fake.fake.calls().length).toBe(before);
  });
});

describe('User.registrySuspended', () => {
  it('answers the person and a platform admin, and null for anyone else', async () => {
    await suspend(ctxOf(admin));
    const row = await db.user.findUniqueOrThrow({ where: { id: person } });
    expect(await U.registrySuspended!(row, {}, ctxOf(person, {}, 0, ['READER']))).toBe(true);
    expect(await U.registrySuspended!(row, {}, ctxOf(admin))).toBe(true);
    const stranger = ctxOf('someone-else', {}, 0, ['READER']);
    expect(await U.registrySuspended!(row, {}, stranger)).toBeNull();
    expect(await U.registrySuspended!(row, {}, ctxOf(admin, { impersonation: { actorUserId: 'x' } }))).toBeNull();
    // the person's own id on a credential that is not a person on a portal: an impersonation, an App key, a worker (a user's own API key is the person, as for organizationMemberships)
    for (const extra of [{ impersonation: { actorUserId: 'x' } }, { appKeyId: 'a' }, { workerCredential: { workerId: 'w' } }]) {
      expect(await U.registrySuspended!(row, {}, ctxOf(person, extra, 0, ['READER'])), JSON.stringify(extra)).toBeNull();
    }
    expect(await U.registrySuspended!(row, {}, { db, roles: [] } as unknown as Context)).toBeNull();
    const clean = await db.user.findUniqueOrThrow({ where: { id: admin } });
    expect(await U.registrySuspended!(clean, {}, ctxOf(admin))).toBe(false);
  });

  it('reads the column when the parent row was selected without it', async () => {
    await suspend(ctxOf(admin));
    expect(await U.registrySuspended!({ id: person }, {}, ctxOf(admin))).toBe(true);
  });
});
