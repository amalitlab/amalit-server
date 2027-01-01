/**
 * amalit-server#9839 item 1 (hrn:node:hadronmemory.com:specs:cor:aut:020:05, QASE answer a): when an account is erased while its
 * access-ended notice still waits, the notice is not sent and the address in it is removed. The rule is built in the deletion's own
 * transaction: every PENDING notice whose audit names the erased person is FAILED, with `recipientCiphertext`, `leaseUntil` and
 * `claimToken` cleared. The audit row stays (the record outlives the account). Another person's notice, and a notice that is no longer
 * PENDING, are left as they are. A merge leaves a waiting notice alone: it does not run the erasure (pinned below). A person erased while
 * a send is already in flight is the one case where the mail still goes: the send's own acknowledgement ends the row SENT, with no address.
 *
 * Real database; the sender is a stub, the delivery after the act fails.
 */
import { beforeEach, describe, expect, it } from 'vitest';

const { db } = await import('../../shared/integrations/db/client.js');
const { generateId } = await import('../../shared/lib/id.js');
const { cleanDb } = await import('../../shared/test/helpers.js');
const { endUserAccess } = await import('../../modules/platform/controller/operations/endUserAccess.js');
const { deleteUserAccount } = await import('../../modules/auth/controller/operations/deleteUser.js');
const { mergeUsers } = await import('../../modules/auth/test/mergeConsent.js');
const { processUserAccessEndNotices } = await import('../../modules/auth/jobs/sendUserDeletionNotices.js');

let admin: { id: string };
let sue: { id: string; email: string | null };
let tom: { id: string; email: string | null };
const mkUser = (handle: string, over: Record<string, unknown> = {}) =>
  db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: ['READER'], ...over } });

beforeEach(async () => {
  await cleanDb(db);
  const tag = generateId().slice(-8).toLowerCase();
  admin = await db.user.create({ data: { id: generateId(), handle: `adm-${tag}`, email: `adm-${tag}@example.test`, roles: ['ADMIN'] } });
  sue = await mkUser(`sue-${tag}`);
  tom = await mkUser(`tom-${tag}`);
});

/** End access with the delivery after the commit failing: the notice stays PENDING with its encrypted address. */
const endAccessDeliveryFails = (targetUserId: string) =>
  endUserAccess(db, { actorUserId: admin.id, targetUserId, reason: 'x', deliverNotices: async () => { throw new Error('mail is down'); } });
const noticeOf = async (targetUserId: string) => {
  const audit = await db.userAccessEndAudit.findFirstOrThrow({ where: { targetUserId }, include: { notice: true } });
  return audit.notice!;
};
const sentTo = async () => {
  const sent: string[] = [];
  await processUserAccessEndNotices(db, { configured: () => true, send: async (to) => { sent.push(to); } });
  return sent;
};

