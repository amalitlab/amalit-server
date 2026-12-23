import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { managesOrgOnlyByPlatformRole } from '../../modules/auth/lib/auth/platformRoleAloneOnOrg.js';

// #7261 (cor:acl:010:01, "An admin never lets themselves in", QLY = A): a platform ADMIN or OWNER whose only claim on an
// organization is the platform role may add or move others, but may not make themselves a member, raise their own role,
// or accept the invitation they issued; any change of their own role is refused, lowering included. A real ADMIN or OWNER
// membership of the organization keeps today's behaviour, except that their own change to or from OWNER is judged on their
// organization role alone: an ADMIN cannot raise themselves to OWNER and an OWNER may step down, unless they are the last owner.
// References name the findings a test answers: `#7261 P2-1` is a finding of the #7261 review, `#7665 item N` an item of the
// #7665 issue, `#7788 FN` a finding a review seat (one of the PR's reviewers) recorded on #7774. A title that answers more
// than one names each, as `(#7665 item 1; #7788 F4, F7)`.
const M = resolvers.Mutation as any;
const ctx = (userId: string, roles: string[] = ['READER'], extra: Record<string, unknown> = {}): Context =>
  ({ db, userId, roles, ...extra }) as Context;

let orgId: string;
let orgAdminId: string;
let readerId: string;
let strangerId: string;
let platformAdminId: string; // platform ADMIN, no membership
let platformOwnerId: string; // platform OWNER, no membership
let platformReaderId: string; // platform ADMIN, a READER member
let platformOrgAdminId: string; // platform ADMIN and a real org ADMIN
let platformOrgOwnerId: string; // platform OWNER and a real org OWNER

async function refusal(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error: any) {
    return { code: error.extensions?.code, message: error.message };
  }
  throw new Error('expected a refusal');
}

const members = () => db.orgMember.findMany({ orderBy: { id: 'asc' } });
const roleOf = async (userId: string) =>
  (await db.orgMember.findFirst({ where: { organizationId: orgId, userId, deletedAt: null } }))?.role ?? null;
const activations = () => db.userInvitationActivation.count();

let extraUsers = 0;
/** A user made inside a test, with a githubId of its own that cannot meet the fixture's (726101-726108). */
async function extraUser(roles: string[]): Promise<string> {
  extraUsers += 1;
  return (await db.user.create({ data: { id: generateId(), githubId: 726200 + extraUsers, githubUsername: `org-self-admission-x${extraUsers}-${generateId()}`, roles: roles as any } })).id;
}

/**
 * A request-time snapshot: the caller's own membership read in this organization answers `row`, whatever the live table says;
 * every other read, of anyone else's membership included, is real. `state.reads` counts the answered reads.
 */
function staleMembership(userId: string, roles: string[], row: Record<string, unknown>) {
  const state = { reads: 0 };
  const stale = ctx(userId, roles, {
    db: new Proxy(db, {
      get(target, prop) {
        const value = (target as any)[prop];
        if (prop !== 'orgMember') return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value, {
          get: (m, q) => {
            if (q !== 'findFirst') return typeof m[q] === 'function' ? m[q].bind(m) : m[q];
            return (args: any) => {
              if (args?.where?.organizationId === orgId && args?.where?.userId === userId) { state.reads += 1; return Promise.resolve(row); }
              return m.findFirst(args);
            };
          },
        });
      },
    }),
  });
  return { stale, state };
}

beforeEach(async () => {
  await cleanDb(db);
  extraUsers = 0;
  const users = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map((n) => db.user.create({
    data: { id: generateId(), githubId: 726100 + n, githubUsername: `org-self-admission-${n}-${generateId()}` },
  })));
  [orgAdminId, readerId, strangerId, platformAdminId, platformOwnerId, platformReaderId, platformOrgAdminId, platformOrgOwnerId] =
    users.map((u) => u.id);
  await db.user.update({ where: { id: platformAdminId }, data: { roles: ['ADMIN'] } });
  await db.user.update({ where: { id: platformOwnerId }, data: { roles: ['OWNER'] } });
  await db.user.update({ where: { id: platformReaderId }, data: { roles: ['ADMIN'] } });
  await db.user.update({ where: { id: platformOrgAdminId }, data: { roles: ['ADMIN'] } });
  await db.user.update({ where: { id: platformOrgOwnerId }, data: { roles: ['OWNER'] } });
  orgId = (await db.organization.create({
    data: { id: generateId(), urn: `org-self-admission-${generateId()}`, name: 'Self admission org' },
  })).id;
  for (const [userId, role] of [
    [orgAdminId, 'ADMIN'], [readerId, 'READER'], [platformReaderId, 'READER'],
    [platformOrgAdminId, 'ADMIN'], [platformOrgOwnerId, 'OWNER'],
  ] as const) {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId, role } });
  }
});

