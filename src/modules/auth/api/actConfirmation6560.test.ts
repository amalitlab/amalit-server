/**
 * #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, hrn:node:hadronmemory.com:specs:cor:sec:070:02; QJR = A, QLG = C):
 * a passkey confirmation for API-key minting, account deletion and every grant of an organization's OWNER role. Each door
 * stages a request and answers PASSKEY_CONFIRMATION_REQUIRED with its id and ceremony link; the act happens only when the
 * requester completes the server page with their own passkey. Real database, real software-passkey assertions.
 *
 * One pin per gate acceptance line (the spec check's red-first list and the gate's amendments), numbered as there.
 */
import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../test/softPasskey.js';
import { portalPersonFields } from '../test/portalPerson.js';
import { createUserApiKeyDoor } from './graphql/schema/createUserApiKey.js';
import { orgMutations } from './graphql/schema/resolvers.mutation.org.js';
import { mintUserApiKey } from '../middleware/auth.js';
import { createCeremony, newCeremonyId, verifyCeremonyAssertion } from '../lib/passkeys/ceremony.js';
import { mountOAuthRoutes } from '../auth/oauth.js';
import { createSignIn } from '../auth/signIn.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e as Error & { extensions: Record<string, unknown> });

let holger: string, ben: string, orgId: string;
let holgerKey: SoftPasskey, benKey: SoftPasskey;
const me = (userId = holger, extra: Partial<AuthRequest> = {}): AuthRequest => ({ db, userId, roles: [], ...extra } as AuthRequest);
/** hadron-internal#29: deleteUser's caller is a person on a fresh portal sign-in; the confirmation is judged after that gate. */
const person = (userId = holger, extra: Partial<AuthRequest> = {}): AuthRequest => me(userId, { ...portalPersonFields(userId), ...extra });

