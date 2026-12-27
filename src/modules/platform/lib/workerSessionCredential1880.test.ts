/**
 * #1880 (S1): the worker session credential. Issued at the hand bind and answered once, stored hashed, revoked with its
 * session, and live only while the hold it was issued under, the holder's standing in the App and the login it
 * descends from stand (QMH); still live after a login only expires. Accepted only where the switch is on (S3), so not here.
 * The gate's red-first list: https://github.com/amalitlab/hadron-server/issues/1880#issuecomment-7738506093
 */
import { readFileSync } from 'fs';
import { createHash, randomBytes } from 'crypto';
import type { Request } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { resolveAuthContext } from './requestSessionBinding.js';
import { runSessionReaper } from '../jobs/reapSessions.js';
import { bindLineageOf, checkWorkerSessionCredential } from './workerSessionCredential.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const S = (resolvers as any).Session;
const RAW = /^hdr_wsc_[0-9a-f]{64}$/;

let holder: { id: string }, other: { id: string };
let orgId: string, appId: string, workerId: string, keyId: string, signInId: string;

const ctx = (over: Partial<Context> = {}): Context =>
  ({ db, userId: holder.id, roles: ['READER'], apiKeyId: keyId, signInId, ...over }) as Context;
const bind = async (c: Context = ctx(), over: Record<string, unknown> = {}) => {
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerId, appRef: appId, ...over } }, c);
  return { session, raw: S.credential(session) as string | null };
};
const check = (raw: string) => checkWorkerSessionCredential(db, raw);
const freshKey = () => {
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  return db.userApiKey.create({ data: { userId: holder.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [], originSignInId: signInId } });
};
const row = (sessionId: string) => db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } });

