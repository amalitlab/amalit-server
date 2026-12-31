/**
 * amalit-server#9839 item 4 (the smaller gaps of #9776, BLIND F11 and F12), pinned:
 *
 *  1. `noticeStatus` of a record is an enum (`AccessEndNoticeStatus`), not a free string; a record with no notice row says UNAVAILABLE.
 *  2. USER_NOT_FOUND, a person with no email (the notice is UNAVAILABLE and nothing is sent), and the retry on
 *     `AuthoritySnapshotStale` (an App the person came to own while the act waited for the anchors is ended too).
 *  3. The email sign-in link of a person whose stored address has capitals is spent (the tokens are stored lower-cased).
 *  4. The raw `UPDATE users` that raises the access number moves `updated_at`.
 *
 * The resolver map and the executed schema, with a real portal sign-in context; no HTTP.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { randomBytes } from 'node:crypto';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { resolvers } = await import('../api/graphql/schema/resolvers.js');
const { typeDefs } = await import('../api/graphql/schema/typeDefs.js');
const { portalPersonCtx } = await import('../../modules/auth/test/portalPerson.js');
const { lockAuthorityAnchors } = await import('../../modules/auth/lib/auth/authorityAnchors.js');
const { endUserAccess } = await import('../../modules/platform/controller/operations/endUserAccess.js');
const { processUserAccessEndNotices } = await import('../../modules/auth/jobs/sendUserDeletionNotices.js');
const { APP_KEY_PREFIX, hashAppKey } = await import('../../modules/auth/middleware/auth.js');

const M = resolvers.Mutation as any;
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

const fieldResolver = (p: unknown, a: any, c: any, i: any) =>
  typeof (resolvers as any)[i.parentType.name]?.[i.fieldName] === 'function'
    ? (resolvers as any)[i.parentType.name][i.fieldName](p, a, c, i)
    : defaultFieldResolver(p, a, c, i);
const run = (source: string, contextValue: unknown) =>
  graphql({ schema: buildSchema(typeDefs as unknown as string), source, contextValue, fieldResolver });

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
    expect(await codeOf(endUserAccess(db, { actorUserId: admin.id, targetUserId: 'no-such-user', reason: 'x' }))).toBe('USER_NOT_FOUND');
    expect(await codeOf(endUserAccess(db, { actorUserId: admin.id, targetUserId: (await mkUser('gone', { deletedAt: new Date() })).id, reason: 'x' }))).toBe('USER_NOT_FOUND');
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
    await isLocked;
    // The act reads the person's Apps (none yet), then waits for the anchor.
    const act = endUserAccess(db, { actorUserId: admin.id, targetUserId: sue.id, reason: 'x' });
    for (let i = 0; i < 200; i++) {
      const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      if (n > 0n) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    release();
    await writer;
    const result = await act;
    expect(result.ended.ownedAppKeys).toBe(1);
    expect((await db.appKey.findFirstOrThrow({ where: { keyHash: hashAppKey(keyRaw) } })).revokedAt).not.toBeNull();
    expect(await db.userAccessEndAudit.count({ where: { targetUserId: sue.id } })).toBe(1);
  });
});

describe('#9839 item 4 (3): the email sign-in link of an address with capitals', () => {
  it('is spent (the link is stored lower-cased, the account keeps its capitals)', async () => {
    const mixed = await mkUser(`mix-${generateId().slice(-6).toLowerCase()}`, { email: 'Mixed.Case@Example.test' });
    const link = await db.emailVerificationToken.create({ data: { email: 'mixed.case@example.test', token: `t-${generateId()}`, expiresAt: new Date(Date.now() + 600_000) } });
    const result = await endAccess(mixed.id);
    expect(result.ended.pendingSignIns).toBe(1);
    expect((await db.emailVerificationToken.findUniqueOrThrow({ where: { id: link.id } })).usedAt).not.toBeNull();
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
