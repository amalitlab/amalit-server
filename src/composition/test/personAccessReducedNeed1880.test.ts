/**
 * #1880 (S2b): what `auth` asks of the module above it when a person's access is reduced (`auth/needs.ts`, "A person's
 * access is reduced"), with the filler a server has (`src/composition/hooks.ts`).
 *
 * Held: `platform` fills it; each of the three doors asks once, in its own transaction, after its write, and never for a
 * change that took nothing away; in a removal it comes before `endDepartedMemberGrants`; a failure of the filler takes
 * the change with it; and it is required. What then ends is held through the same doors in
 * `platform/lib/workerSessionCredentialAccessLoss1880.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';

const M = resolvers.Mutation as any;
const as = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles }) as unknown as Context;

let restore: (() => void) | null = null;
let org: string, owner: string, member: string, admin: string;
let asked: Array<{ userId: string; organizationId: string | null; role: string | null; roles: string[] }>;
let order: string[];

/** Put a probe in the slot: it records the question and what the transaction showed at that moment. */
function probe(then: () => void = () => {}): void {
  authNeeds.provide('personAccessReduced', 'platform', async (tx, _db, userId, organizationId) => {
    const row = await tx.orgMember.findUnique({ where: { organizationId_userId: { organizationId: org, userId } } });
    const { roles } = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    asked.push({ userId, organizationId, role: row && !row.deletedAt ? row.role : null, roles });
    order.push('personAccessReduced');
    then();
  });
}
const role = async () => {
  const row = await db.orgMember.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: org, userId: member } } });
  return row.deletedAt ? null : row.role;
};
const remove = () => M.removeOrgMember({}, { orgRef: org, userRef: member }, as(owner));
const setRole = (to: string) => M.updateOrgMember({}, { orgRef: org, userRef: member, role: to }, as(owner));
const setRoles = (roles: string[]) => M.updateUserRoles({}, { userId: member, roles }, as(admin, ['ADMIN']));

beforeEach(async () => {
  await cleanDb(db);
  asked = [];
  order = [];
  org = (await db.organization.create({ data: { name: 'reduced-1880', urn: 'reduced-1880.test' } })).id;
  owner = (await db.user.create({ data: { handle: 'owner-par1880', roles: [] } })).id;
  member = (await db.user.create({ data: { handle: 'member-par1880', roles: ['READER', 'ADMIN'] } })).id;
  admin = (await db.user.create({ data: { handle: 'admin-par1880', roles: ['ADMIN'] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org, userId: owner, role: 'OWNER' },
    { organizationId: org, userId: member, role: 'CONTRIBUTOR' },
  ] });
});
// The composition's own filler back in place, whatever a test put there.
afterEach(() => { restore?.(); restore = null; provideAuthNeeds(); });

describe('#1880 S2b: who fills `personAccessReduced`', () => {
  it('the composition names `platform` and refuses a second module', () => {
    restore = authNeeds.clearForTests();
    expect(authNeeds.providers().personAccessReduced).toEqual([]);
    provideAuthNeeds();
    expect(authNeeds.providers().personAccessReduced).toEqual(['platform']);
    expect(() => authNeeds.provide('personAccessReduced', 'another', async () => {})).toThrow(/platform/);
  });

  it('is required: with it empty the server does not start and no door changes anything', async () => {
    restore = authNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('auth.personAccessReduced');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
    for (const door of [remove, () => setRole('READER'), () => setRoles(['READER'])]) await expect(door()).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect(await role()).toBe('CONTRIBUTOR');
    expect((await db.user.findUniqueOrThrow({ where: { id: member } })).roles).toEqual(['READER', 'ADMIN']);
  });
});

describe('#1880 S2b: when the doors ask', () => {
  it('a removal asks once, after the membership ended and before the grants', async () => {
    probe();
    authNeeds.provide('endDepartedMemberGrants', 'platform', async () => { order.push('endDepartedMemberGrants'); });
    await remove();
    expect(asked).toEqual([{ userId: member, organizationId: org, role: null, roles: ['READER', 'ADMIN'] }]);
    expect(order).toEqual(['personAccessReduced', 'endDepartedMemberGrants']);
    await remove();
    expect(asked).toHaveLength(1);
  });

  it('a role change asks only when the role is lower, after the write', async () => {
    probe();
    await setRole('ADMIN');
    await setRole('ADMIN');
    expect(asked).toEqual([]);
    await setRole('READER');
    expect(asked).toEqual([{ userId: member, organizationId: org, role: 'READER', roles: ['READER', 'ADMIN'] }]);
  });

  it('a platform-role change asks only when a role is taken away, naming no organization', async () => {
    probe();
    await setRoles(['READER', 'ADMIN', 'OWNER']);
    expect(asked).toEqual([]);
    await setRoles(['READER', 'OWNER']);
    expect(asked).toEqual([{ userId: member, organizationId: null, role: 'CONTRIBUTOR', roles: ['READER', 'OWNER'] }]);
  });

  it('a failure of the filler takes the change with it', async () => {
    probe(() => { throw new Error('the module above failed'); });
    for (const door of [remove, () => setRole('READER'), () => setRoles(['READER'])]) await expect(door()).rejects.toThrow('the module above failed');
    expect(asked).toHaveLength(3);
    expect(await role()).toBe('CONTRIBUTOR');
    expect((await db.user.findUniqueOrThrow({ where: { id: member } })).roles).toEqual(['READER', 'ADMIN']);
  });
});
