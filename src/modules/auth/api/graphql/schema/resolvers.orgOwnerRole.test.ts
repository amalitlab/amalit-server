import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { waitForLockWaitersBlockedBy, backendPid } from '../../../../../shared/test/lockWait.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// cor:dmo:040:03: only an owner (or a platform admin) gives the owner role, or changes or removes an owner; an
// admin manages admins and below. One check serves the four doors that write an organization role: addOrgMember,
// updateOrgMember, removeOrgMember and createUserInvitation (judged again at acceptance).
const M = resolvers.Mutation as any;
const ctx = (userId: string, extra: Record<string, unknown> = {}): Context =>
  ({ db, userId, roles: ['READER'], ...extra }) as Context;

let orgId: string;
let ownerId: string;
let owner2Id: string;
let adminId: string;
let readerId: string;
let strangerId: string;
let platformId: string;

async function refusal(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error: any) {
    return { code: error.extensions?.code, message: error.message };
  }
  throw new Error('expected a refusal');
}

const rows = () => db.orgMember.findMany({ orderBy: { id: 'asc' } });
const roleOf = async (userId: string) =>
  (await db.orgMember.findFirst({ where: { organizationId: orgId, userId } }))?.role;
const invitations = () => db.userInvitation.count();

beforeEach(async () => {
  await cleanDb(db);
  const users = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => db.user.create({
    data: { id: generateId(), githubId: 610100 + n, githubUsername: `org-owner-role-${n}-${generateId()}` },
  })));
  [ownerId, owner2Id, adminId, readerId, strangerId, platformId] = users.map((u) => u.id);
  await db.user.update({ where: { id: platformId }, data: { roles: ['ADMIN'] } });
  orgId = (await db.organization.create({
    data: { id: generateId(), urn: `org-owner-role-${generateId()}`, name: 'Owner role org' },
  })).id;
  for (const [userId, role] of [[ownerId, 'OWNER'], [owner2Id, 'OWNER'], [adminId, 'ADMIN'], [readerId, 'READER']] as const) {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role } });
  }
});