beforeEach(async () => {
  await cleanDb(db);
  holder = await db.user.create({ data: { id: generateId(), handle: `h-${generateId()}`, roles: ['READER'] } });
  other = await db.user.create({ data: { id: generateId(), handle: `o-${generateId()}`, roles: ['READER'] } });
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'wsc', urn: `wsc-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder.id, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: other.id, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `wsc.example:team-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:test:eng-${generateId()}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
  signInId = (await db.signIn.create({ data: { userId: holder.id, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  keyId = (await db.userApiKey.create({
    data: { userId: holder.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [], originSignInId: signInId },
  })).id;
});

describe('#1880 S1: issued at the hand bind, returned once, stored hashed', () => {
  it('answers the credential once on the bind and stores only its hash and the lineage', async () => {
    const { session, raw } = await bind();
    expect(raw).toMatch(RAW);
    const stored = await row(session.id);
    expect(stored).toMatchObject({
      workerId, appId, holderUserId: holder.id, issuedVia: 'bind', revokedAt: null,
      lineageKind: 'user-api-key', lineageUserApiKeyId: keyId, lineageSignInId: signInId,
      keyHash: createHash('sha256').update(raw!).digest('hex'), keyPreview: raw!.slice(-4),
    });
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    expect(stored.holdAt).toEqual(worker.heldAt);
    // No column holds the raw value.
    const [found] = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM worker_session_credentials c WHERE to_jsonb(c)::text LIKE ${'%' + raw!.slice(8) + '%'}`;
    expect(Number(found.n)).toBe(0);
    // Any other read of the session answers null.
    expect(S.credential(await Q.session({}, { id: session.id }, ctx()))).toBeNull();
    expect(JSON.stringify(session)).not.toContain(raw!.slice(8));
    expect(await check(raw!)).toMatchObject({ live: true, credential: { sessionId: session.id, workerId, holderUserId: holder.id } });
  });

  it('records a sign-in lineage for a token that names one, and none for a token that names none', async () => {
    const viaSignIn = await bind(ctx({ apiKeyId: undefined }));
    expect(await row(viaSignIn.session.id)).toMatchObject({ lineageKind: 'sign-in', lineageUserApiKeyId: null, lineageSignInId: signInId });
    const viaToken = await bind(ctx({ apiKeyId: undefined, signInId: undefined }), { force: true });
    expect(await row(viaToken.session.id)).toMatchObject({ lineageKind: 'token', lineageUserApiKeyId: null, lineageSignInId: null });
    expect(await check(viaToken.raw!)).toMatchObject({ live: true });
  });

  it('issues none for a session with no worker, and none for a bind with no person behind it as themselves', async () => {
    const plain = await M.startSession({}, { input: { id: generateId(), appRef: appId } }, ctx());
    expect(S.credential(plain)).toBeNull();
    const run = await bind(ctx({ clientId: `run:${generateId()}` }));
    expect(run.raw).toBeNull();
    expect(await db.workerSessionCredential.count()).toBe(0);
  });

  it('gives no lineage, so no credential, to an impersonation, an App key or a headless run', () => {
    // Pinned at the predicate: a resolver bind under each is refused or reshaped earlier for reasons of its own.
    const person = { workerCredential: null, userId: holder.id, apiKeyId: keyId, signInId };
    expect(bindLineageOf(person)).toEqual({ kind: 'user-api-key', userApiKeyId: keyId, signInId });
    expect(bindLineageOf({ ...person, impersonation: {} as Context['impersonation'], workerCredential: null })).toBeNull();
    expect(bindLineageOf({ ...person, appKeyId: generateId(), workerCredential: null })).toBeNull();
    expect(bindLineageOf({ ...person, clientId: `run:${generateId()}`, workerCredential: null })).toBeNull();
    expect(bindLineageOf({ ...person, userId: undefined, workerCredential: null })).toBeNull();
  });

  it('is accepted nowhere while the switch is off: presenting it as a bearer authenticates nothing', async () => {
    const { raw } = await bind();
    const auth = await resolveAuthContext({ headers: { authorization: `Bearer ${raw}` } } as unknown as Request, db);
    expect(auth.userId).toBeUndefined();
    expect(auth.appId).toBeUndefined();
  });

  it('answers a malformed or unknown value as unknown', async () => {
    expect(await check('hdr_wsc_nope')).toEqual({ live: false, reason: 'unknown' });
    expect(await check(`hdr_wsc_${'0'.repeat(64)}`)).toEqual({ live: false, reason: 'unknown' });
  });
});

describe('#1880 S1: revoked when its session ends', () => {
  it('is revoked by endSession and refused after', async () => {
    const { session, raw } = await bind();
    await M.endSession({}, { id: session.id }, ctx());
    expect(await row(session.id)).toMatchObject({ revokedReason: 'session-ended' });
    expect(await check(raw!)).toEqual({ live: false, reason: 'session-ended' });
  });

  it('is revoked by any writer that ends the session: a supersession at bind and the reaper', async () => {
    const first = await bind();
    const second = await bind(ctx(), { force: true });
    expect(await row(first.session.id)).toMatchObject({ revokedReason: 'session-ended' });
    expect(await check(second.raw!)).toMatchObject({ live: true });
    await db.session.update({ where: { id: second.session.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await runSessionReaper(db);
    expect(await check(second.raw!)).toEqual({ live: false, reason: 'session-ended' });
  });

  it('is refused past the session expiry before the reaper runs, and when the session is deleted', async () => {
    const a = await bind();
    await db.session.update({ where: { id: a.session.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await check(a.raw!)).toEqual({ live: false, reason: 'session-expired' });
    const b = await bind(ctx(), { force: true });
    await db.session.update({ where: { id: b.session.id }, data: { deletedAt: new Date() } });
    // The trigger stamped it, before any check could.
    expect(await row(b.session.id)).toMatchObject({ revokedReason: 'session-deleted' });
    expect(await check(b.raw!)).toEqual({ live: false, reason: 'session-deleted' });
  });

  it('goes with its session when the session row is removed', async () => {
    const { session, raw } = await bind();
    await db.session.delete({ where: { id: session.id } });
    expect(await db.workerSessionCredential.count({ where: { sessionId: session.id } })).toBe(0);
    expect(await check(raw!)).toEqual({ live: false, reason: 'unknown' });
  });
});

describe('#1880 S1: the end conditions (QMH)', () => {
  // The check judges the session itself, not only the trigger's stamp: a credential on a session that ended or was deleted
  // with no transition the trigger saw (a row written that way, or a trigger dropped) is still refused.
  for (const [state, reason] of [['endedAt', 'session-ended'], ['deletedAt', 'session-deleted']] as const) {
    it(`is refused on a session whose ${state} is set without the trigger's stamp`, async () => {
      const raw = `hdr_wsc_${randomBytes(32).toString('hex')}`;
      const session = await db.session.create({ data: { id: generateId(), userId: holder.id, appId, [state]: new Date() } });
      await db.workerSessionCredential.create({
        data: {
          sessionId: session.id, workerId, appId, holderUserId: holder.id, holdAt: null,
          keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(-4), issuedVia: 'bind', lineageKind: 'token',
        },
      });
      expect(await check(raw)).toEqual({ live: false, reason });
    });
  }

  it('compares both the holder and the hold time', async () => {
    const a = await bind();
    const heldAt = (await db.worker.findUniqueOrThrow({ where: { id: workerId } })).heldAt;
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: other.id, heldAt } });
    expect(await check(a.raw!)).toEqual({ live: false, reason: 'hold-changed' });
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: holder.id, heldAt: new Date() } });
    const b = await bind(ctx(), { force: true });
    await db.worker.update({ where: { id: workerId }, data: { heldAt: new Date(Date.now() + 5000) } });
    expect(await check(b.raw!)).toEqual({ live: false, reason: 'hold-changed' });
  });

  it('is refused once its session no longer names the holder it was issued to', async () => {
    // A session's worker is pinned by its served-prompt record (served_prompts_session_owner_fkey); its user is not.
    const { session, raw } = await bind();
    await db.session.update({ where: { id: session.id }, data: { userId: other.id } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'session-rebound' });
  });

  it('is refused after the hold is released, and a re-take by the same person does not revive it', async () => {
    const { raw } = await bind();
    await M.releaseWorker({}, { workerRef: workerId }, ctx());
    expect(await check(raw!)).toEqual({ live: false, reason: 'hold-changed' });
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: holder.id, heldAt: new Date(Date.now() + 1000) } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'hold-changed' });
  });

  it('is refused once the hold moves to another person', async () => {
    const { raw } = await bind();
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: other.id, heldAt: new Date() } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'hold-changed' });
  });

  it('is refused once the holder may no longer hold the worker, and stays ended when access returns', async () => {
    const { raw } = await bind();
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'holder-may-not-hold' });
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: null } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'holder-may-not-hold' });
  });

  it('is refused once the worker retires or the holder account is deleted', async () => {
    const a = await bind();
    await db.user.update({ where: { id: holder.id }, data: { deletedAt: new Date() } });
    expect(await check(a.raw!)).toEqual({ live: false, reason: 'holder-deleted' });
    await db.user.update({ where: { id: holder.id }, data: { deletedAt: null } });
    const b = await bind(ctx(), { force: true });
    await db.worker.update({ where: { id: workerId }, data: { retiredAt: new Date() } });
    expect(await check(b.raw!)).toEqual({ live: false, reason: 'worker-retired' });
  });

  it('judges only what a check can see: a raw membership write undone before any check, through no door, leaves it live', async () => {
    // QNB is answered B: any loss ends it for good. The DOORS do that, in the transaction that takes the access away
    // (workerSessionCredentialAccessLoss1880.test.ts). This write goes through none, so it pins the limit of the check.
    const { raw } = await bind();
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } });
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: null } });
    expect(await check(raw!)).toMatchObject({ live: true });
  });

  it('is refused once its App is uninstalled or deleted', async () => {
    const a = await bind();
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    expect(await check(a.raw!)).toEqual({ live: false, reason: 'holder-may-not-hold' });
  });

  it('is refused when the login key it names is not the holder\'s', async () => {
    // A row can only name the binder's own key; this pins the check's own guard should a writer ever record another's.
    const { session } = await bind();
    const raw = `hdr_wsc_${randomBytes(32).toString('hex')}`;
    const othersRaw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
    const othersKey = await db.userApiKey.create({ data: { userId: other.id, keyHash: hashUserApiKey(othersRaw), keyPreview: othersRaw.slice(-4), oauthScopes: [] } });
    const worker = await db.worker.findUniqueOrThrow({ where: { id: workerId } });
    await db.$executeRaw`UPDATE worker_session_credentials SET revoked_at = now(), revoked_reason = 'hold-changed' WHERE session_id = ${session.id}`;
    await db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId, appId, holderUserId: holder.id, holdAt: worker.heldAt,
        keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(-4), issuedVia: 'bind',
        lineageKind: 'user-api-key', lineageUserApiKeyId: othersKey.id,
      },
    });
    expect(await check(raw)).toEqual({ live: false, reason: 'lineage-withdrawn' });
  });

  it('is refused once the login key it was issued with is revoked, or deleted', async () => {
    const { raw } = await bind();
    await db.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
    // Deleted: a key row that is gone reads as withdrawn, never as "no condition".
    const second = await bind(ctx({ apiKeyId: (await freshKey()).id }), { force: true });
    expect(await check(second.raw!)).toMatchObject({ live: true });
    await db.userApiKey.delete({ where: { id: (await row(second.session.id)).lineageUserApiKeyId! } });
    expect(await check(second.raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
  });

  it('is refused once the sign-in it descends from is ended', async () => {
    const viaSignIn = await bind(ctx({ apiKeyId: undefined }));
    expect(await check(viaSignIn.raw!)).toMatchObject({ live: true });
    await db.signIn.update({ where: { id: signInId }, data: { endedAt: new Date(), endReason: 'signout' } });
    expect(await check(viaSignIn.raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
  });

  it('is refused once the sign-in its login key descends from is ended, when the bind named no sign-in itself', async () => {
    const { session, raw } = await bind(ctx({ signInId: undefined }));
    expect(await row(session.id)).toMatchObject({ lineageKind: 'user-api-key', lineageUserApiKeyId: keyId, lineageSignInId: null });
    expect(await check(raw!)).toMatchObject({ live: true });
    await db.signIn.update({ where: { id: signInId }, data: { endedAt: new Date(), endReason: 'signout' } });
    expect(await check(raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
  });

  it('still works after the login has only expired', async () => {
    // Judged at a later moment through the check's clock: the sign-in has expired by then, the session has not.
    const expiring = await db.signIn.create({ data: { userId: holder.id, method: 'email', expiresAt: new Date(Date.now() + 60_000) } });
    const viaSignIn = await bind(ctx({ apiKeyId: undefined, signInId: expiring.id }));
    const later = new Date(Date.now() + 120_000);
    const session = await db.session.findUniqueOrThrow({ where: { id: viaSignIn.session.id } });
    expect(expiring.expiresAt.getTime()).toBeLessThan(later.getTime());
    expect(session.expiresAt === null || session.expiresAt > later).toBe(true);
    expect(await checkWorkerSessionCredential(db, viaSignIn.raw!, later)).toMatchObject({ live: true });
  });
});

describe('#1880 S1: a competing writer', () => {
  it('answers the reason that was stamped first when another writer ends it between the judgment and the stamp', async () => {
    const { session, raw } = await bind();
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } });
    // The end is judged (holder-may-not-hold); the session ends before the stamp lands, and its trigger stamps first.
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'workerSessionCredential') return Reflect.get(target, prop, receiver);
        const model = target.workerSessionCredential;
        return new Proxy(model, {
          get(m, p, r) {
            if (p !== 'updateMany') return Reflect.get(m, p, r);
            return async (args: Parameters<typeof model.updateMany>[0]) => {
              await target.session.update({ where: { id: session.id }, data: { endedAt: new Date() } });
              return model.updateMany(args);
            };
          },
        });
      },
    });
    expect(await checkWorkerSessionCredential(racing as typeof db, raw!)).toEqual({ live: false, reason: 'session-ended' });
    expect(await row(session.id)).toMatchObject({ revokedReason: 'session-ended' });
  });
});

