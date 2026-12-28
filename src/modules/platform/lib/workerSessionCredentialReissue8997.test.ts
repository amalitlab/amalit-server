/**
 * #8997 (S6 of #1880): a worker session's credential is issued again only when it was lost (QMF A), by a rotation: the
 * old one ends (`rotated`) and the new one is issued in one transaction, so a session never has two live credentials.
 * The hand-bound part (Xan's CHECKED T3): the holder's own token asks, as a person, on `reissueSessionCredential` or on
 * `resumeSession` with `credentialLost`. A plain resume never rotates (workerSessionCredential1880.test.ts).
 *
 * Refused (delta 3): a credential that ended for good, not one that was lost. The holder lost the App and got it back, or
 * the App was uninstalled and reinstalled; the worker changed hands, even back to the same person; the session ended or is
 * dormant; the first switch-on ended it. Open (delta 3, QMH): the login key the worker was started with was revoked, and
 * the holder asks with a login that is still good. The new credential descends from the login that asked (delta 4). A
 * host-launched session's credential is never the holder token's to ask for (delta 5).
 */
import { randomBytes } from 'crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { toNaiveUtc } from '../../../shared/lib/naiveUtc.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../auth/middleware/auth.js';
import { PERSON_ONLY_ACTS } from '../../auth/lib/auth/personAsThemselves.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { checkWorkerSessionCredential, endCredentialsHolderMayNotHold, endCredentialsOfApp, recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from './workerSessionCredential.js';

const M = resolvers.Mutation as any;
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
const reissue = async (sessionId: string, c: Context = ctx()) => {
  const session = await M.reissueSessionCredential({}, { sessionId }, c);
  return { session, raw: S.credential(session) as string | null };
};
const check = (raw: string) => checkWorkerSessionCredential(db, raw);
const freshKey = async () => {
  const raw = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
  return db.userApiKey.create({ data: { userId: holder.id, keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4), oauthScopes: [], originSignInId: signInId } });
};
const rows = (sessionId: string) => db.workerSessionCredential.findMany({ where: { sessionId }, orderBy: { issuedAt: 'asc' } });
const live = (sessionId: string) => db.workerSessionCredential.count({ where: { sessionId, revokedAt: null } });
/** The refusal of a lost credential that cannot be issued again, with the closed reason it names. */
const refusedFor = (reason: string) => ({ extensions: { code: 'CREDENTIAL_NOT_REISSUED', reason } });