// The page's two steps, as the routes drive them (actConfirmationRoutes.ts); imported lazily so the door pins above can be
// red on main, where the ceremony module does not exist.
async function ceremony() { return import('./actConfirmationCeremony.js'); }
async function prove(requestId: string, key = holgerKey, nonce = 'browser-nonce-act-confirmation') {
  const c = await ceremony();
  const open = await c.openActProof(db, { requestId, browserNonceHash: hash(nonce) });
  return c.proveAct(db, { requestId, ceremonyId: open.ceremonyId, browserNonceHash: hash(nonce), credentialId: key.credentialId,
    assertion: key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(open.challenge, 'base64url'), origin: ORIGIN, rpId: RP }) });
}
type Proved = { outcome: 'confirm'; nonce: string; ceremonyId: string; challenge: string; summary: { act: string; change: string; done: string; note?: string | null; details: Array<[string, string]> } };
async function proved(requestId: string, key = holgerKey) {
  const p = await prove(requestId, key);
  expect(p.outcome).toBe('confirm');
  return p as unknown as Proved;
}
async function complete(requestId: string, p: Proved, key = holgerKey) {
  const c = await ceremony();
  return c.completeAct(db, { requestId, ceremonyId: p.ceremonyId, browserNonceHash: hash(p.nonce), credentialId: key.credentialId,
    assertion: key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(p.challenge, 'base64url'), origin: ORIGIN, rpId: RP }) });
}
async function staged(p: Promise<unknown>) {
  const e = await refusal(p);
  expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_REQUIRED', requestId: expect.any(String), ceremonyUrl: expect.stringContaining('/confirmations/') });
  expect(e.extensions.ceremonyUrl).toMatch(new RegExp(`/confirmations/${String(e.extensions.requestId)}$`));
  return String(e.extensions.requestId);
}
const requests = () => db.$queryRaw<Array<{ id: string; state: string }>>`SELECT id, state FROM act_confirmation_requests`;
const memberRole = async (userId: string) => (await db.orgMember.findFirst({ where: { organizationId: orgId, userId, deletedAt: null } }))?.role ?? null;

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  holger = (await db.user.create({ data: { email: `${generateId()}@q6560.test`, handle: `holger-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  ben = (await db.user.create({ data: { email: `${generateId()}@q6560.test`, handle: `ben-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Q6560 Org', urn: `q6560-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: holger, role: 'OWNER' } });
  holgerKey = softPasskey(); benKey = softPasskey();
  await insertSoftPasskey(db, holger, holgerKey, { rpId: RP });
  await insertSoftPasskey(db, ben, benKey, { rpId: RP });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#6560 (1) minting an API key', () => {
  it('stages a request and mints nothing; the page mints one key, shows its value once, and refuses a second completion', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    expect(await db.userApiKey.count({ where: { userId: holger } })).toBe(0);
    const p = await proved(id);
    expect(p.summary).toMatchObject({ act: 'API_KEY_MINT', change: 'Create a new API key labelled "laptop"', done: 'The API key labelled "laptop" was created.' });
    const done = await complete(id, p);
    expect(done).toMatchObject({ act: 'API_KEY_MINT', rawKey: expect.stringMatching(/^hdr_user_[0-9a-f]{64}$/) });
    const keys = await db.userApiKey.findMany({ where: { userId: holger } });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ label: 'laptop', issuedVia: 'portal', createdBy: holger });
    expect(await requests()).toEqual([{ id, state: 'completed' }]);
    await expect(complete(id, p)).rejects.toThrow();
    expect(await prove(id)).toMatchObject({ outcome: 'ended', state: 'completed' });
    expect(await db.userApiKey.count({ where: { userId: holger } })).toBe(1);
  });

  it('a request staged with an hdr_user_ key mints in that key\'s lineage, and is refused once the key is revoked', async () => {
    const parent = await mintUserApiKey(db, { userId: holger, label: 'cli', createdBy: holger, issuedVia: 'oauth:cli' });
    const first = await staged(createUserApiKeyDoor(me(holger, { apiKeyId: parent.userApiKey.id }), 'from-cli'));
    await complete(first, await proved(first));
    expect(await db.userApiKey.findFirst({ where: { label: 'from-cli' } })).toMatchObject({ issuedVia: 'oauth:cli', mintedByKeyId: parent.userApiKey.id });
    const second = await staged(createUserApiKeyDoor(me(holger, { apiKeyId: parent.userApiKey.id }), 'after-revoke'));
    const p = await proved(second);
    await db.userApiKey.update({ where: { id: parent.userApiKey.id }, data: { revokedAt: new Date() } });
    await expect(complete(second, p)).rejects.toThrow();
    expect(await db.userApiKey.count({ where: { label: 'after-revoke' } })).toBe(0);
    expect((await requests()).find((r) => r.id === second)?.state).toBe('open');
  });
});