describe('#1880 S1: resumeSession', () => {
  it('answers a new credential once when it STARTS a session from a claim, and none when it RESUMES a live one', async () => {
    const first = await bind();
    await M.endSession({}, { id: first.session.id, handoff: 'h', resumeClaim: true }, ctx());
    const started = await M.resumeSession({}, { input: { expectedWorkerRef: workerId } }, ctx());
    expect(started.outcome).toBe('STARTED');
    const raw = S.credential(started.session) as string | null;
    expect(raw).toMatch(RAW);
    expect(raw).not.toBe(first.raw);
    expect(await check(raw!)).toMatchObject({ live: true, credential: { sessionId: started.session.id } });
    expect(await check(first.raw!)).toEqual({ live: false, reason: 'session-ended' });

    await M.createResumeClaim({}, { sessionId: started.session.id }, ctx());
    const resumed = await M.resumeSession({}, { input: { expectedWorkerRef: workerId } }, ctx());
    expect(resumed).toMatchObject({ outcome: 'RESUMED', session: { id: started.session.id } });
    expect(S.credential(resumed.session)).toBeNull();
    expect(await db.workerSessionCredential.count({ where: { sessionId: started.session.id } })).toBe(1);
  });

  it('#8997: rotates on a RESUME only when the caller says the credential was lost', async () => {
    // The STARTED answer, and the credential on it, never arrived; the retry finds the session live and RESUMES it.
    const first = await bind();
    await M.endSession({}, { id: first.session.id, handoff: 'h', resumeClaim: true }, ctx());
    const started = await M.resumeSession({}, { input: { expectedWorkerRef: workerId } }, ctx());
    const lost = S.credential(started.session) as string;
    const plain = await M.resumeSession({}, { input: { expectedWorkerRef: workerId } }, ctx());
    expect(plain.outcome).toBe('RESUMED');
    expect(S.credential(plain.session)).toBeNull();
    expect(await check(lost)).toMatchObject({ live: true });

    const recovered = await M.resumeSession({}, { input: { expectedWorkerRef: workerId, credentialLost: true } }, ctx());
    expect(recovered).toMatchObject({ outcome: 'RESUMED', session: { id: started.session.id } });
    const raw = S.credential(recovered.session) as string | null;
    expect(raw).toMatch(RAW);
    expect(await check(raw!)).toMatchObject({ live: true, credential: { sessionId: started.session.id } });
    expect(await check(lost)).toEqual({ live: false, reason: 'rotated' });
    expect(await db.workerSessionCredential.count({ where: { sessionId: started.session.id, revokedAt: null } })).toBe(1);
  });

  it('#8997: refuses credentialLost to a worker session credential before anything is resumed', async () => {
    const first = await bind();
    const credential = await row(first.session.id);
    const asCredential = ctx({ apiKeyId: undefined, signInId: undefined, workerCredential: { id: credential.id, sessionId: first.session.id, workerId } } as Partial<Context>);
    const touched = async () => (await db.session.findUniqueOrThrow({ where: { id: first.session.id } })).updatedAt;
    const before = await touched();
    await expect(M.resumeSession({}, { input: { expectedWorkerRef: workerId, credentialLost: true } }, asCredential))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.workerSessionCredential.count({ where: { sessionId: first.session.id } })).toBe(1);
    expect(await touched()).toEqual(before); // refused before the resume, which would have touched the session
  });
});

