/**
 * hadron-internal#121 (cor:acl:140:05; QGW): a worker session asks for a grant for itself or its role agent only, so it may not ask
 * for a `secret.reveal` grant held by a person: the one GRANT_HOLDER_NOT_ALLOWED answer, before any row is written. Such a grant
 * made earlier is not signed at any signing door. A person who manages the App still asks for one, and its holder reads once signed.
 *
 * Org-owned App: Mia (ADMIN) manages it; Dan (CONTRIBUTOR) drives the worker session; Max is another CONTRIBUTOR; Ola is a user of
 * another organization, and Jo is another user of it. Real resolvers, software passkeys.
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
let mia: Person, dan: Person, max: Person, ola: Person, jo: Person;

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
  ola = await person('ola', other.id, 'ADMIN');
  jo = await person('jo', other.id, 'CONTRIBUTOR');
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'app', urn: `${org.urn}:app` } })).id;
  await db.appMember.create({ data: { appId, userId: jo.id, role: 'member' } }); // #248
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
async function signAsManager(grantId: string): Promise<string | null> {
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

/**
 * A PENDING grant as the worker door wrote it before this change: requested by Dan's worker session, held by a person. The fixed
 * door refuses to make one, so a manager's request is written and its requester columns are set to the worker's (the guard
 * trigger is off for that one update only).
 */
async function asIfWorkerAsked(grantId: string): Promise<void> {
  await withGrantsTriggerOff('grants_guard', (tx) => tx.$executeRaw`
    UPDATE grants SET requested_by_user_id = ${dan.id}, requested_by_worker_id = ${workerId}, requested_by_session_id = ${sessionId} WHERE id = ${grantId}`);
}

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

