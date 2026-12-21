import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

// #7261 (cor:acl:010:01, "An admin never lets themselves in", QLY = A): a platform ADMIN or OWNER whose only claim on an
// organization is the platform role may add or move others, but may not make themselves a member, raise their own role,
// or accept the invitation they issued. A real ADMIN or OWNER membership of the organization keeps today's behaviour.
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

beforeEach(async () => {
  await cleanDb(db);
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
    const stale = ctx(platformAdminId, ['ADMIN'], {
      db: new Proxy(db, {
        get(target, prop) {
          const value = (target as any)[prop];
          if (prop === 'orgMember') {
            return new Proxy(value, { get: (m, q) => (q === 'findFirst' ? async () => ({ userId: platformAdminId }) : m[q].bind(m)) });
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    const before = await members();
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'READER' }, stale)))
      .toMatchObject({ code: 'FORBIDDEN' });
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
    const stale = ctx(platformReaderId, ['ADMIN'], {
      db: new Proxy(db, {
        get(target, prop) {
          const value = (target as any)[prop];
          if (prop === 'orgMember') {
            return new Proxy(value, { get: (m, q) => (q === 'findFirst' ? async () => ({ userId: platformReaderId }) : m[q].bind(m)) });
          }
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    expect(await refusal(() => M.updateOrgMember(null, { orgRef: orgId, userRef: platformReaderId, role: 'ADMIN' }, stale)))
      .toMatchObject({ code: 'FORBIDDEN' });
    expect(await roleOf(platformReaderId)).toBe('READER');
  });

  it('controls: they still re-role ANOTHER member, and a real org ADMIN or OWNER who is also a platform admin changes their own role as before', async () => {
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: readerId, role: 'CONTRIBUTOR' }, ctx(platformReaderId, ['ADMIN']))).role).toBe('CONTRIBUTOR');
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: platformOrgAdminId, role: 'CONTRIBUTOR' }, ctx(platformOrgAdminId, ['ADMIN']))).role).toBe('CONTRIBUTOR');
    expect(await roleOf(platformOrgAdminId)).toBe('CONTRIBUTOR');
    expect((await M.updateOrgMember(null, { orgRef: orgId, userRef: orgAdminId, role: 'CONTRIBUTOR' }, ctx(orgAdminId))).role).toBe('CONTRIBUTOR');
  });

  it('a real org ADMIN who is also a platform admin cannot raise themselves to OWNER through the platform role (security P2-1)', async () => {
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

  it('control: an issuer who is a real org ADMIN and a platform admin accepts their own invitation as before (already a member: no change)', async () => {
    const invite = await M.createUserInvitation(null, { orgRef: orgId, memberRole: 'READER' }, ctx(platformOrgAdminId, ['ADMIN']));
    expect(await M.acceptInvitation(null, { slug: invite.slug }, ctx(platformOrgAdminId, ['ADMIN']))).toBe(true);
    expect(await roleOf(platformOrgAdminId)).toBe('ADMIN');
  });
});

describe('an impersonated session is judged as before', () => {
  it('has no platform role, so the new refusal does not apply and the role gate answers', async () => {
    const impersonated = ctx(platformAdminId, [], { impersonation: { adminUserId: strangerId, targetUserId: platformAdminId, orgId } });
    expect(await refusal(() => M.addOrgMember(null, { orgRef: orgId, userRef: platformAdminId, role: 'READER' }, impersonated)))
      .toMatchObject({ code: 'FORBIDDEN' });
  });
});