describe('#1880 S1: the table is written once', () => {
  it('refuses a change of anything but the one revocation, and a second revocation', async () => {
    const { session } = await bind();
    const id = (await row(session.id)).id;
    await expect(db.$executeRaw`UPDATE worker_session_credentials SET key_hash = ${'a'.repeat(64)} WHERE id = ${id}`)
      .rejects.toThrow(/written once/);
    await db.$executeRaw`UPDATE worker_session_credentials SET revoked_at = now(), revoked_reason = 'hold-changed' WHERE id = ${id}`;
    await expect(db.$executeRaw`UPDATE worker_session_credentials SET revoked_at = NULL, revoked_reason = NULL WHERE id = ${id}`)
      .rejects.toThrow(/revoked once/);
  });

  it('keeps one live credential per session', async () => {
    const { session } = await bind();
    await expect(db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId, appId, holderUserId: holder.id, holdAt: null,
        keyHash: 'b'.repeat(64), keyPreview: 'bbbb', issuedVia: 'bind', lineageKind: 'token',
      },
    })).rejects.toMatchObject({ code: 'P2002' });
    await db.$executeRaw`UPDATE worker_session_credentials SET revoked_at = now(), revoked_reason = 'hold-changed' WHERE session_id = ${session.id}`;
    await db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId, appId, holderUserId: holder.id, holdAt: null,
        keyHash: 'c'.repeat(64), keyPreview: 'cccc', issuedVia: 'bind', lineageKind: 'token',
      },
    });
  });

  it('refuses a row outside the closed sets', async () => {
    const { session } = await bind();
    await expect(db.workerSessionCredential.create({
      data: {
        sessionId: session.id, workerId, appId, holderUserId: holder.id, holdAt: null, revokedAt: new Date(), revokedReason: 'bogus',
        keyHash: 'd'.repeat(64), keyPreview: 'dddd', issuedVia: 'bind', lineageKind: 'token',
      },
    })).rejects.toThrow(/chk_worker_session_credential_shape/);
  });

  it('ships the invariants file verbatim, in the migrations that carry it', () => {
    const read = (path: string) => readFileSync(new URL(`../../../../prisma/${path}`, import.meta.url), 'utf8');
    // #8997 (S6): its own block, after S3's, widens the closed sets; the S3 block stays as its migration shipped it.
    const [beforeS6, s6AndRest] = read('worker-session-credential-invariants.sql').split('-- S6 begin\n');
    const [s6, afterS6] = s6AndRest.split('-- S6 end\n\n');
    expect(s6).toContain("'reissue'");
    expect(s6).toContain("'rotated'");
    expect(read('migrations/20261227130000_worker_session_credential_reissue/migration.sql')).toContain(s6);
    const [head, rest] = (beforeS6 + afterS6).split('-- S3 end\n\n');
    const switchOn = head.split('-- S3 begin\n')[1];
    expect(switchOn).toContain('chk_worker_session_credential_shape');
    expect(rest).toContain('worker_session_credential_immutable');
    expect(read('migrations/20261221100000_worker_session_credential_switch_on/migration.sql')).toContain(switchOn);
    expect(read('migrations/20261215150000_worker_session_credentials/migration.sql')).toContain(rest);
  });
});