const PLATFORM_ONLY = [
  ['a platform ADMIN with no membership', () => ({ id: platformAdminId, roles: ['ADMIN'] })],
  ['a platform OWNER with no membership', () => ({ id: platformOwnerId, roles: ['OWNER'] })],
] as const;

describe('addOrgMember: the platform role alone does not admit the caller', () => {
  it.each(PLATFORM_ONLY)('%s adding themselves is FORBIDDEN, whatever the role, and writes nothing', async (_l, who) => {
    const { id, roles } = who();
    const before = await members();
    for (const role of ['READER', 'CONTRIBUTOR', 'ADMIN', 'OWNER']) {
      expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: id, role }, ctx(id, roles))))
        .toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await members()).toEqual(before);
  });

  it('the refusal is the one a caller with no claim at all gets', async () => {
    const own = await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'READER' }, ctx(platformAdminId, ['ADMIN'])));
    const none = await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'READER' }, ctx(strangerId)));
    expect(own).toEqual(none);
  });

  it('a revoked membership does not let the caller back in either', async () => {
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: platformAdminId, role: 'ADMIN', deletedAt: new Date() } });
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'ADMIN' }, ctx(platformAdminId, ['ADMIN']))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await roleOf(platformAdminId)).toBeNull();
  });

  it('controls: a platform admin still adds ANOTHER person, and a real org ADMIN or OWNER who is also a platform admin is unaffected', async () => {
    expect((await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'READER' }, ctx(platformAdminId, ['ADMIN']))).role).toBe('READER');
    await M.removeOrgMember(null, { orgRef: orgId, userRef: strangerId }, ctx(platformAdminId, ['ADMIN']));
    // A real ADMIN/OWNER membership is judged as before: re-adding oneself is the ordinary "already a member" answer, not the new refusal.
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformOrgAdminId, role: 'READER' }, ctx(platformOrgAdminId, ['ADMIN']))))
      .toMatchObject({ code: 'CONFLICT' });
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformOrgOwnerId, role: 'READER' }, ctx(platformOrgOwnerId, ['OWNER']))))
      .toMatchObject({ code: 'CONFLICT' });
    expect((await M.addOrgMember(null, { orgRef: orgId, userRef: strangerId, role: 'CONTRIBUTOR' }, ctx(orgAdminId))).role).toBe('CONTRIBUTOR');
  });

  it('is judged again inside the transaction, on the live membership', async () => {
    // The request-time read still sees a real ADMIN membership (a stale snapshot); the transaction reads the truth: none.
    const { stale, state } = staleMembership(platformAdminId, ['ADMIN'], { userId: platformAdminId, role: 'ADMIN' });
    // The request-time check admits on that snapshot, so a refusal can only come from the check inside the transaction.
    expect(await managesOrgOnlyByPlatformRole(stale, orgId), 'the request-time check admits').toBe(false);
    const before = await members();
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'READER' }, stale)))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(state.reads, 'the stale snapshot was read').toBeGreaterThan(0);
    expect(await members()).toEqual(before);
  });
});

