/**
 * amalit-server#9719 (hrn:node:hadronmemory.com:specs:cor:aut:020:03, exception in hrn:node:hadronmemory.com:specs:cor:aut:040;
 * Holger's ruling of 2026-12-31): with the passkey switches on, a person with no live passkey for this server deletes
 * their OWN account in the call, on a fresh portal sign-in alone: nothing is staged and nobody asks them to register one.
 *
 * The exception is the narrowest the ruling allows (the gate's items 1-7, numbered as there):
 * - only ACCOUNT_DELETE of oneself; every other act of the shared gate still refuses a person with no passkey (2);
 * - "no live passkey" is judged again inside the deletion transaction, so one registered in between is asked for (3);
 * - every refusal of today stays: the callers that are not a person on a fresh portal sign-in, an administrator with no
 *   passkey deleting another account, SOLE_ORG_OWNER, and a person who has a passkey, cooling-off included (4);
 * - the deletion itself is unchanged: no audit row or notice for a self-deletion, as today (5).
 * Real database, real advisory locks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey } from '../test/softPasskey.js';
import { portalPersonFields } from '../test/portalPerson.js';
import { createUserApiKeyDoor } from './graphql/schema/createUserApiKey.js';
import { orgMutations } from './graphql/schema/resolvers.mutation.org.js';
import { mintUserApiKey } from '../middleware/auth.js';
import { confirmActOrStage, CONFIRMED_ACTS, type ConfirmationContext } from '../lib/actConfirmation/requests.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const MINUTE = 60_000;
type Refusal = Error & { extensions: Record<string, unknown> };
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e as Refusal);

let mia: string, ben: string, admin: string, orgId: string;
const me = (userId = mia, extra: Partial<AuthRequest> = {}): AuthRequest => ({ db, userId, roles: [], ...extra } as AuthRequest);
/** A person on a portal sign-in one minute old (hadron-internal#29's gate passes). */
const person = (userId = mia, extra: Partial<AuthRequest> = {}): AuthRequest => me(userId, { ...portalPersonFields(userId), ...extra });
const requests = () => db.$queryRaw<Array<{ id: string; state: string; requester_id: string }>>`SELECT id, state, requester_id FROM act_confirmation_requests`;
const isLive = async (id: string) => (await db.user.count({ where: { id, deletedAt: null } })) === 1;
const memberRole = async (userId: string) => (await db.orgMember.findFirst({ where: { organizationId: orgId, userId, deletedAt: null } }))?.role ?? null;
const revokeAll = (userId: string) => db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${userId}`;

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  const tag = () => generateId().slice(0, 8).toLowerCase();
  // Mia has no passkey at all; Ben has one; the administrator has none.
  mia = (await db.user.create({ data: { email: `${generateId()}@q9719.test`, handle: `mia-${tag()}` } })).id;
  ben = (await db.user.create({ data: { email: `${generateId()}@q9719.test`, handle: `ben-${tag()}` } })).id;
  admin = (await db.user.create({ data: { email: `${generateId()}@q9719.test`, handle: `adm-${tag()}`, roles: ['ADMIN'] } })).id;
  await insertSoftPasskey(db, ben, softPasskey(), { rpId: RP });
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Q9719 Org', urn: `q9719-${tag()}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: mia, role: 'OWNER' } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#9719 (1) a person with no live passkey deletes their own account in the call', () => {
  it('no passkey ever: deleted, nothing staged, no request to register one; the organization only she was in goes with her', async () => {
    expect(await orgMutations.deleteUser(undefined, {}, person())).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
    expect((await db.organization.findUnique({ where: { id: orgId } }))?.deletedAt).not.toBeNull();
  });

  it('an email sign-in nine minutes old deletes too (QABZ: any portal sign-in of the last ten minutes)', async () => {
    expect(await orgMutations.deleteUser(undefined, {}, person(mia, portalPersonFields(mia, { ageMs: 9 * MINUTE, method: 'email' })))).toBe(true);
    expect(await isLive(mia)).toBe(false);
  });

  it('(3) a revoked passkey counts as none', async () => {
    await insertSoftPasskey(db, mia, softPasskey(), { rpId: RP });
    await revokeAll(mia);
    expect(await orgMutations.deleteUser(undefined, {}, person())).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
  });

  it('a passkey enrolled for another RP ID answers no ceremony here, so it counts as none (cor:aut:040:06)', async () => {
    await insertSoftPasskey(db, mia, softPasskey(), { rpId: 'old.example' });
    expect(await orgMutations.deleteUser(undefined, {}, person())).toBe(true);
    expect(await isLive(mia)).toBe(false);
    expect(await requests()).toEqual([]);
  });

  it('(5) the deletion is the one of today: a self-deletion writes no audit row and no notice', async () => {
    await orgMutations.deleteUser(undefined, {}, person());
    expect(await db.userDeletionAudit.count()).toBe(0);
    expect(await db.userDeletionNotice.count()).toBe(0);
  });
});