describe('#6560 (2) account deletion and OWNER grants go through the same page', () => {
  it('deleteUser for oneself: nothing is deleted until the page completes', async () => {
    await db.orgMember.deleteMany({ where: { organizationId: orgId } });
    const id = await staged(orgMutations.deleteUser(undefined, {}, person()));
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
    const p = await proved(id);
    expect(p.summary.change).toMatch(/^Delete your own account \(@holger-/);
    expect(p.summary.done).toMatch(/^Your account \(@holger-.*\) was deleted\. You are signed out everywhere\.$/);
    expect(await complete(id, p)).toEqual({ act: 'ACCOUNT_DELETE' });
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).not.toBeNull();
  });

  it('deleteUser by a platform admin, with a reason: the admin\'s own passkey confirms, the target\'s is never asked', async () => {
    await db.user.update({ where: { id: holger }, data: { roles: ['ADMIN'] } });
    const id = await staged(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'spam account' }, person(holger, { roles: ['ADMIN'] })));
    expect((await db.user.findUnique({ where: { id: ben } }))?.deletedAt).toBeNull();
    const p = await proved(id);
    expect(p.summary.details).toEqual([['Reason', 'spam account']]);
    await complete(id, p);
    expect((await db.user.findUnique({ where: { id: ben } }))?.deletedAt).not.toBeNull();
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
  });

  it('addOrgMember(role: OWNER)', async () => {
    const id = await staged(orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    expect(await memberRole(ben)).toBeNull();
    const p = await proved(id);
    expect(p.summary.change).toMatch(/^Make @ben-.* an OWNER of Q6560 Org \(q6560-/);
    expect(p.summary.done).toMatch(/^@ben-.* is now an OWNER of Q6560 Org \(q6560-.*\)\.$/);
    expect(await complete(id, p)).toEqual({ act: 'OWNER_GRANT' });
    expect(await memberRole(ben)).toBe('OWNER');
  });

  it('updateOrgMember(role: OWNER)', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
    const id = await staged(orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    expect(await memberRole(ben)).toBe('ADMIN');
    const p = await proved(id);
    expect(p.summary.details).toEqual([['Current role', 'ADMIN']]);
    await complete(id, p);
    expect(await memberRole(ben)).toBe('OWNER');
  });

  it('createUserInvitation(memberRole: OWNER): the page shows the slug once, and a second completion creates no invitation', async () => {
    const id = await staged(orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER', email: 'new-owner@q6560.test', expiresInDays: 3 }, me()));
    expect(await db.userInvitation.count()).toBe(0);
    const p = await proved(id);
    expect(p.summary.details).toEqual([['Invitee email', 'new-owner@q6560.test']]);
    const done = await complete(id, p) as { invitationSlug: string };
    const invites = await db.userInvitation.findMany();
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({ slug: done.invitationSlug, memberRole: 'OWNER', email: 'new-owner@q6560.test', senderUserId: holger });
    await expect(complete(id, p)).rejects.toThrow();
    expect(await db.userInvitation.count()).toBe(1);
  });
});

describe('#6560 (3) a caller that is not the person as themselves is refused, nothing staged, no link', () => {
  const shapes: Array<[string, Partial<AuthRequest>]> = [
    ['an impersonated session', { impersonation: { adminUserId: 'someone' } as never }],
    ['an agent\'s run', { clientId: 'run:some-run' }],
    ['an App key', { appKeyId: 'app-key-id', appId: 'app-id' } as never],
  ];
  it.each(shapes)('%s', async (_, extra) => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
    const doors = [
      () => createUserApiKeyDoor(me(holger, extra), 'x'),
      () => orgMutations.deleteUser(undefined, {}, me(holger, extra)),
      () => orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me(holger, extra)),
      () => orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER' }, me(holger, extra)),
    ];
    for (const door of doors) {
      const e = await refusal(door());
      expect(e.extensions?.requestId).toBeUndefined();
      expect(e.extensions?.ceremonyUrl).toBeUndefined();
    }
    expect(await requests()).toEqual([]);
    expect(await memberRole(ben)).toBe('ADMIN');
    expect(await db.userApiKey.count()).toBe(0);
    expect(await db.userInvitation.count()).toBe(0);
  });
});

describe('#6560 (4a) only the requester completes', () => {
  it('Ben proves his own passkey on Holger\'s link and learns nothing; his completion is refused', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    await expect(prove(id, benKey)).rejects.toThrow();
    const p = await proved(id);
    await expect(complete(id, p, benKey)).rejects.toThrow();
    expect(await db.userApiKey.count()).toBe(0);
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });
});

describe('#6560 (4b) the completion is bound to the requester, the browser and the staging credential', () => {
  it('refuses a completion from another browser (its nonce), changing nothing', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const p = await proved(id);
    await expect(complete(id, { ...p, nonce: 'some-other-browser-nonce-value' })).rejects.toThrow();
    expect(await db.userApiKey.count()).toBe(0);
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });

  it('the gate refuses a completion whose verified passkey is not the requester\'s, before it reads the ceremony', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const p = await proved(id);
    const [cred] = await db.passkeyCredential.findMany({ where: { ownerId: ben } });
    const forged = { requestId: id, ceremonyId: p.ceremonyId, browserNonceHash: hash(p.nonce), verified: { passkeyId: cred.id, ownerId: ben,
      credentialId: Buffer.from(cred.credentialId), publicKeyFingerprint: '', priorCounter: 0, newCounter: 0, challengeHash: '' } };
    await expect(createUserApiKeyDoor({ ...me(), actConfirmation: forged } as AuthRequest, 'laptop')).rejects.toThrow('Confirmation refused.');
    expect(await db.userApiKey.count()).toBe(0);
  });

  it('a deletion is never staged with an hdr_user_ key (hadron-internal#29: refused before staging)', async () => {
    await db.orgMember.deleteMany({ where: { organizationId: orgId } });
    const parent = await mintUserApiKey(db, { userId: holger, label: 'cli', createdBy: holger, issuedVia: 'oauth:cli' });
    const e = await refusal(orgMutations.deleteUser(undefined, {}, me(holger, { apiKeyId: parent.userApiKey.id })));
    expect(e.extensions).toMatchObject({ code: 'FRESH_SIGN_IN_REQUIRED' });
    expect(await requests()).toEqual([]);
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
  });
});