describe('updateOrgMember: the platform role alone does not raise the caller\'s own role', () => {
  it('a platform admin who is only a READER member cannot raise themselves, to any role', async () => {
    for (const role of ['CONTRIBUTOR', 'ADMIN', 'OWNER']) {
      expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformReaderId, role }, ctx(platformReaderId, ['ADMIN']))))
        .toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await roleOf(platformReaderId)).toBe('READER');
  });

  it('is judged again inside the transaction, on the live membership', async () => {
    // The stale snapshot shows a real ADMIN membership; the live one is READER.
    const { stale, state } = staleMembership(platformReaderId, ['ADMIN'], { userId: platformReaderId, role: 'ADMIN' });
    expect(await managesOrgOnlyByPlatformRole(stale, orgId), 'the request-time check admits').toBe(false);
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformReaderId, role: 'ADMIN' }, stale)))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(state.reads, 'the stale snapshot was read').toBeGreaterThan(0);
    expect(await roleOf(platformReaderId)).toBe('READER');
  });

  it('controls: they still re-role ANOTHER member, and a real org ADMIN or OWNER who is also a platform admin changes their own role as before', async () => {
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'CONTRIBUTOR' }, ctx(platformReaderId, ['ADMIN']))).role).toBe('CONTRIBUTOR');
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgAdminId, role: 'CONTRIBUTOR' }, ctx(platformOrgAdminId, ['ADMIN']))).role).toBe('CONTRIBUTOR');
    expect(await roleOf(platformOrgAdminId)).toBe('CONTRIBUTOR');
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: orgAdminId, role: 'CONTRIBUTOR' }, ctx(orgAdminId))).role).toBe('CONTRIBUTOR');
  });

  it('a real org ADMIN who is also a platform admin cannot raise themselves to OWNER through the platform role (#7261 P2-1)', async () => {
    const plain = await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: orgAdminId, role: 'OWNER' }, ctx(orgAdminId)));
    const both = await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgAdminId, role: 'OWNER' }, ctx(platformOrgAdminId, ['ADMIN'])));
    expect(both).toMatchObject({ code: 'FORBIDDEN' });
    expect(both).toEqual(plain);
    expect(await roleOf(platformOrgAdminId)).toBe('ADMIN');
  });

  it('a platform admin who is a real org ADMIN still raises ANOTHER member to OWNER, and a real OWNER still steps down', async () => {
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: orgAdminId, role: 'OWNER' }, ctx(platformOrgAdminId, ['ADMIN']))).role).toBe('OWNER');
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgOwnerId, role: 'ADMIN' }, ctx(platformOrgOwnerId, ['OWNER']))).role).toBe('ADMIN');
  });

  it.each(['ADMIN', 'OWNER'] as const)('lowering their own role is refused too, for a platform %s who is a CONTRIBUTOR member, and leaving stays allowed (#7665 item 1; #7788 F4, F7)', async (platformRole) => {
    const id = await extraUser([platformRole]);
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: id, role: 'CONTRIBUTOR' } });
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: id, role: 'READER' }, ctx(id, [platformRole]))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await roleOf(id)).toBe('CONTRIBUTOR');
    // The other half of the same rule, stated beside it: any member may leave, whatever their role, so the step-down is refused
    // and leaving is not (cor:dmo:040:03 QAW).
    await M.removeOrgMember(null, { orgRef: orgId, userRef: id }, ctx(id, [platformRole]));
    expect(await roleOf(id)).toBeNull();
    // A platform role passes the ADMIN gate of removeOrgMember on its own, so the leave above does not show the rule. A
    // CONTRIBUTOR member with no platform role has only the any-member-may-leave rule to go by.
    const plainMember = await extraUser(['READER']);
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: plainMember, role: 'CONTRIBUTOR' } });
    await M.removeOrgMember(null, { orgRef: orgId, userRef: plainMember }, ctx(plainMember));
    expect(await roleOf(plainMember)).toBeNull();
  });

  it('a platform admin with no membership at all is refused FORBIDDEN, not NOT_FOUND, when they change their own role (#7788 F4)', async () => {
    for (const role of ['READER', 'ADMIN']) {
      expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role }, ctx(platformAdminId, ['ADMIN']))))
        .toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(await roleOf(platformAdminId)).toBeNull();
  });

  it('a platform OWNER who is a real org ADMIN cannot raise themselves to OWNER either (#7665 item 6)', async () => {
    const id = await extraUser(['OWNER']);
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: id, role: 'ADMIN' } });
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: id, role: 'OWNER' }, ctx(id, ['OWNER']))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await roleOf(id)).toBe('ADMIN');
  });

  it('a real OWNER who also holds the platform OWNER role may step down, unless they are the last owner (#7788 F5)', async () => {
    // The fixture's only OWNER is platformOrgOwnerId: the last-owner guard refuses their own step-down.
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgOwnerId, role: 'ADMIN' }, ctx(platformOrgOwnerId, ['OWNER']))))
      .toMatchObject({ code: 'CONFLICT' });
    expect(await roleOf(platformOrgOwnerId)).toBe('OWNER');
    // With a second owner they may.
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: orgAdminId } }, data: { role: 'OWNER' } });
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgOwnerId, role: 'ADMIN' }, ctx(platformOrgOwnerId, ['OWNER']))).role).toBe('ADMIN');
  });

  it('the own-change OWNER check is judged inside the transaction, on the live role (#7665 item 6)', async () => {
    // The own-change OWNER check exists only inside the transaction, where the live role is ADMIN and the platform role does
    // not count for the caller's own change. Only the caller's own membership read is stubbed, to show an OWNER member: a check
    // moved before the transaction would read that stale row and let the raise through, so this test fails for it. The refusal
    // equals the one an organization ADMIN without the platform role gets, so it came from the role gate and not from a
    // stubbed read going wrong; `state.reads` shows the stub was in play.
    const plain = await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: orgAdminId, role: 'OWNER' }, ctx(orgAdminId)));
    expect(plain, 'the organization ADMIN\'s own raise is refused by the role gate').toMatchObject({ code: 'FORBIDDEN' });
    const { stale, state } = staleMembership(platformOrgAdminId, ['ADMIN'], { userId: platformOrgAdminId, role: 'OWNER' });
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgAdminId, role: 'OWNER' }, stale)))
      .toEqual(plain);
    expect(state.reads).toBeGreaterThan(0);
    expect(await roleOf(platformOrgAdminId)).toBe('ADMIN');
  });

  it('control: leaving is unchanged, a platform admin who is a READER member may remove their own membership', async () => {
    await M.removeOrgMember(null, { orgRef: orgId, userRef: platformReaderId }, ctx(platformReaderId, ['ADMIN']));
    expect(await roleOf(platformReaderId)).toBeNull();
  });
});

