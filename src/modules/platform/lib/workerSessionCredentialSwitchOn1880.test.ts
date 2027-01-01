/**
 * #1880 (S3): whether this platform accepts a worker session's credential, and since when. The first switch-on ends every
 * credential issued before it, once per platform (the cut-off (b)); a dormant session's credential is refused and not ended.
 */
import { createHash, randomBytes } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';
import { acceptWorkerSessionCredential as accept, recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from './workerSessionCredential.js';

const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = process.env[SWITCH];
const on = () => { process.env[SWITCH] = 'true'; };
const off = () => { delete process.env[SWITCH]; };
let userId: string, appId: string, agentId: string;

beforeEach(async () => {
  off();
  await cleanDb(db);
  resetCredentialSwitchOnMemo();
  userId = (await db.user.create({ data: { handle: `h-${generateId()}`, roles: ['READER'] } })).id;
  const org = await db.organization.create({ data: { name: 'sw', urn: `sw-${generateId()}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `sw.test:${generateId()}` } })).id;
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'E', urn: `hrn:agent:sw:${generateId()}` } })).id;
});
afterEach(() => { if (saved === undefined) off(); else process.env[SWITCH] = saved; });

/** A credential as a bind issues one, on a worker of its own. */
async function issue(session: Record<string, unknown> = {}) {
  const heldAt = new Date(), name = generateId();
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name, slug: name.toLowerCase(), heldByUserId: userId, heldAt } });
  const s = await db.session.create({ data: { id: generateId(), type: 'DEVELOPER', userId, appId, workerId: worker.id, agentId, ...session } as never });
  const raw = `hdr_wsc_${randomBytes(32).toString('hex')}`;
  await db.workerSessionCredential.create({ data: {
    sessionId: s.id, workerId: worker.id, appId, holderUserId: userId, holdAt: heldAt,
    keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(-4), issuedVia: 'bind', lineageKind: 'token',
  } });
  return { raw, sessionId: s.id };
}
const reason = async (sessionId: string) => (await db.workerSessionCredential.findFirstOrThrow({ where: { sessionId } })).revokedReason;

describe('#1880 S3: the switch', () => {
  it('off: refuses a live credential, ends nothing and records nothing', async () => {
    const { raw, sessionId } = await issue();
    for (const value of [undefined, 'TRUE', '1', ' true']) {
      if (value === undefined) off(); else process.env[SWITCH] = value;
      expect(await accept(db, raw)).toMatchObject({ live: false });
      expect(await recordCredentialSwitchOn(db)).toBeNull();
    }
    expect(await reason(sessionId)).toBeNull();
    expect(await db.workerSessionCredentialSwitchOn.count()).toBe(0);
  });
});

describe('#1880 S3: the first switch-on', () => {
  it('ends every credential issued before it, though its holder never lost access, and accepts one issued after', async () => {
    const before = await issue();
    on();
    expect(await recordCredentialSwitchOn(db)).toEqual({ ended: 1 });
    expect(await accept(db, before.raw)).toEqual({ live: false, reason: 'issued-before-switch-on' });
    const after = await issue();
    expect(await accept(db, after.raw)).toMatchObject({ live: true, credential: { sessionId: after.sessionId, appId, holderUserId: userId } });
  });

  it('is made by the first presentation when the start could not record it', async () => {
    const before = await issue();
    on();
    expect(await accept(db, before.raw)).toEqual({ live: false, reason: 'issued-before-switch-on' });
  });

  it('happens once: a restart, and the switch turned off and on again, end nothing', async () => {
    on();
    await recordCredentialSwitchOn(db);
    const { firstOnAt } = await db.workerSessionCredentialSwitchOn.findFirstOrThrow();
    const { raw } = await issue();
    expect(await recordCredentialSwitchOn(db)).toEqual({ ended: 0 });
    off();
    expect(await accept(db, raw)).toMatchObject({ live: false });
    on();
    expect(await recordCredentialSwitchOn(db)).toEqual({ ended: 0 });
    expect(await accept(db, raw)).toMatchObject({ live: true });
    expect(await db.workerSessionCredentialSwitchOn.findMany()).toEqual([{ id: 'platform', firstOnAt }]);
  });

  it('two servers starting at once record it once', async () => {
    await issue(); await issue();
    on();
    const done = await Promise.all([recordCredentialSwitchOn(db), recordCredentialSwitchOn(db)]);
    expect(done.map((d) => d!.ended).sort()).toEqual([0, 2]);
  });

  it('a server that looked before another recorded it ends nothing issued since', async () => {
    on();
    await recordCredentialSwitchOn(db);
    const { raw } = await issue();
    // The late server's first look, made before the record above existed; everything after it is the real database.
    const late = { workerSessionCredentialSwitchOn: { findUnique: async () => null }, $transaction: db.$transaction.bind(db) } as unknown as typeof db;
    expect(await recordCredentialSwitchOn(late)).toEqual({ ended: 0 });
    expect(await accept(db, raw)).toMatchObject({ live: true });
  });

  it('waits for a bind that is issuing one, and ends that one too', async () => {
    on();
    const { raw } = await issue();
    await db.workerSessionCredential.deleteMany();
    const s = await db.session.findFirstOrThrow({ where: { appId } });
    let recorded: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await tx.workerSessionCredential.create({ data: {
        sessionId: s.id, workerId: s.workerId!, appId, holderUserId: userId, holdAt: null,
        keyHash: createHash('sha256').update(raw).digest('hex'), keyPreview: raw.slice(-4), issuedVia: 'bind', lineageKind: 'token',
      } });
      recorded = recordCredentialSwitchOn(db);
      // Held up by this transaction: wait until the database shows it blocked, never a fixed time.
      await expect.poll(async () => (await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks WHERE relation = 'worker_session_credentials'::regclass AND NOT granted`)[0].n, { timeout: 4000 }).toBe(1n);
    });
    expect(await recorded).toEqual({ ended: 1 });
  });
});

describe('#1880 S3: a dormant session (cor:agt:020:13)', () => {
  it('is refused, not woken and not ended', async () => {
    on();
    await recordCredentialSwitchOn(db);
    const long = new Date(Date.now() - 100 * 86_400_000);
    const { raw, sessionId } = await issue({ startedAt: long });
    await db.$executeRaw`UPDATE sessions SET updated_at = ${long} WHERE id = ${sessionId}`;
    const updatedAt = async () => (await db.session.findUniqueOrThrow({ where: { id: sessionId } })).updatedAt;
    const before = await updatedAt();
    expect(await accept(db, raw)).toEqual({ live: false, reason: 'session-dormant' });
    expect(await reason(sessionId)).toBeNull();
    expect(await updatedAt()).toEqual(before);
  });
});