describe('#6560 (5) a first passkey in its cooling-off window', () => {
  it('#7225 BLIND P2-1: with every live passkey still cooling off, the door refuses PASSKEY_COOLING_OFF with its end and stages nothing', async () => {
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${holger}`;
    await insertSoftPasskey(db, holger, softPasskey(), { rpId: RP, firstWindow: true });
    const [{ ends }] = await db.$queryRaw<Array<{ ends: Date }>>`SELECT window_ends_at AS ends FROM passkey_credentials WHERE owner_id = ${holger} AND revoked_at IS NULL`;
    for (const call of [
      () => orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()),
      () => createUserApiKeyDoor(me(), 'laptop'),
    ]) {
      expect((await refusal(call())).extensions).toEqual({ code: 'PASSKEY_COOLING_OFF', windowEndsAt: ends.toISOString() });
    }
    expect(await requests()).toEqual([]);
    expect(await memberRole(ben)).toBeNull();
  });

  it('stages under a passkey past its window; a completion with one still cooling off is refused PASSKEY_COOLING_OFF and changes nothing', async () => {
    const fresh = softPasskey();
    await insertSoftPasskey(db, holger, fresh, { rpId: RP, firstWindow: true });
    const id = await staged(orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    const p = await proved(id, fresh);
    expect((await refusal(complete(id, p, fresh))).extensions).toMatchObject({ code: 'PASSKEY_COOLING_OFF', windowEndsAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(await memberRole(ben)).toBeNull();
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });
});

describe('#7225 BLIND P2-3: deleteUser judges the sole-owner block before staging', () => {
  it('the only OWNER of an organization with other members is refused SOLE_ORG_OWNER, before any passkey, with nothing staged', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'READER' } });
    const e = await refusal(orgMutations.deleteUser(undefined, {}, person()));
    expect(e.extensions).toMatchObject({ code: 'SOLE_ORG_OWNER', organizations: [{ id: orgId, name: 'Q6560 Org' }] });
    expect(await requests()).toEqual([]);
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
  });
});

describe('#6560 (6) completion re-judges', () => {
  it('a request completed after its expiry answers expired and changes nothing', async () => {
    // The proof refuses an expired request, and the completion challenge binds the deadline, so the ceremony is minted over
    // the expired row's own challenge (a request that expired between proof and completion).
    const id = await staged(createUserApiKeyDoor(me(), 'late'));
    await db.$executeRaw`UPDATE act_confirmation_requests SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${id}`;
    const c = await ceremony();
    const [row] = await db.$queryRaw<Parameters<typeof c.actConfirmChallenge>[0][]>`SELECT * FROM act_confirmation_requests WHERE id = ${id}`;
    // #7240: the challenge binds the completion ceremony's id, so the id is drawn first.
    const ceremonyId = newCeremonyId(), challenge = c.actConfirmChallenge(row, ceremonyId), nonce = 'browser-nonce-expired';
    const made = await db.$transaction((tx) => createCeremony(tx, { purpose: 'ACT_CONFIRM', browserNonceHash: hash(nonce), ttlSeconds: 600,
      challengeHash: createHash('sha256').update(challenge).digest('hex'), id: ceremonyId }));
    const p = { outcome: 'confirm', nonce, ceremonyId: made.id, challenge: challenge.toString('base64url') } as Proved;
    expect((await refusal(complete(id, p))).extensions).toMatchObject({ code: 'ACT_CONFIRMATION_EXPIRED' });
    expect(await requests()).toEqual([{ id, state: 'open' }]);
    expect(await db.userApiKey.count()).toBe(0);
  });

  it('a deletion whose sole-owner block appeared after staging is refused SOLE_ORG_OWNER at completion', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'OWNER' } });
    const id = await staged(orgMutations.deleteUser(undefined, {}, person()));
    const p = await proved(id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: ben } }, data: { role: 'READER' } });
    expect((await refusal(complete(id, p))).extensions).toMatchObject({ code: 'SOLE_ORG_OWNER' });
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });

  it('an OWNER grant whose member changed role after staging is stale', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
    const id = await staged(orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    const p = await proved(id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: ben } }, data: { role: 'READER' } });
    expect((await refusal(complete(id, p))).extensions).toMatchObject({ code: 'ACT_CONFIRMATION_STALE' });
    expect(await memberRole(ben)).toBe('READER');
  });

  it('the requester who lost the owner role since staging is refused by the door\'s own gate', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'OWNER' } });
    const carol = (await db.user.create({ data: { email: `${generateId()}@q6560.test` } })).id;
    const id = await staged(orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: carol, role: 'OWNER' }, me()));
    const p = await proved(id);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: holger } }, data: { role: 'ADMIN' } });
    expect((await refusal(complete(id, p))).extensions).toMatchObject({ code: 'FORBIDDEN' });
    expect(await memberRole(carol)).toBeNull();
  });

  it('caps a requester\'s open requests', async () => {
    for (let i = 0; i < 5; i++) await staged(createUserApiKeyDoor(me(), `k${i}`));
    expect((await refusal(createUserApiKeyDoor(me(), 'k5'))).extensions).toMatchObject({ code: 'ACT_CONFIRMATION_LIMIT' });
    expect(await requests()).toHaveLength(5);
  });
});

describe('#6560 (7) with either passkey switch off the acts behave as on main', () => {
  it.each(['PASSKEY_SIGNING_ENABLED', 'PASSKEY_REGISTRATION_ENABLED'])('%s off', async (flag) => {
    vi.stubEnv(flag, 'false');
    const minted = await createUserApiKeyDoor(me(), 'laptop');
    expect(minted.rawKey).toMatch(/^hdr_user_/);
    await orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me());
    expect(await memberRole(ben)).toBe('OWNER');
    const invite = await orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER' }, me());
    expect(invite.slug).toEqual(expect.any(String));
    expect(await requests()).toEqual([]);
  });
});

describe('#6560 (8) QLG = C: a person with no registered passkey is refused, nothing staged (deleteUser of oneself excepted, #9719)', () => {
  it.each([
    ['createUserApiKey', () => createUserApiKeyDoor(me(), 'x')],
    ['addOrgMember(OWNER)', () => orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me())],
    ['createUserInvitation(OWNER)', () => orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER' }, me())],
  ])('%s', async (_, door) => {
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${holger}`;
    expect((await refusal(door())).extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
    expect(await memberRole(ben)).toBeNull();
    expect(await db.userApiKey.count()).toBe(0);
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).toBeNull();
  });

  it('deleteUser of oneself (#9719, Holger 2026-12-31; cor:aut:020:03): deleted in the call, nothing staged', async () => {
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${holger}`;
    expect(await orgMutations.deleteUser(undefined, {}, person())).toBe(true);
    expect(await requests()).toEqual([]);
    expect((await db.user.findUnique({ where: { id: holger } }))?.deletedAt).not.toBeNull();
  });
});

describe('#6560 (9) unchanged doors', () => {
  it('updateOrgMember(role: ADMIN) and addOrgMember(role: READER) need no confirmation', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'READER' } });
    await orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'ADMIN' }, me());
    expect(await memberRole(ben)).toBe('ADMIN');
    const carol = (await db.user.create({ data: { email: `${generateId()}@q6560.test` } })).id;
    await orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: carol, role: 'READER' }, me());
    expect(await requests()).toEqual([]);
  });

  // #7240: driven through the real POST /oauth/token (oauth.ts, the code exchange), not by calling the mint. What it pins is
  // a boundary, not a rule of its own: the exchange stays outside the passkey check because that is #6560's scope and
  // hrn:node:hadronmemory.com:specs:cor:aut:040's Out of Scope (a passkey is never exchanged for a bearer token).
  it('the OAuth /token code exchange stays outside the passkey check (#6560 scope; cor:aut:040 Out of Scope)', async () => {
    const { default: express } = await import('express');
    const { createServer } = await import('node:http');
    const app = express(); mountOAuthRoutes(app);
    const server = createServer(app); await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const clientId = `dcr_${'c'.repeat(32)}`, redirect = 'https://client.example.com/callback', resource = 'https://hadron.example/mcp';
      await db.oAuthClient.create({ data: { clientId, clientName: 'CLI', redirectUris: [redirect] } });
      const rawCode = randomBytes(32).toString('hex'), verifier = randomBytes(32).toString('base64url');
      await db.authCode.create({ data: {
        codeHash: hash(rawCode), clientId, userId: holger, redirectUri: redirect,
        codeChallenge: createHash('sha256').update(verifier).digest('base64url'), resource: [resource], oauthScopes: ['mcp'],
        expiresAt: new Date(Date.now() + 600_000), createdBy: holger, signInId: null,
      } });
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: rawCode, client_id: clientId, redirect_uri: redirect,
          code_verifier: verifier, resource }).toString() });
      expect(res.status).toBe(200);
      expect((await res.json() as { access_token: string }).access_token).toMatch(/^hdr_user_/);
      expect(await db.userApiKey.count({ where: { userId: holger } })).toBe(1);
      expect(await requests()).toEqual([]);
    } finally { await new Promise<void>((r) => server.close(() => r())); }
  });

  it('updateOrgMember(role: OWNER) on someone already an owner grants nothing new and stages nothing', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'OWNER' } });
    await orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me());
    expect(await requests()).toEqual([]);
  });
});

describe('#6560 retention of ended requests', () => {
  it('deletes a completed or expired request once the retention has passed, and keeps a live one', async () => {
    const { sweepActConfirmationRequests } = await import('../jobs/sweepPasskeyCeremonies.js');
    const old = await staged(createUserApiKeyDoor(me(), 'old-open'));
    const done = await staged(createUserApiKeyDoor(me(), 'old-done'));
    const live = await staged(createUserApiKeyDoor(me(), 'live'));
    await db.$executeRaw`UPDATE act_confirmation_requests SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '31 days' WHERE id = ${old}`;
    await db.$executeRaw`UPDATE act_confirmation_requests SET state = 'completed', ended_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '31 days' WHERE id = ${done}`;
    expect(await sweepActConfirmationRequests(db)).toBe(2);
    expect(await requests()).toEqual([{ id: live, state: 'open' }]);
  });
});

describe('#7240 (BLIND AT0.14313.1.2 F8) each completion ceremony has its own challenge', () => {
  it('two proofs in one browser give two challenges; an assertion signed for ceremony A is refused on ceremony B', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const a = await proved(id), b = await proved(id);
    expect(b.challenge).not.toBe(a.challenge);
    const c = await ceremony();
    // A's assertion, presented with ceremony B and B's browser nonce: it no longer verifies, because B's challenge binds B.
    await expect(c.completeAct(db, { requestId: id, ceremonyId: b.ceremonyId, browserNonceHash: hash(b.nonce), credentialId: holgerKey.credentialId,
      assertion: holgerKey.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(a.challenge, 'base64url'), origin: ORIGIN, rpId: RP }) }))
      .rejects.toThrow('Confirmation refused.');
    expect(await db.userApiKey.count()).toBe(0);
    expect(await requests()).toEqual([{ id, state: 'open' }]);
    // B's own assertion still completes.
    await complete(id, b);
    expect(await db.userApiKey.count()).toBe(1);
  });
});

/** A completion as the page would put it in the context: a real assertion over `p`'s challenge, verified outside any transaction. */
async function completionFor(requestId: string, p: Proved, key = holgerKey) {
  const c = await db.passkeyCredential.findUniqueOrThrow({ where: { credentialId: new Uint8Array(key.credentialId) } });
  const challenge = Buffer.from(p.challenge, 'base64url');
  const { snapshot } = await verifyCeremonyAssertion({
    assertion: key.assert({ payload: Buffer.alloc(0), rawChallenge: challenge, origin: ORIGIN, rpId: RP }),
    credential: { passkeyId: c.id, ownerId: c.ownerId, credentialId: Buffer.from(c.credentialId), publicKey: Buffer.from(c.publicKey), counter: c.counter },
    expectedChallenge: challenge, rpId: RP, origins: [ORIGIN],
  });
  return { requestId, ceremonyId: p.ceremonyId, browserNonceHash: hash(p.nonce), verified: snapshot };
}

describe('#7240 (LOCAL AT0.14313.1.1 F2; SECURITY AT0.14313.1.5 F1-F3) each consumeConfirmation check, on its own', () => {
  it('the requester: Holger\'s completion in Ben\'s context is refused, and Ben gets no key', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const done = await completionFor(id, await proved(id));
    await expect(createUserApiKeyDoor({ ...me(ben), actConfirmation: done } as AuthRequest, 'laptop')).rejects.toThrow('Confirmation refused.');
    expect(await db.userApiKey.count()).toBe(0);
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });

  it('the passkey\'s owner: Ben\'s real assertion over Holger\'s completion ceremony, in Holger\'s context, is refused', async () => {
    // Pins the gate's two owner checks together (the request's requester against the verified passkey's owner, and against
    // the owner the ceremony decision returns): each backs the other, so only the pair's removal acts. completeAct refuses
    // this earlier on its own; the gate is driven directly, as a door would be.
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const bens = await completionFor(id, await proved(id), benKey);
    await expect(createUserApiKeyDoor({ ...me(), actConfirmation: bens } as AuthRequest, 'laptop')).rejects.toThrow('Confirmation refused.');
    expect(await db.userApiKey.count()).toBe(0);
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });

  it('the act: an API-key request completed through an OWNER-grant door is refused as a mismatch, not answered stale', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const done = await completionFor(id, await proved(id));
    const e = await refusal(orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, { ...me(), actConfirmation: done } as AuthRequest));
    expect(e.message).toBe('Confirmation refused.');
    expect(await memberRole(ben)).toBeNull();
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });

  it('the state: a completed request is refused as consumed even past its expiry (never answered expired), and nothing is minted again', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    await complete(id, await proved(id));
    // A fresh completion ceremony over the completed row's own challenge (the proof would answer "ended" and mint none).
    const c = await ceremony();
    await db.$executeRaw`UPDATE act_confirmation_requests SET expires_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE id = ${id}`;
    const [row] = await db.$queryRaw<Parameters<typeof c.actConfirmChallenge>[0][]>`SELECT * FROM act_confirmation_requests WHERE id = ${id}`;
    const ceremonyId = newCeremonyId(), challenge = c.actConfirmChallenge(row, ceremonyId), nonce = 'browser-nonce-completed';
    await db.$transaction((tx) => createCeremony(tx, { purpose: 'ACT_CONFIRM', browserNonceHash: hash(nonce), ttlSeconds: 600,
      challengeHash: createHash('sha256').update(challenge).digest('hex'), id: ceremonyId }));
    const e = await refusal(complete(id, { outcome: 'confirm', nonce, ceremonyId, challenge: challenge.toString('base64url') } as Proved));
    expect(e.message).toBe('Confirmation refused.');
    expect(await db.userApiKey.count()).toBe(1);
  });

  it('the staging sign-in: the gate itself refuses a completion once the sign-in the request was staged under has ended', async () => {
    // The door's own credential check refuses this first (withAuthorizedTx answers Forbidden), so the gate is called
    // directly, as the door would call it, to pin its own liveness read.
    const [pk] = await db.passkeyCredential.findMany({ where: { ownerId: holger } });
    const si = await db.$transaction((tx) => createSignIn(tx, { userId: holger, method: 'passkey', passkeyId: pk.id }));
    const id = await staged(createUserApiKeyDoor(me(holger, { signInId: si.id }), 'laptop'));
    const done = await completionFor(id, await proved(id));
    await db.$executeRaw`UPDATE sign_ins SET ended_at = (clock_timestamp() AT TIME ZONE 'UTC'), end_reason = 'signed_out' WHERE id = ${si.id}`;
    const { confirmActOrStage } = await import('../lib/actConfirmation/requests.js');
    await expect(db.$transaction((tx) => confirmActOrStage(tx, { ...me(holger, { signInId: si.id }), actConfirmation: done } as never, 'API_KEY_MINT',
      { door: 'createUserApiKey', label: 'laptop' }))).rejects.toThrow('Confirmation refused.');
    expect(await requests()).toEqual([{ id, state: 'open' }]);
  });
});

describe('#7240 (BLIND F13) the three missing cases', () => {
  it('updateOrgMember(role: OWNER) by a person with no registered passkey is refused PASSKEY_REGISTRATION_REQUIRED, nothing staged', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
    await db.$executeRaw`UPDATE passkey_credentials SET revoked_at = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') WHERE owner_id = ${holger}`;
    const e = await refusal(orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    expect(e.extensions).toEqual({ code: 'PASSKEY_REGISTRATION_REQUIRED' });
    expect(await requests()).toEqual([]);
    expect(await memberRole(ben)).toBe('ADMIN');
  });

  it('two concurrent completions of one request: exactly one acts', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    const p = await proved(id);
    const outcomes = await Promise.allSettled([complete(id, p), complete(id, p)]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await db.userApiKey.count()).toBe(1);
    expect(await requests()).toEqual([{ id, state: 'completed' }]);
  });

  it('deleteUser of someone else by a non-admin is refused FORBIDDEN, before any staging', async () => {
    const e = await refusal(orgMutations.deleteUser(undefined, { userRef: ben, reason: 'not mine to delete' }, person()));
    expect(e.extensions).toMatchObject({ code: 'FORBIDDEN' });
    expect(e.extensions.requestId).toBeUndefined();
    expect(await requests()).toEqual([]);
    expect((await db.user.findUnique({ where: { id: ben } }))?.deletedAt).toBeNull();
  });
});