describe('createUserInvitation and acceptInvitation: the platform role alone does not admit the issuer', () => {
  it('a platform admin may issue an invitation for others, but not accept their own', async () => {
    const invite = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'ADMIN' }, ctx(platformAdminId, ['ADMIN']));
    expect(invite.slug).toBeTruthy();
    const before = await members();
    expect(await refusal(() => M.acceptInvitation(null, { slug: invite.slug }, ctx(platformAdminId, ['ADMIN']))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await members()).toEqual(before);
    expect(await activations()).toBe(0);
    // Another person accepts it as before.
    expect(await M.acceptInvitation(null, { slug: invite.slug }, ctx(strangerId))).toBe(true);
    expect(await roleOf(strangerId)).toBe('ADMIN');
  });

  it('a platform admin who is a READER member is refused accepting their own higher-role invitation, and stays a READER (#7665 item 2)', async () => {
    const invite = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'ADMIN' }, ctx(platformReaderId, ['ADMIN']));
    const before = await members();
    expect(await refusal(() => M.acceptInvitation(null, { slug: invite.slug }, ctx(platformReaderId, ['ADMIN']))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await members()).toEqual(before);
    expect(await roleOf(platformReaderId)).toBe('READER');
    expect(await activations()).toBe(0);
  });

  it('a platform OWNER is refused the same way', async () => {
    const invite = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'READER' }, ctx(platformOwnerId, ['OWNER']));
    expect(await refusal(() => M.acceptInvitation(null, { slug: invite.slug }, ctx(platformOwnerId, ['OWNER']))))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await roleOf(platformOwnerId)).toBeNull();
  });

  it('controls: a real org ADMIN issuing and a platform admin accepting an invitation of ANOTHER issuer are unaffected', async () => {
    const byAdmin = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'READER' }, ctx(orgAdminId));
    expect(await M.acceptInvitation(null, { slug: byAdmin.slug }, ctx(platformAdminId, ['ADMIN']))).toBe(true);
    expect(await roleOf(platformAdminId)).toBe('READER');
  });

  it('a platform admin who is a READER member accepts another issuer\'s higher-role invitation: it succeeds and the role stays READER (#7788 F4)', async () => {
    const byAdmin = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'ADMIN' }, ctx(orgAdminId));
    expect(await M.acceptInvitation(null, { slug: byAdmin.slug }, ctx(platformReaderId, ['ADMIN']))).toBe(true);
    expect(await roleOf(platformReaderId)).toBe('READER');
    // The acceptance was recorded, and the invitation is used up for this person: a second one is refused.
    expect(await db.userInvitationActivation.count({ where: { invitation: { slug: byAdmin.slug }, userId: platformReaderId } })).toBe(1);
    expect(await refusal(() => M.acceptInvitation(null, { slug: byAdmin.slug }, ctx(platformReaderId, ['ADMIN']))))
      .toMatchObject({ code: 'CONFLICT', message: 'You have already accepted this invitation' });
  });

  it('control: an issuer who is a real org ADMIN and a platform admin accepts their own invitation as before (already a member: no change)', async () => {
    const invite = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'READER' }, ctx(platformOrgAdminId, ['ADMIN']));
    expect(await M.acceptInvitation(null, { slug: invite.slug }, ctx(platformOrgAdminId, ['ADMIN']))).toBe(true);
    expect(await roleOf(platformOrgAdminId)).toBe('ADMIN');
  });
});