beforeEach(async () => {
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  holder = await db.user.create({ data: { id: generateId(), handle: `h-${generateId()}`, roles: ['READER'] } });
  other = await db.user.create({ data: { id: generateId(), handle: `o-${generateId()}`, roles: ['READER'] } });
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'rei', urn: `rei-${generateId()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: holder.id, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: other.id, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { organizationId: orgId, name: 'Team', urn: `rei.example:team-${generateId()}` } })).id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'Engineer', urn: `hrn:agent:test:rei-${generateId()}` } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'Iris', slug: 'iris' } })).id;
  signInId = (await db.signIn.create({ data: { userId: holder.id, method: 'email', expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  keyId = (await freshKey()).id;
});

describe('#8997: a re-issue rotates', () => {
  it('answers a new credential once; the old one is refused (rotated) and the new one is live', async () => {
    const first = await bind();
    const again = await reissue(first.session.id);
    expect(again.raw).toMatch(RAW);
    expect(again.raw).not.toBe(first.raw);
    expect(again.session.id).toBe(first.session.id);
    expect(await check(first.raw!)).toEqual({ live: false, reason: 'rotated' });
    expect(await check(again.raw!)).toMatchObject({ live: true, credential: { sessionId: first.session.id, workerId, holderUserId: holder.id } });
    const [old, fresh] = await rows(first.session.id);
    expect(old).toMatchObject({ issuedVia: 'bind', revokedReason: 'rotated' });
    expect(fresh).toMatchObject({ issuedVia: 'reissue', revokedAt: null, holdAt: old.holdAt });
    expect(await live(first.session.id)).toBe(1);
  });

  it('recovers a dropped startSession answer: the session stays bound and gets a credential again, with no second live one', async () => {
    const { session } = await bind(); // the answer, and the credential on it, never arrived
    const again = await reissue(session.id);
    expect(await check(again.raw!)).toMatchObject({ live: true, credential: { sessionId: session.id } });
    expect(await live(session.id)).toBe(1);
    expect((await db.session.findUniqueOrThrow({ where: { id: session.id } })).endedAt).toBeNull();
  });

  it('descends from the login that asked, not the first one: revoking the asking key ends it, revoking the first does not', async () => {
    const first = await bind();
    const asking = await freshKey();
    const again = await reissue(first.session.id, ctx({ apiKeyId: asking.id }));
    expect((await rows(first.session.id))[1]).toMatchObject({ lineageKind: 'user-api-key', lineageUserApiKeyId: asking.id });
    await db.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    expect(await check(again.raw!)).toMatchObject({ live: true });
    await db.userApiKey.update({ where: { id: asking.id }, data: { revokedAt: new Date() } });
    expect(await check(again.raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
  });

  it('records a sign-in lineage when the asking token names a sign-in and no key', async () => {
    const first = await bind();
    await reissue(first.session.id, ctx({ apiKeyId: undefined }));
    expect((await rows(first.session.id))[1]).toMatchObject({ lineageKind: 'sign-in', lineageUserApiKeyId: null, lineageSignInId: signInId });
  });

  it('keeps one live credential under two concurrent re-issues', async () => {
    const { session } = await bind();
    const answers = await Promise.all([reissue(session.id), reissue(session.id)]);
    expect(await live(session.id)).toBe(1);
    expect(await db.workerSessionCredential.count({ where: { sessionId: session.id } })).toBe(3);
    const verdicts = await Promise.all(answers.map((a) => check(a.raw!)));
    expect(verdicts.filter((v) => v.live)).toHaveLength(1);
    expect(verdicts.filter((v) => !v.live)).toEqual([{ live: false, reason: 'rotated' }]);
  });
});

describe('#8997 delta 3: a lost credential is issued again; one that ended for good is not', () => {
  it('is issued again after the login key the worker was started with was revoked, with a login that is good', async () => {
    const first = await bind();
    await db.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    expect(await check(first.raw!)).toEqual({ live: false, reason: 'lineage-withdrawn' });
    const good = await freshKey();
    const again = await reissue(first.session.id, ctx({ apiKeyId: good.id }));
    expect(await check(again.raw!)).toMatchObject({ live: true });
  });

  it('is refused to the revoked key itself', async () => {
    const first = await bind();
    await db.userApiKey.update({ where: { id: keyId }, data: { revokedAt: new Date() } });
    await expect(reissue(first.session.id)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await rows(first.session.id)).toHaveLength(1);
  });

  it('is refused once the holder lost the App and got it back (the door ended it for good)', async () => {
    const first = await bind();
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } });
    await endCredentialsHolderMayNotHold(db as never, holder.id);
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: null } });
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('holder-may-not-hold'));
    expect(await live(first.session.id)).toBe(0);
  });

  it('is refused once the App was uninstalled and reinstalled', async () => {
    const first = await bind();
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    await endCredentialsOfApp(db as never, appId);
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: null } });
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('holder-may-not-hold'));
  });

  it('is refused once the holder may no longer hold the worker, though no door stamped it yet', async () => {
    const first = await bind();
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: holder.id }, data: { deletedAt: new Date() } });
    await expect(reissue(first.session.id)).rejects.toBeTruthy();
    expect(await live(first.session.id)).toBe(0);
    expect(await rows(first.session.id)).toHaveLength(1);
  });

  it('is refused once the worker changed hands, even back to the same person', async () => {
    const first = await bind();
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: other.id, heldAt: new Date() } });
    await db.worker.update({ where: { id: workerId }, data: { heldByUserId: holder.id, heldAt: new Date(Date.now() + 1000) } });
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('hold-changed'));
    expect(await rows(first.session.id)).toHaveLength(1);
  });

  it('is refused on a session that ended: a re-issue never reopens it', async () => {
    const first = await bind();
    await M.endSession({}, { id: first.session.id }, ctx());
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('session-ended'));
  });

  it('is refused on a dormant session, and does not wake it (cor:agt:020:13)', async () => {
    const first = await bind();
    const long = new Date(Date.now() - 100 * 86_400_000);
    await db.$executeRaw`UPDATE sessions SET started_at = ${toNaiveUtc(long)}::timestamp, updated_at = ${toNaiveUtc(long)}::timestamp WHERE id = ${first.session.id}`;
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('session-dormant'));
    expect((await db.session.findUniqueOrThrow({ where: { id: first.session.id } })).updatedAt).toEqual(long);
    expect(await rows(first.session.id)).toHaveLength(1);
  });

  it('is refused for a credential the first switch-on ended: the worker binds again', async () => {
    const saved = process.env.WORKER_SESSION_CREDENTIAL_ENABLED;
    const first = await bind();
    process.env.WORKER_SESSION_CREDENTIAL_ENABLED = 'true';
    try {
      await recordCredentialSwitchOn(db);
      await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('issued-before-switch-on'));
    } finally {
      if (saved === undefined) delete process.env.WORKER_SESSION_CREDENTIAL_ENABLED; else process.env.WORKER_SESSION_CREDENTIAL_ENABLED = saved;
    }
  });

  it('is refused for a session that never had a credential: there is nothing to issue again', async () => {
    const plain = await bind(ctx({ clientId: `run:${generateId()}` })); // a headless run's bind issues none
    expect(plain.raw).toBeNull();
    await expect(reissue(plain.session.id)).rejects.toMatchObject(refusedFor('no-credential'));
  });
});

describe('#8997 delta 5: a host-launched session', () => {
  it('refuses the holder\'s own token asking for its credential', async () => {
    const first = await bind();
    // The launch columns as a host start writes them (chk_sessions_launch: all three or none).
    await db.session.update({ where: { id: first.session.id }, data: { launchHostId: generateId(), launchOperationId: generateId(), launchIssuedBy: 'manager' } });
    await expect(reissue(first.session.id)).rejects.toMatchObject(refusedFor('host-launched'));
    expect(await rows(first.session.id)).toHaveLength(1);
  });
});

describe('#8997: whose session', () => {
  it('answers another person\'s session, and one that does not exist, as not found', async () => {
    const first = await bind();
    await expect(reissue(first.session.id, ctx({ userId: other.id, apiKeyId: undefined, signInId: undefined })))
      .rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_FOUND' } });
    await expect(reissue(generateId())).rejects.toMatchObject({ extensions: { code: 'SESSION_NOT_FOUND' } });
    expect(await rows(first.session.id)).toHaveLength(1);
  });
});

describe('#8997: person-only (QMF: the old credential never earns a new one)', () => {
  it('is on the person-only list', () => {
    expect(PERSON_ONLY_ACTS).toContain('worker-credential.reissue');
  });

  it('refuses a worker session credential asking for its own session or another, and an impersonation', async () => {
    const a = await bind();
    const aRow = (await rows(a.session.id))[0];
    const asCredential = ctx({ apiKeyId: undefined, signInId: undefined, workerCredential: { id: aRow.id, sessionId: a.session.id, workerId } } as Partial<Context>);
    await expect(reissue(a.session.id, asCredential)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    const b = await bind(ctx(), { force: true });
    await expect(reissue(b.session.id, asCredential)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    await expect(reissue(b.session.id, ctx({ impersonation: { adminUserId: other.id } } as unknown as Partial<Context>)))
      .rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await rows(b.session.id)).toHaveLength(1);
  });

  it('refuses a worker that runs on its holder\'s own token with its session named (the person-only gate, not the lineage)', async () => {
    // hrn:node:hadronmemory.com:hadron-server:findings:person-only-door-refuses-only-a-bound-worker: the person's own key,
    // so the request has a lineage; only the worker-bound session row makes it a worker.
    const a = await bind();
    await expect(reissue(a.session.id, ctx({ sessionId: a.session.id }))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await rows(a.session.id)).toHaveLength(1);
  });
});