describe('hadron-internal#121: a worker session asks for a secret.reveal grant for itself or its role agent only', () => {
  it.each([
    ['the person driving the session', () => dan.id],
    ['another member of the App\'s organization', () => max.id],
    ['a user of another organization', () => ola.id],
  ])('a person holder is refused: %s; no grant is written', async (_label, holder) => {
    const before = await grantCount();
    expect(await outcome(byWorker(input('USER', holder())))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(before);
  });

  it('a live user id and an unknown one get the same answer', async () => {
    const refusal = (holderRef: string) => byWorker(input('USER', holderRef)).then(() => null, (e) => ({ code: code(e), message: e.message }));
    const live = await refusal(max.id);
    expect(live?.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await refusal(generateId())).toEqual(live);
  });

  it('unchanged: the worker session still asks for itself and its role agent, and is refused for another worker and for a person on another action', async () => {
    await pending((await byWorker(input('WORKER', workerId))).id);
    await pending((await byWorker(input('AGENT', agentId))).id); // its role agent
    expect(await outcome(byWorker(input('WORKER', otherWorkerId)))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await outcome(byWorker(input('USER', max.id, 'schedule.create', {})))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await outcome(asWorker(() => M.issueSecretReadClient({}, { input: { secretRef: secretId, holderKind: 'USER', holderRef: max.id, autoDelete: false, maxReads: 2, reason: 'r' } }, wctx())))).toBe('FORBIDDEN');
  });

  it('unchanged: a person who manages the App asks for a person holder, signs it, and that person reads the secret', async () => {
    const grant = await byManager(input('USER', max.id));
    await pending(grant.id);
    const clientId = await signAsManager(grant.id);
    expect(clientId).not.toBeNull();
    const read = await readAs(max, clientId!);
    expect(JSON.parse((read as { value: string }).value)).toBe('CANARY'); // the stored value, as JSON
  }, 30_000);

  it('signing: a pending grant a worker asked for a person before this change is shown as not signable on the one-grant page', async () => {
    const grant = await byManager(input('USER', max.id));
    await asIfWorkerAsked(grant.id);
    const { proved } = await proveOne(grant.id);
    expect(proved.outcome).toBe('open');
    expect(proved.canSign).toBe(false);
    // hadron-internal#247: the view says why, in one sentence, and names the way out.
    expect(proved.view.unsignableReason).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
    await unsigned(grant.id);
  }, 30_000);

  it('signing (#247): a grant that can be signed carries no reason, on the one-grant page and on a selection page', async () => {
    const grant = await byManager(input('USER', max.id));
    const { proved } = await proveOne(grant.id);
    expect(proved.canSign).toBe(true);
    expect(proved.view.unsignableReason).toBeNull();
    const other = await byManager(input('USER', jo.id));
    const page = await proveSelection([other.id]);
    expect(page.proved.view.items[0]).toMatchObject({ status: 'OFFERED', unsignableReason: null });
  }, 60_000);

  it('signing: its completion refuses it with SIGNER_NOT_ELIGIBLE and writes nothing, even after a proof made while it was signable', async () => {
    const grant = await byManager(input('USER', max.id));
    const { proved, complete } = await proveOne(grant.id);
    expect(proved.canSign).toBe(true);
    await asIfWorkerAsked(grant.id);
    expect(await outcome(complete())).toBe('SIGNER_NOT_ELIGIBLE');
    await unsigned(grant.id);
  }, 30_000);

  it('signing: on a selection page it is never offered, and its completion item is SIGNER_NOT_ELIGIBLE while a manager\'s grant beside it signs', async () => {
    const theirs = await byManager(input('USER', max.id));
    const workers = await byManager(input('USER', dan.id));
    await asIfWorkerAsked(workers.id);
    const page = await proveSelection([theirs.id, workers.id]);
    expect(page.proved.offered).toEqual([theirs.id]);
    const item = page.proved.view.items.find((i: { grantId: string }) => i.grantId === workers.id);
    expect(item?.status).toBe('UNREADABLE');
    expect(item?.unsignableReason).toBe(UNSIGNABLE_REASON.WORKER_ASKED);
    expect(page.proved.view.items.find((i: { grantId: string }) => i.grantId === theirs.id)?.unsignableReason).toBeNull();

    // Completion judges again: a grant flipped after the proof offered it.
    const later = await byManager(input('USER', jo.id)); // Jo takes part as an AppMember: a person who does not is refused at create (#248)
    const other = await byManager(input('USER', max.id));
    const page2 = await proveSelection([later.id, other.id]);
    expect([...page2.proved.offered].sort()).toEqual([later.id, other.id].sort());
    await asIfWorkerAsked(later.id);
    const done = await page2.complete();
    expect(done.outcomes.find((o: { grantId: string }) => o.grantId === later.id)?.outcome).toBe('SIGNER_NOT_ELIGIBLE');
    expect(done.outcomes.find((o: { grantId: string }) => o.grantId === other.id)?.outcome).toBe('ACTIVATED');
    await unsigned(later.id);
    await unsigned(workers.id);
  }, 60_000);

  it('unchanged at the signing doors: a secret.reveal grant the worker session asked for itself, and one for its role agent, sign', async () => {
    for (const grant of [await byWorker(input('WORKER', workerId)), await byWorker(input('AGENT', agentId))]) {
      const { proved, complete } = await proveOne(grant.id);
      expect(proved.canSign).toBe(true);
      await complete();
      expect(await db.grant.findUnique({ where: { id: grant.id }, select: { activatedAt: true } })).toEqual({ activatedAt: expect.any(Date) });
    }
  }, 60_000);

  it('signing: a manager clears such a pending grant with revokeGrant', async () => {
    const grant = await byManager(input('USER', max.id));
    await asIfWorkerAsked(grant.id);
    await M.revokeGrant({}, { ref: grant.id }, ctx(mia.id));
    expect(await db.grant.findUnique({ where: { id: grant.id }, select: { revokedAt: true, signatureId: true } })).toEqual({ revokedAt: expect.any(Date), signatureId: null });
  }, 30_000);
});