describe('#9719 (2) the exception covers ONLY ACCOUNT_DELETE of oneself', () => {
  it.each([
    ['createUserApiKey', () => createUserApiKeyDoor(me(), 'x')],
    ['addOrgMember(OWNER)', () => orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me())],
    ['createUserInvitation(OWNER)', () => orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER' }, me())],
  ])('%s by Mia, who has no passkey: PASSKEY_REGISTRATION_REQUIRED, nothing staged or done', async (_, door) => {
    expect((await refusal(door())).extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
    expect(await db.userApiKey.count()).toBe(0);
    expect(await db.userInvitation.count()).toBe(0);
    expect(await memberRole(ben)).toBeNull();
  });

  it('updateOrgMember(OWNER) by Mia, who has no passkey: PASSKEY_REGISTRATION_REQUIRED, nothing staged', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
    const e = await refusal(orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    expect(e.extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
    expect(await memberRole(ben)).toBe('ADMIN');
  });

  // The gate itself, so a widening of the exception is red whatever a door puts in its terms: an act other than
  // ACCOUNT_DELETE whose terms happen to name the requester, and ACCOUNT_DELETE of anyone else.
  const gate = (act: (typeof CONFIRMED_ACTS)[number], terms: Record<string, string | null>) =>
    db.$transaction((tx) => confirmActOrStage(tx, { ...me(), db } as unknown as ConfirmationContext, act, terms));
  it.each(CONFIRMED_ACTS.filter((a) => a !== 'ACCOUNT_DELETE'))('the gate refuses %s for a person with no passkey even when its terms name her', async (act) => {
    expect((await refusal(gate(act, { door: 'x', targetUserId: mia }))).extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
  });
  it('the gate refuses ACCOUNT_DELETE of another account, and of terms that name no target', async () => {
    expect((await refusal(gate('ACCOUNT_DELETE', { door: 'deleteUser', targetUserId: ben, reason: 'r' }))).extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect((await refusal(gate('ACCOUNT_DELETE', { door: 'deleteUser' }))).extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
  });
  it('the gate passes ACCOUNT_DELETE of oneself with nothing staged (control)', async () => {
    expect(await gate('ACCOUNT_DELETE', { door: 'deleteUser', targetUserId: mia, reason: null })).toBeNull();
    expect(await requests()).toEqual([]);
  });
});

describe('#9719 (3) "no live passkey" is judged inside the deletion transaction', () => {
  it('a passkey registered while the deletion waits for its locks is asked for: confirmation staged, nothing deleted', async () => {
    // Staging takes only Mia's user anchor; the deletion first takes the anchors of her organizations. Holding the
    // organization's anchor parks the deletion AFTER staging passed her as having no passkey, and after its own
    // SERIALIZABLE snapshot was taken, so the passkey committed here is one that snapshot cannot see.
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let held!: (pid: number) => void; const holding = new Promise<number>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: orgId }], 'exclusive');
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      held(pid);
      await released;
      await insertSoftPasskey(tx as unknown as typeof db, mia, softPasskey(), { rpId: RP });
    }, { timeout: 30_000 });
    const holderPid = await holding;
    const deletion = refusal(orgMutations.deleteUser(undefined, {}, person()));
    // #9748 (B-F5): wait until another backend waits on the very advisory lock the holder holds (the organization's anchor),
    // not on any advisory lock, and fail if it never does: otherwise the release below could come before the deletion
    // parked, and the test would pass on staging alone, without reaching the deletion's own judgment.
    let parked = false;
    for (let i = 0; i < 200 && !parked; i++) {
      const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`SELECT count(*) AS waiting
        FROM pg_locks w JOIN pg_locks h ON h.locktype = 'advisory' AND h.granted AND h.pid = ${holderPid}
          AND w.classid IS NOT DISTINCT FROM h.classid AND w.objid IS NOT DISTINCT FROM h.objid AND w.objsubid IS NOT DISTINCT FROM h.objsubid
          AND w.database IS NOT DISTINCT FROM h.database
        WHERE w.locktype = 'advisory' AND NOT w.granted AND w.pid <> ${holderPid}`;
      parked = Number(waiting) > 0;
      if (!parked) await new Promise((r) => setTimeout(r, 25));
    }
    expect(parked).toBe(true);
    // Staging is done by now (the deletion waits on the organization's anchor), and it staged nothing.
    expect(await requests()).toEqual([]);
    release();
    await holder;
    const e = await deletion;
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_REQUIRED', requestId: expect.any(String) });
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([{ id: e.extensions.requestId, state: 'open', requester_id: mia }]);
  });

  it('a first passkey registered before the call still cooling off: PASSKEY_COOLING_OFF, nothing staged or deleted', async () => {
    await insertSoftPasskey(db, mia, softPasskey(), { rpId: RP, firstWindow: true });
    expect((await refusal(orgMutations.deleteUser(undefined, {}, person()))).extensions).toMatchObject({ code: 'PASSKEY_COOLING_OFF' });
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
  });
});

