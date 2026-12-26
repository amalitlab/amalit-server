/**
 * hadron-internal#248 (cor:acl:140:05): a `secret.reveal` grant held by a person names a person who takes part in the secret's App
 * (the predicate issueSecretReadClient uses for its person holder, `appMember`), at the create door and at every signing door.
 * A person who does not take part, a missing one and a deleted one get the one GRANT_HOLDER_NOT_ALLOWED answer with the same text.
 * Rows already pending or signed are not changed by the rule: only signing a pending one is judged again.
 *
 * Org-owned App: Mia (ADMIN) manages it; Max is a CONTRIBUTOR of its organization; Kai is in no organization of the App but an
 * AppMember; Ola and Jo are users of another organization. Real resolvers, software passkeys.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { runAsActor } from '../../shared/lib/requestActor.js';
import { upsertPlatformActions } from '../../modules/platform/lib/grants/actions.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { insertSoftPasskey, softPasskey } from '../../modules/auth/test/softPasskey.js';
import { UNSIGNABLE_REASON, openGrantProofCeremony, proveForGrantSigning, currentGrantSigningChallenge, completeGrantSigning } from '../../modules/platform/lib/signing/grantCeremony.js';
import { openSecretRevealCeremony, revealForPasskeyPerson } from '../../modules/platform/lib/secrets/personReveal.js';
import { createGrantSelectionInTransaction } from '../../modules/platform/lib/signing/grantSelectionRequests.js';
import { openGrantSelectionProofCeremony, proveForGrantSelectionSigning, currentGrantSelectionSigningChallenge, completeGrantSelectionSigning } from '../../modules/platform/lib/signing/grantSelectionCeremony.js';
import { withGrantsTriggerOff } from '../../modules/platform/test/secretAutoDeleteTrigger.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const ORIGIN = 'https://sign.example.test', RP = 'example.test';
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const code = (e: any) => e?.extensions?.code ?? e?.code ?? String(e);
const outcome = (p: Promise<unknown>) => p.then(() => 'OK', (e) => code(e));

type Person = { id: string; key: ReturnType<typeof softPasskey>; counter: number };
let orgId: string, appId: string, agentId: string, workerId: string, otherWorkerId: string, sessionId: string, secretId: string;
let mia: Person, dan: Person, max: Person, kai: Person, ola: Person, jo: Person;

const ctx = (userId: string): Context => ({ db, userId, roles: [] }) as unknown as Context;
const wctx = (): Context => ({ db, userId: dan.id, sessionId, roles: [] }) as unknown as Context;
const asWorker = <T>(p: () => Promise<T>) => runAsActor({ workerId, agentId: null }, p);
const input = (holderKind: string, holderRef: string, action = 'secret.reveal', values: unknown = { secret: secretId, 'auto-delete': 'keep' }) =>
  ({ holderKind, holderRef, action, values, maxUses: 5, reason: 'pin' });
const byWorker = (i: ReturnType<typeof input>) => asWorker(() => M.createGrant({}, { input: i }, wctx()) as Promise<{ id: string }>);
const byManager = (i: ReturnType<typeof input>) => M.createGrant({}, { input: { ...i, appRef: appId } }, ctx(mia.id)) as Promise<{ id: string }>;
const grantCount = () => db.grant.count();
/** The grant was written PENDING: the row exists and carries no signature. */
const pending = async (id: string) => expect(await db.grant.findUnique({ where: { id }, select: { signatureId: true, activatedAt: true } })).toEqual({ signatureId: null, activatedAt: null });

