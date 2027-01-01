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
import { requireFreshPortalPerson, freshSignInRequired, type FreshPortalSignInContext } from '../../../lib/auth/freshPortalSignIn.js';
import { requirePersonAsThemselves, type PersonGateContext } from '../../../lib/auth/personAsThemselves.js';
import { approveUserMergeConsent } from '../../../lib/userMergeConsent.js';
import { requestActorStorage, runAsActor } from '../../../../../shared/lib/requestActor.js';
import { orgMutations } from './resolvers.mutation.org.js';

const REFUSAL = 'FRESH_SIGN_IN_REQUIRED';
const RP = 'localhost', ORIGIN = 'http://localhost:4000';
const MINUTE = 60_000;

type Refusal = Error & { extensions: Record<string, unknown> };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => ((e as Refusal).extensions?.code as string) ?? String(e));
const deleteUser = (ctx: Ctx, args: { userRef?: string | null; reason?: string | null } = {}) =>
  orgMutations.deleteUser(undefined, args, { db, ...ctx } as AuthRequest);

/** A request context the door judges. The few shapes the type forbids (a login time that is not a number, a worker credential
 *  with no session row) are built on purpose, through `malformed`; every other context is typed. */
type Ctx = Partial<AuthRequest>;
const malformed = (c: object): Ctx => c as unknown as Ctx;
/** The person gate's own slice of a context, with the real database. */
const personGate = (c: Partial<PersonGateContext>): PersonGateContext => ({ db, ...c });
const freshGate = (c: Partial<FreshPortalSignInContext>): FreshPortalSignInContext => ({ db, ...c });
const WORKER_CREDENTIAL = { id: 'c', sessionId: 'i29-wsc', workerId: 'w' } as const;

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

/** A worker held by `holderId`, with a live session row bound to it (a `sessions` row with a `workerId`). */
async function workerSessionRow(holderId: string) {
  const tag = generateId().slice(0, 8).toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: `I246 Org ${tag}`, urn: `i246-${tag}.test` } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'I246 App', urn: `i246-${tag}.test:app` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'I246 Agent', urn: `i246-${tag}.test:agent` } });
  const worker = await db.worker.create({ data: { appId: app.id, agentId: agent.id, name: 'I246 Worker', slug: `i246-${tag}`, heldByUserId: holderId, signature: '', trailer: '' } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holderId, tool: 'vitest' } });
  return { agent, worker, session };
}

/** Every caller the door refuses, each built for the user `id` (a real credential where the credential step makes one). */
const REFUSED: Array<[string, (id: string) => Promise<Ctx>]> = [
  ['a personal API key', async (id) => keyCtx((await key(id)).rawKey)],
  ['an OAuth-issued key', async (id) => keyCtx((await key(id, { issuedVia: 'oauth:i29-client', oauthScopes: ['mcp', 'account'] })).rawKey)],
  ['a key minted by another key (an agent token)', async (id) => keyCtx((await key(id, { mintedByKeyId: (await key(id)).userApiKey.id })).rawKey)],
  ['a fresh sign-in JWT outside the portal (no portalHumanUserId)', async (id) => without(await portalPersonCtx(db, id), 'portalHumanUserId')],
  ['a sign-in JWT with no login evidence', async (id) => portalPersonCtx(db, id, { login: false })],
  ['a sign-in eleven minutes old', async (id) => portalPersonCtx(db, id, { ageMs: 11 * MINUTE })],
  ['a sign-in dated in the future', async (id) => portalPersonCtx(db, id, { ageMs: -5 * MINUTE })],
  ['a sign-in whose time is not a number', async (id) => malformed({ userId: id, roles: [], signInCredential: true, portalHumanUserId: id, login: { at: 'now', method: 'github' } })],
  ['a sign-in by a method no login callback writes', async (id) => malformed({ userId: id, roles: [], signInCredential: true, portalHumanUserId: id, login: { at: Date.now() - MINUTE, method: 'dev' } })],
  ['a fresh sign-in bound to a session', async (id) => ({ ...(await portalPersonCtx(db, id)), sessionId: 'i29-session' })],
  ['a worker session credential', async (id) => ({ userId: id, roles: [], sessionId: 'i29-wsc', workerCredential: WORKER_CREDENTIAL })],
  // The first carries no `sessionId`, so the door's own first line does not catch it: the person gate does. The second sets one,
  // so the first line refuses it; the person gate's own row read is pinned directly, below.
  ['a worker credential with no session id', async (id) => ({ ...(await portalPersonCtx(db, id)), workerCredential: WORKER_CREDENTIAL })],
  ['a fresh sign-in whose session row is a worker\'s', async (id) => ({ ...(await portalPersonCtx(db, id)), sessionId: (await workerSessionRow(id)).session.id })],
  ['an impersonation', async (id) => ({ ...(await portalPersonCtx(db, id)), impersonation: { sessionId: 'imp', actorUserId: 'admin', orgId: 'org', expiresAt: new Date(Date.now() + 3600_000) } })],
  ['a run principal', async (id) => ({ ...(await portalPersonCtx(db, id)), clientId: 'run:i29' })],
  ['a fresh sign-in with an App selected', async (id) => ({ ...(await portalPersonCtx(db, id)), appId: 'i29-app' })],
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

// The worker shapes the person gate reads from the request's published actor, not from the context.
describe('hadron-internal#246: a worker acting through the published actor is refused, self path and admin path', () => {
  const SHAPES: Array<[string, (id: string, call: () => Promise<unknown>) => Promise<unknown>]> = [
    ['a bound MCP worker', async (id, call) => { const w = await workerSessionRow(id); return runAsActor({ workerId: w.worker.id, agentId: w.agent.id }, call); }],
    ['an ambiguous MCP actor', (_id, call) => requestActorStorage.run({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] }, call)],
  ];
  it.each(SHAPES)('self path, %s: refused, account intact', async (_label, shape) => {
    const me = await makeUser();
    const ctx = await portalPersonCtx(db, me.id);
    expect(await codeOf(shape(me.id, () => deleteUser(ctx) as Promise<unknown>) as Promise<unknown>)).toBe(REFUSAL);
    expect(await isLive(me.id)).toBe(true);
  });
  it.each(SHAPES)('admin names another, %s: refused, both accounts intact', async (_label, shape) => {
    const admin = await makeUser(['ADMIN']);
    const target = await makeUser();
    const ctx = await portalPersonCtx(db, admin.id);
    expect(await codeOf(shape(admin.id, () => deleteUser(ctx, { userRef: target.id, reason: 'i246 admin path' }) as Promise<unknown>) as Promise<unknown>)).toBe(REFUSAL);
    expect(await isLive(target.id)).toBe(true);
    expect(await isLive(admin.id)).toBe(true);
  });
});