describe('#9839 item 1: erasing a person settles the notice that still waits', () => {
  it('end access with the sender failing, erase the person, run the sender: nothing is sent, no address is left, the audit row stays', async () => {
    await endAccessDeliveryFails(sue.id);
    const before = await noticeOf(sue.id);
    expect(before.status).toBe('PENDING');
    expect(before.recipientCiphertext).not.toBeNull();

    await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erasure after an End access' });

    const after = await noticeOf(sue.id);
    expect(after).toMatchObject({ status: 'FAILED', recipientCiphertext: null, leaseUntil: null, claimToken: null });
    // The sender finds nothing to send: not to the erased address, not to any.
    expect(await sentTo()).toEqual([]);
    // No address is left anywhere in the row, and the audit stays.
    // The stored value is the encrypted address, so the plain address never appears in a dump; what must be gone is that ciphertext.
    expect(JSON.stringify(await db.userAccessEndNotice.findMany())).not.toContain(before.recipientCiphertext!);
    expect(await db.userAccessEndAudit.count({ where: { targetUserId: sue.id } })).toBe(1);
  });

  it('a lease or a claim the sender held is cleared with the address', async () => {
    await endAccessDeliveryFails(sue.id);
    const n = await noticeOf(sue.id);
    await db.userAccessEndNotice.update({ where: { auditId: n.auditId }, data: { leaseUntil: new Date(Date.now() + 60_000), claimToken: 'claim-1' } });
    await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erasure while claimed' });
    expect(await noticeOf(sue.id)).toMatchObject({ status: 'FAILED', recipientCiphertext: null, leaseUntil: null, claimToken: null });
  });

  it('every waiting notice of the person is settled, and another person\'s notice is left waiting', async () => {
    await endAccessDeliveryFails(sue.id);
    await endAccessDeliveryFails(sue.id);
    await endAccessDeliveryFails(tom.id);
    await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erasure' });
    const sues = await db.userAccessEndNotice.findMany({ where: { audit: { targetUserId: sue.id } } });
    expect(sues.map((n) => n.status)).toEqual(['FAILED', 'FAILED']);
    expect(sues.every((n) => n.recipientCiphertext === null)).toBe(true);
    const toms = await noticeOf(tom.id);
    expect(toms.status).toBe('PENDING');
    expect(toms.recipientCiphertext).not.toBeNull();
    expect(await sentTo()).toEqual([tom.email]);
  });

  it('a notice that was already sent stays sent; its audit too', async () => {
    await endAccessDeliveryFails(sue.id);
    const n = await noticeOf(sue.id);
    await db.userAccessEndNotice.update({ where: { auditId: n.auditId }, data: { status: 'SENT', recipientCiphertext: null } });
    await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erasure after it was sent' });
    expect((await noticeOf(sue.id)).status).toBe('SENT');
  });

  it('a send already in flight when the person is erased is delivered, and the row ends SENT with no address (it cannot be recalled)', async () => {
    await endAccessDeliveryFails(sue.id);
    const sent: string[] = [];
    await processUserAccessEndNotices(db, {
      configured: () => true,
      send: async (to) => {
        sent.push(to);
        // The person is erased while the send is in the air: the notice is FAILED with the address cleared, then the send returns.
        await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erased during the send' });
      },
    });
    expect(sent).toEqual([sue.email]);
    expect(await noticeOf(sue.id)).toMatchObject({ status: 'SENT', recipientCiphertext: null, leaseUntil: null, claimToken: null });
    expect(JSON.stringify(await db.userAccessEndNotice.findMany())).not.toContain(sue.email!);
    expect(await db.userAccessEndAudit.count({ where: { targetUserId: sue.id } })).toBe(1);
  });

  it('a merge leaves a waiting notice alone: the source person\'s notice stays PENDING with its address', async () => {
    await endAccessDeliveryFails(sue.id);
    await mergeUsers(db, { sourceUserId: sue.id, targetUserId: tom.id, actorUserId: admin.id } as never);
    const n = await noticeOf(sue.id);
    expect(n.status).toBe('PENDING');
    expect(n.recipientCiphertext).not.toBeNull();
  });

  it('the scope is the erased person as the TARGET: a notice the erased administrator caused for someone else stays PENDING and is sent', async () => {
    const admin2 = await db.user.create({ data: { id: generateId(), handle: `adm2-${generateId().slice(-8).toLowerCase()}`, email: `adm2-${generateId().slice(-8)}@example.test`, roles: ['ADMIN'] } });
    await endAccessDeliveryFails(sue.id); // the actor is `admin`
    await deleteUserAccount(db, { targetUserId: admin.id, actorUserId: admin2.id, reason: 'erasing the administrator who ended Sue\'s access' });
    const n = await noticeOf(sue.id);
    expect(n.status).toBe('PENDING');
    expect(n.recipientCiphertext).not.toBeNull();
    expect(await sentTo()).toEqual([sue.email]);
  });

  it('a notice that is not PENDING stays as it is, FAILED and UNAVAILABLE as much as SENT; only the waiting one is settled', async () => {
    for (let i = 0; i < 4; i += 1) await endAccessDeliveryFails(sue.id);
    const ns = await db.userAccessEndNotice.findMany({ where: { audit: { targetUserId: sue.id } }, orderBy: { createdAt: 'asc' } });
    const states = ['SENT', 'FAILED', 'UNAVAILABLE'] as const;
    for (const [i, s] of states.entries()) await db.userAccessEndNotice.update({ where: { auditId: ns[i]!.auditId }, data: { status: s, recipientCiphertext: null } });
    await deleteUserAccount(db, { targetUserId: sue.id, actorUserId: admin.id, reason: 'erasure with every state' });
    const after = await db.userAccessEndNotice.findMany({ where: { audit: { targetUserId: sue.id } }, orderBy: { createdAt: 'asc' } });
    expect(after.map((n) => n.status)).toEqual(['SENT', 'FAILED', 'UNAVAILABLE', 'FAILED']);
    expect(after[3]).toMatchObject({ recipientCiphertext: null, leaseUntil: null, claimToken: null });
    expect(after[2]!.status).toBe('UNAVAILABLE');
  });

  it('a person erased with no notice waiting erases as before', async () => {
    await deleteUserAccount(db, { targetUserId: tom.id, actorUserId: admin.id, reason: 'no End access before' });
    expect(await db.userAccessEndNotice.count()).toBe(0);
    expect(await db.user.count({ where: { id: tom.id, deletedAt: { not: null } } })).toBe(1);
  });
});