beforeEach(async () => {
  vi.stubEnv('SECRET_ROOT_KEY', '22'.repeat(32));
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  await upsertPlatformActions(db);
  const tag = generateId().slice(-8).toLowerCase();
  const org = await db.organization.create({ data: { name: `o-${tag}`, urn: `o-${tag}.test` } });
  const other = await db.organization.create({ data: { name: `x-${tag}`, urn: `x-${tag}.test` } });
  orgId = org.id;
  const person = async (name: string, inOrg: string, role: string): Promise<Person> => {
    const u = await db.user.create({ data: { handle: `${name}-${tag}` } });
    await db.orgMember.create({ data: { organizationId: inOrg, userId: u.id, role } as never });
    const key = softPasskey();
    await insertSoftPasskey(db, u.id, key, { rpId: RP });
    return { id: u.id, key, counter: 0 };
  };
  mia = await person('mia', org.id, 'ADMIN');
  dan = await person('dan', org.id, 'CONTRIBUTOR');
  max = await person('max', org.id, 'CONTRIBUTOR');
  kai = await person('kai', other.id, 'CONTRIBUTOR'); // of another organization; an AppMember below
  ola = await person('ola', other.id, 'ADMIN');
  jo = await person('jo', other.id, 'CONTRIBUTOR');
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'app', urn: `${org.urn}:app` } })).id;
  await db.appMember.create({ data: { appId, userId: kai.id, role: 'member' } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'agent', urn: `${org.urn}:agent` } })).id;
  await db.appAgent.create({ data: { appId, agentId } }); // installed here, so its role agent may hold a grant
  const worker = async (slug: string) => (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: slug, slug } })).id;
  workerId = await worker('w1');
  otherWorkerId = await worker('w2');
  sessionId = (await db.session.create({ data: { id: generateId(), appId, workerId, agentId } as never })).id;
  secretId = (await M.createSecret({}, { ownerType: 'app', ownerRef: appId, name: 'tok', kind: 'generic', value: 'CANARY' }, ctx(mia.id))).id;
});
afterEach(() => vi.unstubAllEnvs());

/** Mia signs the grant with her passkey; the read client it mints, or null. */
const signAsManager = (grantId: string) => signAs(mia, grantId);
async function signAs(mia: Person, grantId: string): Promise<string | null> {
  const req = await M.requestGrantSignature({}, { grantRef: grantId }, ctx(mia.id));
  const n = hash(generateId());
  const open = await openGrantProofCeremony(db, { requestId: req.id, browserNonceHash: n });
  const assert = (challenge: string) => mia.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter: ++mia.counter });
  const proved: any = await proveForGrantSigning(db, { requestId: req.id, ceremonyId: open.ceremonyId, browserNonceHash: n, credentialId: mia.key.credentialId, assertion: assert(open.challenge), rpId: RP, origins: [ORIGIN] });
  if (proved.outcome !== 'open' || !proved.canSign) throw new Error(`fixture: signing refused ${JSON.stringify(proved)}`);
  const nonce = hash(proved.sessionNonce);
  const ch = await currentGrantSigningChallenge(db, { requestId: req.id, browserNonceHash: nonce, rpId: RP });
  await completeGrantSigning(db, { requestId: req.id, ceremonyId: ch.ceremonyId, browserNonceHash: nonce, credentialId: mia.key.credentialId, assertion: assert(ch.challenge) });
  return (await db.secretReadClient.findUnique({ where: { grantId } }))?.id ?? null;
}

/** The holder stops taking part in the App after the grant was asked for: the organization membership ends. */
const leaveOrg = (p: Person) => db.orgMember.updateMany({ where: { organizationId: orgId, userId: p.id }, data: { deletedAt: new Date() } });
/** ... or the person's App membership row is removed. */
const leaveApp = (p: Person) => db.appMember.deleteMany({ where: { appId, userId: p.id } });

/** Mia's proof on the one-grant signing page: the view, whether she can sign, and the signing ceremony when she can. */
async function proveOne(grantId: string) {
  const req = await M.requestGrantSignature({}, { grantRef: grantId }, ctx(mia.id));
  const n = hash(generateId());
  const open = await openGrantProofCeremony(db, { requestId: req.id, browserNonceHash: n });
  const assert = (challenge: string) => mia.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter: ++mia.counter });
  const proved: any = await proveForGrantSigning(db, { requestId: req.id, ceremonyId: open.ceremonyId, browserNonceHash: n, credentialId: mia.key.credentialId, assertion: assert(open.challenge), rpId: RP, origins: [ORIGIN] });
  const complete = async () => {
    const nonce = hash(proved.sessionNonce);
    const ch = await currentGrantSigningChallenge(db, { requestId: req.id, browserNonceHash: nonce, rpId: RP });
    await completeGrantSigning(db, { requestId: req.id, ceremonyId: ch.ceremonyId, browserNonceHash: nonce, credentialId: mia.key.credentialId, assertion: assert(ch.challenge) });
  };
  return { proved, complete };
}