describe('#7240 (UX AT0.14313.1.12 F7, F8) what the page is told before the approval', () => {
  it('an OWNER grant says what an OWNER can do (cor:dmo:040:03), before the change', async () => {
    const id = await staged(orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, me()));
    const { OWNER_NOTE } = await ceremony();
    expect((await proved(id)).summary).toMatchObject({ note: OWNER_NOTE });
    expect(OWNER_NOTE).toBe('An OWNER can give the owner role, and demote or remove an owner, as long as one owner remains. Only owners and platform admins can do that; an organization admin cannot.');
    const invite = await staged(orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER', email: 'x@q6560.test' }, me()));
    expect((await proved(invite)).summary).toMatchObject({ note: OWNER_NOTE });
  });

  it('deleting one\'s own account says the person is signed out everywhere and their keys stop working; it never says the data is erased', async () => {
    await db.orgMember.deleteMany({ where: { organizationId: orgId } });
    const id = await staged(orgMutations.deleteUser(undefined, {}, person()));
    const p = await proved(id);
    expect(p.summary).toMatchObject({ note: 'You will be signed out everywhere, and your API keys will stop working.' });
    expect(p.summary.done).toMatch(/^Your account \(@holger-.*\) was deleted\. You are signed out everywhere\.$/);
    // the page's own lines only: the random handle in `done` can spell "data" or "eras" by chance
    expect([p.summary.change, p.summary.done, p.summary.note].join('\n')).not.toMatch(/eras|data/i);
  });

  it('an API key mint carries no note', async () => {
    const id = await staged(createUserApiKeyDoor(me(), 'laptop'));
    expect((await proved(id)).summary).toMatchObject({ note: null });
  });
});
