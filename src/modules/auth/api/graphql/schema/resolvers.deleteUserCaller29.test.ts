/**
 * hadron-internal#29 (hrn:node:hadronmemory.com:specs:cor:aut:020:03; Holger's QXD = A, 2026-12-23): `deleteUser` is
 * called only by a person on a fresh interactive sign-in, on the self path and on the admin-names-another path alike.
 * The caller must be the portal person (`portalHumanUserId`: a sign-in JWT on /graphql with no API key, App, session or
 * impersonation) and a person as themselves, and the sign-in the request carries must be no more than ten minutes old
 * by the database clock (hrn:node:hadronmemory.com:specs:cor:aut:040:09's window). Any other caller is refused
 * REFUSAL before the blank-ref check, target resolution, SOLE_ORG_OWNER and staging, and its account is untouched.
 * With the passkey switches on, a person who passes still gets the passkey confirmation, second.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { mintUserApiKey } from '../../../middleware/auth.js';
import { credentialContextOf } from '../../../test/credentialContext.js';
import { bearerRequest, portalPersonCtx } from '../../../test/portalPerson.js';
import { insertSoftPasskey, softPasskey } from '../../../test/softPasskey.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { requireFreshPortalPerson } from '../../../lib/auth/freshPortalSignIn.js';
import { orgMutations } from './resolvers.mutation.org.js';

const REFUSAL = 'FRESH_SIGN_IN_REQUIRED';
const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const MINUTE = 60_000;

type Refusal = Error & { extensions: Record<string, unknown> };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => ((e as Refusal).extensions?.code as string) ?? String(e));
const deleteUser = (ctx: Partial<AuthRequest>, args: { userRef?: string | null; reason?: string | null } = {}) =>
  orgMutations.deleteUser(undefined, args, { db, ...ctx } as AuthRequest);

let seq = 0;
async function makeUser(roles: ('ADMIN' | 'OWNER' | 'READER')[] = ['READER']) {
  seq += 1;
  const tag = `${generateId().slice(0, 8).toLowerCase()}-${seq}`;
  return db.user.create({ data: { id: generateId(), handle: `i29-${tag}`, email: `i29-${tag}@example.com`, roles } });
}
const isLive = async (id: string) => (await db.user.count({ where: { id, deletedAt: null } })) === 1;
const staged = () => db.$queryRaw<Array<{ id: string }>>`SELECT id FROM act_confirmation_requests`;
const key = async (userId: string, input: { issuedVia?: string; oauthScopes?: ('mcp' | 'account')[]; mintedByKeyId?: string } = {}) =>
  mintUserApiKey(db, { userId, label: 'i29', createdBy: userId, issuedVia: input.issuedVia ?? 'portal', ...input });
const keyCtx = async (rawKey: string) => credentialContextOf(bearerRequest(rawKey), db);
const without = <T extends object>(o: T, k: keyof T) => { const c = { ...o }; delete c[k]; return c; };

/** Every caller the door refuses, each built for the user `id` (a real credential where the credential step makes one). */
const REFUSED: Array<[string, (id: string) => Promise<Partial<AuthRequest>>]> = [
  ['a personal API key', async (id) => keyCtx((await key(id)).rawKey)],
  ['an OAuth-issued key', async (id) => keyCtx((await key(id, { issuedVia: 'oauth:i29-client', oauthScopes: ['mcp', 'account'] })).rawKey)],
  ['a key minted by another key (an agent token)', async (id) => keyCtx((await key(id, { mintedByKeyId: (await key(id)).userApiKey.id })).rawKey)],
  ['a fresh sign-in JWT outside the portal (no portalHumanUserId)', async (id) => without(await portalPersonCtx(db, id), 'portalHumanUserId')],
  ['a sign-in JWT with no login evidence', async (id) => portalPersonCtx(db, id, { login: false })],
  ['a sign-in eleven minutes old', async (id) => portalPersonCtx(db, id, { ageMs: 11 * MINUTE })],
  ['a sign-in dated in the future', async (id) => portalPersonCtx(db, id, { ageMs: -5 * MINUTE })],
  ['a sign-in whose time is not a number', async (id) => ({ userId: id, roles: [], signInCredential: true, portalHumanUserId: id, login: { at: 'now', method: 'github' } } as never)],
  ['a sign-in by a method no login callback writes', async (id) => ({ userId: id, roles: [], signInCredential: true, portalHumanUserId: id, login: { at: Date.now() - MINUTE, method: 'dev' } } as never)],
  ['a fresh sign-in bound to a session', async (id) => ({ ...(await portalPersonCtx(db, id)), sessionId: 'i29-session' })],
  ['a worker session credential', async (id) => ({ userId: id, roles: [], sessionId: 'i29-wsc', workerCredential: { id: 'c', sessionId: 'i29-wsc', workerId: 'w' } } as never)],
  ['an impersonation', async (id) => ({ ...(await portalPersonCtx(db, id)), impersonation: { sessionId: 'imp', actorUserId: 'admin', orgId: 'org', expiresAt: new Date(Date.now() + 3600_000) } } as never)],
  ['a run principal', async (id) => ({ ...(await portalPersonCtx(db, id)), clientId: 'run:i29' })],
  ['a fresh sign-in with an App selected', async (id) => ({ ...(await portalPersonCtx(db, id)), appId: 'i29-app' } as never)],
];

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
  await cleanDb(db);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('internal#29: deleteUser refuses every caller but a person on a fresh portal sign-in', () => {
  it.each(REFUSED)('self path, %s: refused, account intact', async (_label, build) => {
    const me = await makeUser();
    expect(await codeOf(deleteUser(await build(me.id)))).toBe(REFUSAL);
    expect(await isLive(me.id)).toBe(true);
  });

  it.each(REFUSED)('admin names another, %s: refused, both accounts intact', async (_label, build) => {
    const admin = await makeUser(['ADMIN']);
    const target = await makeUser();
    expect(await codeOf(deleteUser(await build(admin.id), { userRef: target.id, reason: 'i29 admin path' }))).toBe(REFUSAL);
    expect(await isLive(target.id)).toBe(true);
    expect(await isLive(admin.id)).toBe(true);
  });
});