describe('hadron-internal#246: the person gate reads the session row itself', () => {
  // The door refuses any `sessionId` on its first line, so a worker's session row never reaches the person gate through
  // it. The gate is pinned on its own: a context with only a session id, whose row belongs to a worker.
  it('a session row with a worker is refused; a row with none is not', async () => {
    const me = await makeUser();
    const { session } = await workerSessionRow(me.id);
    const plain = await db.session.create({ data: { id: generateId(), userId: me.id, tool: 'vitest' } });
    expect(await codeOf(requirePersonAsThemselves(personGate({ userId: me.id, sessionId: session.id }), freshSignInRequired))).toBe(REFUSAL);
    expect(await requirePersonAsThemselves(personGate({ userId: me.id, sessionId: plain.id }), freshSignInRequired)).toBe(me.id);
  });

  // The row is judged by its worker alone, never by whose it is, and a missing row is not a worker.
  it('a session id with no row is not a worker session', async () => {
    const me = await makeUser();
    expect(await requirePersonAsThemselves(personGate({ userId: me.id, sessionId: generateId() }), freshSignInRequired)).toBe(me.id);
  });

  it('a worker\'s session row that belongs to another user is refused; another user\'s plain row is not', async () => {
    const me = await makeUser();
    const other = await makeUser();
    const { session: workers } = await workerSessionRow(other.id);
    const plain = await db.session.create({ data: { id: generateId(), userId: other.id, tool: 'vitest' } });
    expect(await codeOf(requirePersonAsThemselves(personGate({ userId: me.id, sessionId: workers.id }), freshSignInRequired))).toBe(REFUSAL);
    expect(await requirePersonAsThemselves(personGate({ userId: me.id, sessionId: plain.id }), freshSignInRequired)).toBe(me.id);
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

  it('switches off: a sign-in one second inside the ten minutes (9:59) deletes', async () => {
    const me = await makeUser();
    expect(await deleteUser(await portalPersonCtx(db, me.id, { ageMs: 10 * MINUTE - 1_000 }))).toBe(true);
    expect(await isLive(me.id)).toBe(false);
  });

  it('a sign-in one second past the ten minutes (10:01) is refused, account intact', async () => {
    const me = await makeUser();
    expect(await codeOf(deleteUser(await portalPersonCtx(db, me.id, { ageMs: 10 * MINUTE + 1_000 })))).toBe(REFUSAL);
    expect(await isLive(me.id)).toBe(true);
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

  it('switches on, #9719: a person with no passkey deletes their own account on the fresh sign-in alone, nothing staged', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
    const me = await makeUser();
    expect(await deleteUser(await portalPersonCtx(db, me.id))).toBe(true);
    expect(await staged()).toEqual([]);
    expect(await isLive(me.id)).toBe(false);
  });

  it('switches on, #9719: with no passkey, a sign-in past the ten minutes and an API key are still refused', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
    const me = await makeUser();
    expect(await codeOf(deleteUser(await portalPersonCtx(db, me.id, { ageMs: 10 * MINUTE + 1_000 })))).toBe(REFUSAL);
    expect(await codeOf(deleteUser(await keyCtx((await key(me.id)).rawKey)))).toBe(REFUSAL);
    expect(await staged()).toEqual([]);
    expect(await isLive(me.id)).toBe(true);
  });
});

describe('internal#29: a passkey completion is judged on its staged credential, not on a sign-in', () => {
  // completeAct builds the completion context from the request: the requester, the staged credential, the verified
  // assertion, and no JWT. The credential kinds are the only gate there, so each is pinned on that shape directly.
  const completion = { requestId: 'r', ceremonyId: 'c', browserNonceHash: 'h', verified: {} } as unknown as FreshPortalSignInContext['actConfirmation'];
  it.each([
    ['an API key', { apiKeyId: 'k' }],
    ['an App key', { appKeyId: 'ak' }],
    ['an App', { appId: 'a' }],
    ['a session', { sessionId: 's' }],
    ['an impersonation', { impersonation: { sessionId: 'imp', actorUserId: 'x', orgId: 'o', expiresAt: new Date(Date.now() + 60_000) } }],
    ['a worker credential', { workerCredential: { id: 'c', sessionId: 'i246-s', workerId: 'w' } }],
    ['a run principal', { clientId: 'run:i246' }],
  ])('%s: refused', async (_label, extra) => {
    const me = await makeUser();
    const e = await requireFreshPortalPerson(freshGate({ userId: me.id, actConfirmation: completion, ...extra })).catch((x) => x as Refusal);
    expect((e as Refusal).extensions?.code).toBe(REFUSAL);
  });

  it('a bound MCP worker is refused on a completion too', async () => {
    const me = await makeUser();
    const w = await workerSessionRow(me.id);
    const e = await runAsActor({ workerId: w.worker.id, agentId: w.agent.id }, () => requireFreshPortalPerson(freshGate({ userId: me.id, actConfirmation: completion }))).catch((x) => x as Refusal);
    expect((e as Refusal).extensions?.code).toBe(REFUSAL);
  });

  it('an ambiguous MCP actor is refused on a completion too', async () => {
    const me = await makeUser();
    const e = await requestActorStorage.run({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] },
      () => requireFreshPortalPerson(freshGate({ userId: me.id, actConfirmation: completion }))).catch((x) => x as Refusal);
    expect((e as Refusal).extensions?.code).toBe(REFUSAL);
  });

  it('the person with no credential beyond the completion passes (control)', async () => {
    const me = await makeUser();
    expect(await requireFreshPortalPerson(freshGate({ userId: me.id, actConfirmation: completion }))).toBe(me.id);
  });
});

// The merge approval reads the same person gate (amalit-server#8299): a worker or an ambiguous actor is refused FORBIDDEN, before
// the proof is read, so the answer is the same for a proof that exists and one that does not.
describe('hadron-internal#246: the merge approval refuses a worker and an ambiguous actor', () => {
  const mergeCtx = (userId: string) => ({ db, userId, roles: [], workerCredential: null, login: { at: Date.now(), method: 'github' } }) as AuthRequest;
  const SHAPES: Array<[string, (id: string, call: () => Promise<unknown>) => Promise<unknown>]> = [
    ['a bound MCP worker', async (id, call) => { const w = await workerSessionRow(id); return runAsActor({ workerId: w.worker.id, agentId: w.agent.id }, call); }],
    ['an ambiguous MCP actor', (_id, call) => requestActorStorage.run({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] }, call)],
  ];
  it.each(SHAPES)('%s: FORBIDDEN, and a person is not', async (_label, shape) => {
    const me = await makeUser();
    const other = await makeUser();
    expect(await codeOf(shape(me.id, () => approveUserMergeConsent(mergeCtx(me.id), 'no-such-proof', me.id, other.id)))).toBe('FORBIDDEN');
    // control: the same call by a person reaches the proof and is denied for that, not for who is calling
    expect(await codeOf(approveUserMergeConsent(mergeCtx(me.id), 'no-such-proof', me.id, other.id))).toBe('MERGE_CONSENT_REQUIRED');
  });
});