/** Mia's proof on a selection page for `grantIds`, and its completion over the items she was offered. */
async function proveSelection(grantIds: string[]) {
  const sel = await db.$transaction((tx) => createGrantSelectionInTransaction(tx, grantIds, { appId, requester: { userId: mia.id, appId: null, workerId: null, sessionId: null } }));
  const n = hash(generateId());
  const open = await openGrantSelectionProofCeremony(db, { selectionId: sel.id, browserNonceHash: n });
  const assert = (challenge: string) => mia.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter: ++mia.counter });
  const proved: any = await proveForGrantSelectionSigning(db, { selectionId: sel.id, ceremonyId: open.ceremonyId, browserNonceHash: n, credentialId: mia.key.credentialId, assertion: assert(open.challenge), rpId: RP, origins: [ORIGIN] });
  const complete = async () => {
    const nonce = hash(proved.sessionNonce);
    const ch = await currentGrantSelectionSigningChallenge(db, { selectionId: sel.id, grantIds: proved.offered, browserNonceHash: nonce, rpId: RP });
    return completeGrantSelectionSigning(db, { selectionId: sel.id, ceremonyId: ch.ceremonyId, grantIds: proved.offered, browserNonceHash: nonce, credentialId: mia.key.credentialId, assertion: assert(ch.challenge) });
  };
  return { proved, complete };
}

/** Nothing was signed: no signature, still pending, no read client. */
async function unsigned(grantId: string) {
  expect(await db.grant.findUnique({ where: { id: grantId }, select: { signatureId: true, activatedAt: true } })).toEqual({ signatureId: null, activatedAt: null });
  expect(await db.grantSignature.count({ where: { grantId } })).toBe(0);
  expect(await db.secretReadClient.count({ where: { grantId } })).toBe(0);
}

/** The person reads the secret through their read client on the passkey page. */
async function readAs(p: Person, clientId: string) {
  const n = hash(generateId());
  const open = await openSecretRevealCeremony(db, { clientId, browserNonceHash: n });
  const assertion = p.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(open.challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter: ++p.counter });
  return revealForPasskeyPerson(db, { clientId, ceremonyId: open.ceremonyId, browserNonceHash: n, credentialId: p.key.credentialId, assertion, rpId: RP, origins: [ORIGIN] });
}


/** What a refusal says: its code and its text. */
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => ({ code: code(e), message: e.message as string }));
/** Nothing was signed: no signature, still pending, no read client. */
const stillPending = unsigned;

