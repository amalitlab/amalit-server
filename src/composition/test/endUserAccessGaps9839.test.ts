/**
 * amalit-server#9839 item 4 (the smaller gaps left open by the End access PR #9776), pinned:
 *
 *  1. `noticeStatus` of a record is an enum (`AccessEndNoticeStatus`), not a free string; a record with no notice row says UNAVAILABLE.
 *  2. USER_NOT_FOUND, a person with no email (the notice is UNAVAILABLE and nothing is sent), and the retry on
 *     `AuthoritySnapshotStale` (an App the person came to own while the act waited for the anchors is ended too).
 *  3. The email sign-in links of the person's address are spent whatever their case, and no other person's link is.
 *  4. The raw `UPDATE users` that raises the access number moves `updated_at`.
 *
 * The resolver map and the executed schema (the served one, `servedSchema.ts`), with a real portal sign-in context; no HTTP.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { startServedSchema } = await import('./servedSchema.js');
const { portalPersonCtx } = await import('../../modules/auth/test/portalPerson.js');
const { lockAuthorityAnchors } = await import('../../modules/auth/lib/auth/authorityAnchors.js');
const { endUserAccess } = await import('../../modules/platform/controller/operations/endUserAccess.js');
const { processUserAccessEndNotices } = await import('../../modules/auth/jobs/sendUserDeletionNotices.js');
const { APP_KEY_PREFIX, hashAppKey } = await import('../../modules/auth/middleware/auth.js');

// The door with no post-commit delivery: the states of the notice are set by hand below (amalit-server#9839 item 3 injected the delivery).
const { createEndUserAccessMutations } = await import('../../modules/platform/api/graphql/schema/resolvers.endUserAccess.js');
const M = { ...(resolvers.Mutation as any), ...createEndUserAccessMutations(async () => {}) };
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

// #9872: the executed schema is the one the server serves (the production schema factory under Apollo), not `buildSchema(typeDefs)` with a
// hand-written field resolver: enum value mappings and object resolvers of the served map are in it.
let served: Awaited<ReturnType<typeof startServedSchema>>;
beforeAll(async () => { served = await startServedSchema(); });
afterAll(async () => { await served.stop(); });
const run = (source: string, contextValue: unknown) => served.run(source, contextValue);

let admin: { id: string };
let sue: { id: string; email: string | null };
const mkUser = (handle: string, over: Record<string, unknown> = {}) =>
  db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], ...over } });

beforeEach(async () => {
  await cleanDb(db);
  const tag = generateId().slice(-8).toLowerCase();
  admin = await db.user.create({ data: { id: generateId(), handle: `adm-${tag}`, email: `adm-${tag}@example.test`, roles: ['ADMIN'] } });
  sue = await mkUser(`sue-${tag}`);
});

const endAccess = async (userRef: string) => M.endUserAccess({}, { userRef, reason: 'x' }, await portalPersonCtx(db, admin.id));

describe('#9839 item 4 (1): noticeStatus is an enum', () => {
  it('the schema types it as the non-null enum AccessEndNoticeStatus with the four states of the notice', async () => {
    const res = await run(
      '{ f: __type(name: "UserAccessEndRecord") { fields { name type { kind ofType { kind name } } } } e: __type(name: "AccessEndNoticeStatus") { kind enumValues { name } } }',
      {},
    );
    const field = (res.data as any).f.fields.find((x: { name: string }) => x.name === 'noticeStatus');
    expect(field.type).toEqual({ kind: 'NON_NULL', ofType: { kind: 'ENUM', name: 'AccessEndNoticeStatus' } });
    expect((res.data as any).e.enumValues.map((v: { name: string }) => v.name).sort()).toEqual(['FAILED', 'PENDING', 'SENT', 'UNAVAILABLE']);
  });

  it('each stored state is answered by name through the executed schema; a record with no notice row says UNAVAILABLE', async () => {
    const answers: string[] = [];
    for (const status of ['PENDING', 'SENT', 'FAILED', 'UNAVAILABLE'] as const) {
      const { recordId } = await endAccess(sue.id);
      await db.userAccessEndNotice.update({ where: { auditId: recordId }, data: { status } });
    }
    const { recordId: bare } = await endAccess(sue.id);
    await db.userAccessEndNotice.delete({ where: { auditId: bare } });
    const res = await run(`{ userAccessEndRecords(userRef: "${sue.id}") { id noticeStatus } }`, await portalPersonCtx(db, admin.id));
    expect(res.errors).toBeUndefined();
    for (const r of (res.data as any).userAccessEndRecords as Array<{ id: string; noticeStatus: string }>) answers.push(r.id === bare ? `bare:${r.noticeStatus}` : r.noticeStatus);
    expect(answers.sort()).toEqual(['FAILED', 'PENDING', 'SENT', 'UNAVAILABLE', 'bare:UNAVAILABLE']);
  });
});

describe('#9839 item 4 (2): the paths no test reached', () => {
  it('USER_NOT_FOUND: an administrator ending an account that does not exist; nothing is written', async () => {
    expect(await codeOf(endUserAccess(db, { actorUserId: admin.id, targetUserId: 'no-such-user', reason: 'x', deliverNotices: async () => {} }))).toBe('USER_NOT_FOUND');
    expect(await codeOf(endUserAccess(db, { actorUserId: admin.id, targetUserId: (await mkUser('gone', { deletedAt: new Date() })).id, reason: 'x', deliverNotices: async () => {} }))).toBe('USER_NOT_FOUND');
    expect(await db.userAccessEndAudit.count()).toBe(0);
    expect(await db.userAccessEndNotice.count()).toBe(0);
  });

  it('a person with no email: the notice is UNAVAILABLE with no address, and the sender sends nothing', async () => {
    const nobody = await mkUser(`nobody-${generateId().slice(-6).toLowerCase()}`, { email: null });
    const { recordId, accessEpoch } = await endAccess(nobody.id);
    expect(accessEpoch).toBe(1);
    expect(await db.userAccessEndNotice.findUniqueOrThrow({ where: { auditId: recordId } })).toMatchObject({ status: 'UNAVAILABLE', recipientCiphertext: null });
    const sent: string[] = [];
    await processUserAccessEndNotices(db, { configured: () => true, send: async (to) => { sent.push(to); } });
    expect(sent).toEqual([]);
    expect((await db.userAccessEndNotice.findUniqueOrThrow({ where: { auditId: recordId } })).status).toBe('UNAVAILABLE');
  });

  it('AuthoritySnapshotStale: an App the person came to own while the act waited for the anchors is ended in the retry', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const keyRaw = APP_KEY_PREFIX + randomBytes(32).toString('hex');
    // Another writer holds the person's anchor and makes the person the owner of a new App with a live key, committing last.
    const writer = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: sue.id }], 'exclusive');
      const app = await tx.app.create({ data: { ownerUserId: sue.id, name: 'Late', urn: `${sue.id}:late` } });
      await tx.appKey.create({ data: { appId: app.id, keyHash: hashAppKey(keyRaw), keyPreview: keyRaw.slice(-4), createdBy: sue.id } });
      locked();
      await held;
    }, { timeout: 30_000 });
    await Promise.race([isLocked, writer]);
    // The act reads the person's Apps (none yet), then waits for the anchor. It must be seen waiting, or nothing was raced.
    let attempts = 0;
    const counted = new Proxy(db, { get: (t, k, r) => (k === '$transaction' ? (...a: unknown[]) => { attempts++; return (t.$transaction as (...x: unknown[]) => unknown)(...a); } : Reflect.get(t, k, r)) });
    const act = endUserAccess(counted, { actorUserId: admin.id, targetUserId: sue.id, reason: 'x', deliverNotices: async () => {} });
    let waited = false;
    for (let i = 0; i < 200 && !waited; i++) {
      const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = current_database()`;
      waited = n > 0n;
      if (!waited) await new Promise((r) => setTimeout(r, 50));
    }
    release();
    await writer;
    const result = await act;
    expect(waited, 'the act waited on the person\'s anchor while the writer held it').toBe(true);
    expect(attempts, 'the first attempt went stale and the act ran a second time').toBe(2);
    expect(result.ended.ownedAppKeys).toBe(1);
    expect((await db.appKey.findFirstOrThrow({ where: { keyHash: hashAppKey(keyRaw) } })).revokedAt).not.toBeNull();
    expect(await db.userAccessEndAudit.count({ where: { targetUserId: sue.id } })).toBe(1);
  });
});

describe('#9839 item 4 (3): the email sign-in links of the person\'s address', () => {
  const link = (email: string) => db.emailVerificationToken.create({ data: { email, token: `t-${generateId()}`, expiresAt: new Date(Date.now() + 600_000) } });
  const spent = async (id: string) => (await db.emailVerificationToken.findUniqueOrThrow({ where: { id } })).usedAt !== null;

  it('are spent whatever the case they are stored in, and another person\'s link is not', async () => {
    const mixed = await mkUser(`mix-${generateId().slice(-6).toLowerCase()}`, { email: 'Mixed.Case@Example.test' });
    const lower = await link('mixed.case@example.test');
    const original = await link('Mixed.Case@Example.test');
    const other = await link(sue.email!);
    const result = await endAccess(mixed.id);
    expect(result.ended.pendingSignIns).toBe(2);
    expect(await spent(lower.id)).toBe(true);
    expect(await spent(original.id)).toBe(true);
    expect(await spent(other.id), 'another person\'s unused link stays live').toBe(false);
  });

  it('are matched by equality: _ and % in an address are not wildcards', async () => {
    const under = await mkUser(`un-${generateId().slice(-6).toLowerCase()}`, { email: 'a_b@example.test' });
    const neighbour = await link('axb@example.test');
    const percent = await link('a%@example.test');
    const own = await link('a_b@example.test');
    await endAccess(under.id);
    expect(await spent(own.id)).toBe(true);
    expect(await spent(neighbour.id), 'a_ is not a wildcard').toBe(false);
    expect(await spent(percent.id), '% is not a wildcard').toBe(false);
  });

  it('are spent when the stored address carries padding (the writer lower-cases and does not trim)', async () => {
    const padded = await mkUser(`pad-${generateId().slice(-6).toLowerCase()}`, { email: ' Pad.Me@Example.test ' });
    const l = await link(' pad.me@example.test ');
    await endAccess(padded.id);
    expect(await spent(l.id)).toBe(true);
  });
});

describe('#9839 item 4 (4): the access number moves updated_at', () => {
  it('the row says when the number went up', async () => {
    const before = (await db.user.findUniqueOrThrow({ where: { id: sue.id } })).updatedAt;
    await new Promise((r) => setTimeout(r, 20));
    await endAccess(sue.id);
    const after = await db.user.findUniqueOrThrow({ where: { id: sue.id } });
    expect(after.accessEpoch).toBe(1);
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.getTime());
  });
});