describe('internal#29: the refusal is the first gate', () => {
  it('before the blank-ref check', async () => {
    const me = await makeUser();
    expect(await codeOf(deleteUser(await keyCtx((await key(me.id)).rawKey), { userRef: ' ' }))).toBe(REFUSAL);
  });

  it('before target resolution: an unknown ref from an admin key is the same refusal', async () => {
    const admin = await makeUser(['ADMIN']);
    expect(await codeOf(deleteUser(await keyCtx((await key(admin.id)).rawKey), { userRef: 'no-such-user', reason: 'r' }))).toBe(REFUSAL);
  });

  it('before SOLE_ORG_OWNER', async () => {
    const me = await makeUser();
    const other = await makeUser();
    const org = await db.organization.create({ data: { id: generateId(), name: 'I29', urn: `i29-${generateId().slice(0, 8).toLowerCase()}` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: me.id, role: 'OWNER' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: other.id, role: 'READER' } });
    expect(await codeOf(deleteUser(await keyCtx((await key(me.id)).rawKey)))).toBe(REFUSAL);
    expect(await codeOf(deleteUser(await portalPersonCtx(db, me.id)))).toBe('SOLE_ORG_OWNER'); // control: a person reaches it
  });

  it('switches on: before staging; a personal API key stages nothing', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
    const me = await makeUser();
    await insertSoftPasskey(db, me.id, softPasskey(), { rpId: RP });
    expect(await codeOf(deleteUser(await keyCtx((await key(me.id)).rawKey)))).toBe(REFUSAL);
    expect(await staged()).toEqual([]);
    expect(await isLive(me.id)).toBe(true);
  });
});

describe('internal#29 controls: a person on a fresh portal sign-in', () => {
  it('switches off: deletes their own account (a fresh interactive sign-in alone suffices)', async () => {
    const me = await makeUser();
    expect(await deleteUser(await portalPersonCtx(db, me.id))).toBe(true);
    expect(await isLive(me.id)).toBe(false);
  });

  it('switches off: an email sign-in nine minutes old deletes too', async () => {
    const me = await makeUser();
    expect(await deleteUser(await portalPersonCtx(db, me.id, { ageMs: 9 * MINUTE, method: 'email' }))).toBe(true);
    expect(await isLive(me.id)).toBe(false);
  });

  it('switches off: a platform admin deletes another account with a reason', async () => {
    const admin = await makeUser(['ADMIN']);
    const target = await makeUser();
    expect(await deleteUser(await portalPersonCtx(db, admin.id), { userRef: target.id, reason: 'i29 control' })).toBe(true);
    expect(await isLive(target.id)).toBe(false);
  });

  it('switches on: the passkey confirmation follows, second', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
    const me = await makeUser();
    await insertSoftPasskey(db, me.id, softPasskey(), { rpId: RP });
    expect(await codeOf(deleteUser(await portalPersonCtx(db, me.id)))).toBe('PASSKEY_CONFIRMATION_REQUIRED');
    expect(await staged()).toHaveLength(1);
    expect(await isLive(me.id)).toBe(true);
  });
});

describe('internal#29: a passkey completion is judged on its staged credential, not on a sign-in', () => {
  // completeAct builds the completion context from the request: the requester, the staged credential, the verified
  // assertion, and no JWT. The credential kinds are the only gate there, so each is pinned on that shape directly.
  const completion = { requestId: 'r', ceremonyId: 'c', browserNonceHash: 'h', verified: {} } as never;
  it.each([
    ['an API key', { apiKeyId: 'k' }],
    ['an App key', { appKeyId: 'ak' }],
    ['an App', { appId: 'a' }],
    ['a session', { sessionId: 's' }],
    ['an impersonation', { impersonation: { sessionId: 'imp', actorUserId: 'x', orgId: 'o', expiresAt: new Date(Date.now() + 60_000) } }],
  ])('%s: refused', async (_label, extra) => {
    const me = await makeUser();
    const e = await requireFreshPortalPerson({ db, userId: me.id, actConfirmation: completion, ...extra } as never).catch((x) => x as Refusal);
    expect((e as Refusal).extensions?.code).toBe(REFUSAL);
  });

  it('the person with no credential beyond the completion passes (control)', async () => {
    const me = await makeUser();
    expect(await requireFreshPortalPerson({ db, userId: me.id, actConfirmation: completion } as never)).toBe(me.id);
  });
});