describe('hadron-internal#248: a person holder of a secret.reveal grant takes part in the App', () => {
  it.each([
    ['a member of the App\'s organization', () => max.id],
    ['an AppMember outside the organization', () => kai.id],
  ])('create: %s is accepted', async (_label, holder) => {
    await pending((await byManager(input('USER', holder()))).id);
  });

  it.each([
    ['a user of another organization', () => ola.id],
    ['another user of it', () => jo.id],
  ])('create: %s is refused with GRANT_HOLDER_NOT_ALLOWED and no row is written', async (_label, holder) => {
    const before = await grantCount();
    expect(await outcome(byManager(input('USER', holder())))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(before);
  });

  it('create: a person whose organization membership ended, and one whose App membership row was removed, are refused', async () => {
    await leaveOrg(max);
    await leaveApp(kai);
    const before = await grantCount();
    expect(await outcome(byManager(input('USER', max.id)))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await outcome(byManager(input('USER', kai.id)))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(before);
  });

  it('create: a person who does not take part, a missing person and a deleted person get the same answer, code and text', async () => {
    await db.user.update({ where: { id: jo.id }, data: { deletedAt: new Date() } });
    const outsider = await refusal(byManager(input('USER', ola.id)));
    expect(outsider?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await refusal(byManager(input('USER', generateId())))).toEqual(outsider);
    expect(await refusal(byManager(input('USER', jo.id)))).toEqual(outsider);
  });

  it('create: a deleted member is refused too', async () => {
    await db.user.update({ where: { id: max.id }, data: { deletedAt: new Date() } });
    expect(await outcome(byManager(input('USER', max.id)))).toBe('GRANT_HOLDER_NOT_ALLOWED');
  });

  it('unchanged: the other holder kinds and actions are judged as before', async () => {
    await pending((await byManager(input('WORKER', workerId))).id);
    await pending((await byManager(input('AGENT', agentId))).id);
    expect(await outcome(byManager(input('USER', ola.id, 'schedule.create', {})))).toBe('GRANT_HOLDER_NOT_ALLOWED');
  });

  it('create: the member holder\'s grant is signed and they read the secret', async () => {
    const clientId = await signAsManager((await byManager(input('USER', max.id))).id);
    expect(clientId).not.toBeNull();
    expect(JSON.parse(((await readAs(max, clientId!)) as { value: string }).value)).toBe('CANARY');
  }, 30_000);

  describe('signing: a pending grant whose person holder no longer takes part in the App', () => {
    it.each([
      ['organization membership ended', async () => { const g = await byManager(input('USER', max.id)); await leaveOrg(max); return g; }],
      ['App membership row removed', async () => { const g = await byManager(input('USER', kai.id)); await leaveApp(kai); return g; }],
    ])('one-grant page: shown as not signable (%s)', async (_label, make) => {
      const grant = await make();
      const { proved } = await proveOne(grant.id);
      expect(proved.outcome).toBe('open');
      expect(proved.canSign).toBe(false);
      expect(proved.view.unsignableReason).toBe(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP);
      await stillPending(grant.id);
    }, 30_000);

    it('one-grant page: when a worker session also asked for the grant, the reason is WORKER_ASKED, not HOLDER_NOT_IN_APP (#8848)', async () => {
      const grant = await byManager(input('USER', max.id));
      // As the worker door wrote it before #121: the guard trigger is off for this one update only.
      await withGrantsTriggerOff('grants_guard', (tx) => tx.$executeRaw`
        UPDATE grants SET requested_by_user_id = ${dan.id}, requested_by_worker_id = ${workerId}, requested_by_session_id = ${sessionId} WHERE id = ${grant.id}`);
      await leaveOrg(max);
      const { proved } = await proveOne(grant.id);
      expect(proved.canSign).toBe(false);
      expect(proved.view.unsignableReason).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
    }, 30_000);

    it('one-grant completion: refused with SIGNER_NOT_ELIGIBLE, even after a proof made while the holder took part', async () => {
      const grant = await byManager(input('USER', max.id));
      const { proved, complete } = await proveOne(grant.id);
      expect(proved.canSign).toBe(true);
      await leaveOrg(max);
      expect(await outcome(complete())).toBe('SIGNER_NOT_ELIGIBLE');
      await stillPending(grant.id);
    }, 30_000);

    it('selection page: never offered; and its completion item is SIGNER_NOT_ELIGIBLE while a member\'s grant beside it signs', async () => {
      const gone = await byManager(input('USER', max.id));
      const stays = await byManager(input('USER', kai.id));
      await leaveOrg(max);
      const page = await proveSelection([gone.id, stays.id]);
      expect(page.proved.offered).toEqual([stays.id]);
      const goneItem = page.proved.view.items.find((i: { grantId: string }) => i.grantId === gone.id);
      expect(goneItem?.status).toBe('UNREADABLE');
      // #8848: the sentence word for word, and a blank summary (no text is written for a grant no one may sign).
      expect(goneItem?.unsignableReason).toBe(UNSIGNABLE_REASON.HOLDER_NOT_IN_APP);
      expect(goneItem?.summary).toBeNull();

      // Completion judges again: a holder who stopped taking part after the proof offered the grant.
      const later = await byManager(input('USER', dan.id));
      const other = await byManager(input('USER', kai.id));
      const page2 = await proveSelection([later.id, other.id]);
      expect([...page2.proved.offered].sort()).toEqual([later.id, other.id].sort());
      await leaveOrg(dan);
      const done = await page2.complete();
      expect(done.outcomes.find((o: { grantId: string }) => o.grantId === later.id)?.outcome).toBe('SIGNER_NOT_ELIGIBLE');
      expect(done.outcomes.find((o: { grantId: string }) => o.grantId === other.id)?.outcome).toBe('ACTIVATED');
      await stillPending(later.id);
      await stillPending(gone.id);
    }, 60_000);

    it('a manager clears such a pending grant with revokeGrant', async () => {
      const grant = await byManager(input('USER', max.id));
      await leaveOrg(max);
      await M.revokeGrant({}, { ref: grant.id }, ctx(mia.id));
      expect(await db.grant.findUnique({ where: { id: grant.id }, select: { revokedAt: true, signatureId: true } })).toEqual({ revokedAt: expect.any(Date), signatureId: null });
    }, 30_000);
  });

  it('read: a grant signed while the holder took part stops reading when they stop taking part (#8848; readClientReveal R5)', async () => {
    const clientId = await signAsManager((await byManager(input('USER', max.id))).id);
    expect(clientId).not.toBeNull();
    expect(JSON.parse(((await readAs(max, clientId!)) as { value: string }).value)).toBe('CANARY');
    await leaveOrg(max);
    // The read judges participation again, so the answer is the uniform not-found of a wrong holder, and no value comes back.
    expect(await refusal(readAs(max, clientId!))).toEqual({ code: 'SECRET_READ_CLIENT_NOT_FOUND', message: 'No such read client.' });
  }, 30_000);

  it('unchanged: a grant signed while the holder took part stays signed and unrevoked after they leave', async () => {
    const grant = await byManager(input('USER', max.id));
    await signAsManager(grant.id);
    await leaveOrg(max);
    expect(await db.grant.findUnique({ where: { id: grant.id }, select: { activatedAt: true, revokedAt: true } })).toEqual({ activatedAt: expect.any(Date), revokedAt: null });
  }, 30_000);
});

/**
 * #8848 item 3: a user-owned App has no organization and no AppMember rows; its owner takes part through the owner arm of
 * `isAppParticipant`, which the organization-App scenarios above never reach. Una owns the App; Ola is a stranger to it.
 */
describe('hadron-internal#248: a user-owned App (the owner arm of isAppParticipant)', () => {
  let una: Person, ownAppId: string, ownSecretId: string;
  const ownInput = (holderRef: string) => ({ ...input('USER', holderRef, 'secret.reveal', { secret: ownSecretId, 'auto-delete': 'keep' }), appRef: ownAppId });
  const create = (holderRef: string) => M.createGrant({}, { input: ownInput(holderRef) }, ctx(una.id)) as Promise<{ id: string }>;

  beforeEach(async () => {
    const tag = generateId().slice(-8).toLowerCase();
    const u = await db.user.create({ data: { handle: `una-${tag}` } });
    const key = softPasskey();
    await insertSoftPasskey(db, u.id, key, { rpId: RP });
    una = { id: u.id, key, counter: 0 };
    ownAppId = (await db.app.create({ data: { ownerUserId: una.id, name: 'own', urn: `una-${tag}.test:own` } as never })).id;
    ownSecretId = (await M.createSecret({}, { ownerType: 'app', ownerRef: ownAppId, name: 'own-tok', kind: 'generic', value: 'OWNCANARY' }, ctx(una.id))).id;
  });

  it('create: the owner may hold the grant; a person who is not the owner is refused with no row written', async () => {
    const before = await grantCount();
    expect(await outcome(create(ola.id))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(before);
    await pending((await create(una.id)).id);
  });

  it('signing and reading: the owner\'s grant is signed and read, and is never reported as outside the App', async () => {
    const clientId = await signAs(una, (await create(una.id)).id);
    expect(clientId).not.toBeNull();
    expect(JSON.parse(((await readAs(una, clientId!)) as { value: string }).value)).toBe('OWNCANARY');
  }, 30_000);
});