describe('managesOrgOnlyByPlatformRole (#7665 item 3; #7788 F3)', () => {
  /** `managesOrgOnlyByPlatformRole` for a caller with these roles, on the shared client. */
  const onlyByPlatformRole = (userId: string, roles: string[], over: Record<string, unknown> = {}) =>
    managesOrgOnlyByPlatformRole({ db, userId, roles, ...over } as any, orgId);

  it('is false for an impersonated session even when the token carries the platform role', async () => {
    const impersonation = { adminUserId: strangerId, targetUserId: platformAdminId, orgId };
    // Positive control: the same caller acting as themselves is true, so the false below comes from the impersonation.
    expect(await onlyByPlatformRole(platformAdminId, ['ADMIN'])).toBe(true);
    expect(await onlyByPlatformRole(platformAdminId, ['ADMIN'], { impersonation })).toBe(false);
  });

  it('is true for a platform admin or owner with no live ADMIN or OWNER membership: none at all, a READER one, or a soft-deleted ADMIN one', async () => {
    const none = await extraUser(['ADMIN']);
    const reader = await extraUser(['OWNER']);
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: reader, role: 'READER' } });
    const gone = await extraUser(['ADMIN']);
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: gone, role: 'ADMIN', deletedAt: new Date() } });
    expect(await onlyByPlatformRole(none, ['ADMIN'])).toBe(true);
    expect(await onlyByPlatformRole(reader, ['OWNER'])).toBe(true);
    expect(await onlyByPlatformRole(gone, ['ADMIN'])).toBe(true);
  });

  it('is false for a live ADMIN or OWNER membership, and for a caller without the platform role or without a user', async () => {
    expect(await onlyByPlatformRole(platformOrgAdminId, ['ADMIN'])).toBe(false);
    expect(await onlyByPlatformRole(platformOrgOwnerId, ['OWNER'])).toBe(false);
    expect(await onlyByPlatformRole(strangerId, ['READER'])).toBe(false);
    expect(await onlyByPlatformRole(orgAdminId, ['READER'])).toBe(false);
    expect(await managesOrgOnlyByPlatformRole({ db, roles: ['ADMIN'] } as any, orgId)).toBe(false);
  });

  it('decides on the live rows when given a transaction context, not on an earlier read', async () => {
    await db.$transaction(async (tx) => {
      expect(await managesOrgOnlyByPlatformRole({ db: tx, userId: platformOrgAdminId, roles: ['ADMIN'] } as any, orgId)).toBe(false);
      await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: platformOrgAdminId }, data: { deletedAt: new Date() } });
      expect(await managesOrgOnlyByPlatformRole({ db: tx, userId: platformOrgAdminId, roles: ['ADMIN'] } as any, orgId)).toBe(true);
    });
  });
});

describe('an impersonated session is judged as before', () => {
  it('has no platform role, so the new refusal does not apply and the role gate answers', async () => {
    const impersonating = ctx(platformAdminId, [], { impersonation: { adminUserId: strangerId, targetUserId: platformAdminId, orgId } });
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'READER' }, impersonating)))
      .toMatchObject({ code: 'FORBIDDEN' });
  });
});