describe('the owner role is given, changed and removed by an owner or a platform admin', () => {
  describe('addOrgMember', () => {
    it('an admin adding a member as OWNER is FORBIDDEN and writes nothing', async () => {
      const before = await rows();
      expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'OWNER' }, ctx(adminId))))
        .toMatchObject({ code: 'FORBIDDEN' });
      expect(await rows()).toEqual(before);
    });

    it('an admin re-adding a revoked member as OWNER is FORBIDDEN', async () => {
      await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'READER' }, ctx(ownerId));
      await M.removeOrgMember(null, { orgRef: orgId, userRef: strangerId }, ctx(ownerId));
      const before = await rows();
      expect((await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'OWNER' }, ctx(adminId)))).code)
        .toBe('FORBIDDEN');
      expect(await rows()).toEqual(before);
    });

    it('controls: an admin adds ADMIN; an owner and a platform admin add OWNER', async () => {
      expect((await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'ADMIN' }, ctx(adminId))).role).toBe('ADMIN');
      await M.removeOrgMember(null, { orgRef: orgId, userRef: strangerId }, ctx(ownerId));
      expect((await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'OWNER' }, ctx(ownerId))).role).toBe('OWNER');
      await M.removeOrgMember(null, { orgRef: orgId, userRef: strangerId }, ctx(ownerId));
      const platform = ctx(platformId, { roles: ['ADMIN'] });
      expect((await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'OWNER' }, platform)).role).toBe('OWNER');
    });
  });

  describe('updateOrgMember', () => {
    it('an admin making THEMSELVES OWNER is FORBIDDEN', async () => {
      const before = await rows();
      expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: adminId, role: 'OWNER' }, ctx(adminId))))
        .toMatchObject({ code: 'FORBIDDEN' });
      expect(await rows()).toEqual(before);
    });

    it('an admin making ANOTHER member OWNER is FORBIDDEN', async () => {
      const before = await rows();
      expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'OWNER' }, ctx(adminId))))
        .toMatchObject({ code: 'FORBIDDEN' });
      expect(await rows()).toEqual(before);
    });

    it('an admin changing an OWNER to any other role is FORBIDDEN', async () => {
      const before = await rows();
      for (const role of ['ADMIN', 'CONTRIBUTOR', 'READER']) {
        expect((await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: owner2Id, role }, ctx(adminId)))).code)
          .toBe('FORBIDDEN');
      }
      expect(await rows()).toEqual(before);
    });

    it('a caller demoted from OWNER to ADMIN while queued is refused', async () => {
      let release!: () => void;
      let held!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const locked = new Promise<void>((resolve) => { held = resolve; });
      let holderPid!: number;
      const demoter = db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
        holderPid = await backendPid(tx); held();
        await gate;
        await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: owner2Id }, data: { role: 'ADMIN' } });
      }, { timeout: 20_000 });
      // A demoter that fails before it signals must fail the test, not hang it until the timeout.
      await Promise.race([locked, demoter]);
      let outcome: Promise<{ code?: string }> | undefined;
      try {
        outcome = refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'OWNER' }, ctx(owner2Id)));
        await waitForLockWaitersBlockedBy(db, holderPid);
        release();
        await demoter;
        expect((await outcome).code).toBe('FORBIDDEN');
        expect(await roleOf(readerId)).toBe('READER');
      } finally {
        release();
        await Promise.allSettled([demoter, outcome]);
      }
    });

    it('a worker or run acting for an admin holder is refused the same way', async () => {
      const run = ctx(adminId, { clientId: `run:${generateId()}` });
      expect((await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: adminId, role: 'OWNER' }, run))).code)
        .toBe('FORBIDDEN');
      expect((await refusal(() => M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, run))).code).toBe('FORBIDDEN');
      expect(await roleOf(adminId)).toBe('ADMIN');
      expect(await roleOf(owner2Id)).toBe('OWNER');
    });

    it('the refusal reads the same for an owner, a member and a non-member target of an OWNER grant', async () => {
      const seen = await Promise.all([owner2Id, readerId, strangerId].map((userRef) =>
        refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef, role: 'OWNER' }, ctx(adminId)))));
      expect(new Set(seen.map((s) => `${s.code}|${s.message}`)).size).toBe(1);
      expect(seen[0].code).toBe('FORBIDDEN');
    });

    it('controls: an admin manages admins and below; an owner and a platform admin change owners', async () => {
      expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'ADMIN' }, ctx(adminId))).role).toBe('ADMIN');
      expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'CONTRIBUTOR' }, ctx(adminId))).role)
        .toBe('CONTRIBUTOR');
      expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'OWNER' }, ctx(ownerId))).role).toBe('OWNER');
      expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'READER' }, ctx(ownerId))).role).toBe('READER');
      const platform = ctx(platformId, { roles: ['ADMIN'] });
      expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: owner2Id, role: 'ADMIN' }, platform)).role).toBe('ADMIN');
    });

    it('the last-owner guard is judged after the owner check', async () => {
      await M.updateOrgMember(null, { orgRef: orgId, userRef: owner2Id, role: 'ADMIN' }, ctx(ownerId));
      expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: ownerId, role: 'ADMIN' }, ctx(ownerId))))
        .toMatchObject({ code: 'CONFLICT', message: 'Cannot demote the last owner of an organization' });
      expect((await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: ownerId, role: 'ADMIN' }, ctx(adminId)))).code)
        .toBe('FORBIDDEN');
    });
  });

  describe('removeOrgMember', () => {
    it('an admin removing an OWNER is FORBIDDEN', async () => {
      const before = await rows();
      expect(await refusal(() => M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(adminId))))
        .toMatchObject({ code: 'FORBIDDEN' });
      expect(await rows()).toEqual(before);
    });

    it('an admin removing a revoked ex-owner is refused like a live owner', async () => {
      await M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(ownerId));
      const before = await rows();
      expect((await refusal(() => M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(adminId)))).code)
        .toBe('FORBIDDEN');
      expect(await rows()).toEqual(before);
    });

    it('controls: an admin removes a reader; an owner and a platform admin remove an owner', async () => {
      expect(await M.removeOrgMember(null, { orgRef: orgId, userRef: readerId }, ctx(adminId))).toBe(true);
      expect(await M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(ownerId))).toBe(true);
      await M.addOrgMember(null, { orgRef: orgId, userRef: owner2Id, role: 'OWNER' }, ctx(ownerId));
      expect(await M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(platformId, { roles: ['ADMIN'] }))).toBe(true);
    });

    // #6724: the order as built, not law. cor:dmo:040:03 requires both refusals and does not rule which is judged first.
    it('with one owner left, an admin gets FORBIDDEN and the owner removing themselves gets the last-owner CONFLICT', async () => {
      await M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, ctx(ownerId));
      const before = await rows();
      expect(await refusal(() => M.removeOrgMember(null, { orgRef: orgId, userRef: ownerId }, ctx(ownerId))))
        .toMatchObject({ code: 'CONFLICT', message: 'Cannot remove the last owner of an organization' });
      expect((await refusal(() => M.removeOrgMember(null, { orgRef: orgId, userRef: ownerId }, ctx(adminId)))).code)
        .toBe('FORBIDDEN');
      expect(await rows()).toEqual(before);
    });
  });

  describe('invitations', () => {
    const invite = (memberRole: string, as: Context) => M.createUserInvitation(null, { orgRef: orgId, memberRole }, as);

    it('an admin offering OWNER is FORBIDDEN and creates nothing, whatever the other values are', async () => {
      expect((await refusal(() => invite('OWNER', ctx(adminId)))).code).toBe('FORBIDDEN');
      expect((await refusal(() => M.createUserInvitation(
        null, { orgRef: orgId, memberRole: 'OWNER', expiresInDays: -5, maxActivations: 0 }, ctx(adminId),
      ))).code).toBe('FORBIDDEN');
      expect(await invitations()).toBe(0);
    });

    it('controls: an admin offers ADMIN; an owner and a platform admin offer OWNER', async () => {
      expect((await invite('ADMIN', ctx(adminId))).memberRole).toBe('ADMIN');
      expect((await invite('OWNER', ctx(ownerId))).memberRole).toBe('OWNER');
      expect((await invite('OWNER', ctx(platformId, { roles: ['ADMIN'] }))).memberRole).toBe('OWNER');
    });

    it('acceptance compares an OWNER offer with the issuer CURRENT role', async () => {
      const issued = await invite('OWNER', ctx(owner2Id));
      await M.updateOrgMember(null, { orgRef: orgId, userRef: owner2Id, role: 'ADMIN' }, ctx(ownerId));
      expect(await refusal(() => M.acceptInvitation(null, { slug: issued.slug }, ctx(strangerId))))
        .toMatchObject({ code: 'BAD_USER_INPUT', message: 'Invitation has been revoked' });
      expect(await roleOf(strangerId)).toBeUndefined();
    });

    it('controls: an OWNER offer from a still-owner issuer, and an ADMIN offer from an admin issuer, are accepted', async () => {
      const owned = await invite('OWNER', ctx(ownerId));
      expect(await M.acceptInvitation(null, { slug: owned.slug }, ctx(strangerId))).toBe(true);
      expect(await roleOf(strangerId)).toBe('OWNER');
      const adminOffer = await invite('ADMIN', ctx(adminId));
      const newcomer = (await db.user.create({
        data: { id: generateId(), githubId: 610200, githubUsername: `org-owner-role-new-${generateId()}` },
      })).id;
      expect(await M.acceptInvitation(null, { slug: adminOffer.slug }, ctx(newcomer))).toBe(true);
      expect(await roleOf(newcomer)).toBe('ADMIN');
    });

    it('control: an OWNER offer from a platform admin is accepted and stored as OWNER', async () => {
      const offer = await invite('OWNER', ctx(platformId, { roles: ['ADMIN'] }));
      expect(await M.acceptInvitation(null, { slug: offer.slug }, ctx(strangerId))).toBe(true);
      expect(await roleOf(strangerId)).toBe('OWNER');
    });
  });

  // #6724: each door judges the owner check on the transaction's context. A queued membership demotion cannot show
  // that, because the request context re-reads the membership too. The platform role differs: the request context
  // keeps the one it started with, while the transaction's context reads it again from the user row.
  describe('a platform admin whose platform role is withdrawn while the call is queued', () => {
    it.each([
      ['addOrgMember giving OWNER', (as: Context) => M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'OWNER' }, as)],
      ['updateOrgMember giving OWNER', (as: Context) => M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'OWNER' }, as)],
      ['removeOrgMember removing an owner', (as: Context) => M.removeOrgMember(null, { orgRef: orgId, userRef: owner2Id }, as)],
      ['createUserInvitation offering OWNER', (as: Context) => M.createUserInvitation(null, { orgRef: orgId, memberRole: 'OWNER' }, as)],
    ])('%s is FORBIDDEN and writes nothing', async (_door, call) => {
      // The caller is an organization ADMIN, so only the owner check can refuse them.
      await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
      const before = await rows();
      let release!: () => void;
      let held!: (pid: number) => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const locked = new Promise<number>((resolve) => { held = resolve; });
      const holder = db.$transaction(async (tx) => {
        const pid = await backendPid(tx);
        await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
        held(pid);
        await gate;
        await tx.user.update({ where: { id: adminId }, data: { roles: [] } });
      }, { timeout: 20_000 });
      // A holder that fails before it signals must fail the test, not hang it until the timeout.
      const pid = (await Promise.race([locked, holder])) as number;
      let outcome: Promise<{ code?: string }> | undefined;
      try {
        outcome = refusal(() => call(ctx(adminId, { roles: ['ADMIN'] })));
        // Attach a handler now: a call that wrongly succeeds rejects here before the holder has committed.
        outcome.catch(() => {});
        await waitForLockWaitersBlockedBy(db, pid);
        release();
        await holder;
        expect((await outcome).code).toBe('FORBIDDEN');
        expect(await rows()).toEqual(before);
        expect(await invitations()).toBe(0);
      } finally {
        release();
        await Promise.allSettled([holder, outcome]);
      }
    });
  });
});