describe('#9719 (4) every refusal of today stays: refused, nothing deleted, nothing staged', () => {
  /** Each caller that is not Mia on a fresh portal sign-in, as the credential step builds it (no portal person but the first). */
  const REFUSED: Array<[string, () => Promise<AuthRequest>]> = [
    ['a portal sign-in eleven minutes old', async () => me(mia, portalPersonFields(mia, { ageMs: 11 * MINUTE }))],
    ['a personal API key', async () => me(mia, { apiKeyId: (await mintUserApiKey(db, { userId: mia, label: 'k', createdBy: mia, issuedVia: 'portal' })).userApiKey.id })],
    ['an agent token (a key minted by a key)', async () => {
      const parent = await mintUserApiKey(db, { userId: mia, label: 'p', createdBy: mia, issuedVia: 'oauth:cli' });
      return me(mia, { apiKeyId: (await mintUserApiKey(db, { userId: mia, label: 'c', createdBy: mia, issuedVia: 'oauth:cli', mintedByKeyId: parent.userApiKey.id })).userApiKey.id });
    }],
    ['a worker session', async () => me(mia, { sessionId: 'q9719-wsc', workerCredential: { id: 'c', sessionId: 'q9719-wsc', workerId: 'w' } } as Partial<AuthRequest>)],
    ['an agent\'s run', async () => me(mia, { clientId: 'run:some-run' })],
    ['an App key', async () => me(mia, { appKeyId: 'app-key-id', appId: 'app-id' } as Partial<AuthRequest>)],
    ['an impersonated portal session', async () => person(mia, { impersonation: { adminUserId: admin } as never })],
  ];
  it.each(REFUSED)('%s', async (_label, build) => {
    const e = await refusal(orgMutations.deleteUser(undefined, {}, await build()));
    expect(['FRESH_SIGN_IN_REQUIRED', 'IMPERSONATION_READ_ONLY']).toContain(e.extensions?.code);
    expect(e.extensions?.requestId).toBeUndefined();
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
  });

  it('an administrator with no passkey deleting ANOTHER account: PASSKEY_REGISTRATION_REQUIRED, both accounts live', async () => {
    const e = await refusal(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(admin, { roles: ['ADMIN'] })));
    expect(e.extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await isLive(ben)).toBe(true);
    expect(await isLive(admin)).toBe(true);
    expect(await requests()).toEqual([]);
    expect(await db.userDeletionAudit.count()).toBe(0);
  });

  it('SOLE_ORG_OWNER still blocks a person with no passkey', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'READER' } });
    expect((await refusal(orgMutations.deleteUser(undefined, {}, person()))).extensions).toMatchObject({ code: 'SOLE_ORG_OWNER' });
    expect(await isLive(mia)).toBe(true);
    expect(await requests()).toEqual([]);
  });

  it('a person who has a live passkey still confirms with it: staged, nothing deleted', async () => {
    const e = await refusal(orgMutations.deleteUser(undefined, {}, person(ben)));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_REQUIRED', requestId: expect.any(String) });
    expect(await isLive(ben)).toBe(true);
    expect(await requests()).toHaveLength(1);
  });

  it('a person whose only passkey is a first one in its cooling-off window waits for it: PASSKEY_COOLING_OFF', async () => {
    await revokeAll(ben);
    await insertSoftPasskey(db, ben, softPasskey(), { rpId: RP, firstWindow: true });
    expect((await refusal(orgMutations.deleteUser(undefined, {}, person(ben)))).extensions).toMatchObject({ code: 'PASSKEY_COOLING_OFF' });
    expect(await isLive(ben)).toBe(true);
    expect(await requests()).toEqual([]);
  });
});
