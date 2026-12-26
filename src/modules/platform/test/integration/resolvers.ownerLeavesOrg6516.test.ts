/**
 * #6516 (QHN = A, cor:dmo:050:04; follow-up of #6154): removing a person from an organization always goes through and ends
 * their `owner`-role membership of each of the organization's Apps in the same transaction; other roles, other organizations'
 * Apps and user-owned Apps are untouched; a rejoin restores nothing; an App left ownerless stays managed by the org's admins.
 * Path 1 pin: merging a member owner leaves the survivor a live org member and a live owner.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { orgMutations } from '../../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { mergeUsers } from '../../../auth/test/mergeConsent.js';
import { managesApp } from '../../lib/auth/appManagement.js';
import { ensureAppMember } from '../../controller/operations/ensureAppMember.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../shared/test/lockWait.js';
import type { AuthRequest } from '../../../auth/lib/auth/authRequest.js';

const as = (userId: string, roles: string[] = ['READER']) => ({ db, userId, roles }) as unknown as AuthRequest;
const uid = () => generateId().slice(0, 8);

let orgId: string;
let admin: string;
let person: string;
let other: string;
let appA: string;
let appB: string;
let otherOrgApp: string;
let ownApp: string;

const roleOf = async (appId: string, userId: string) =>
  (await db.appMember.findUnique({ where: { appId_userId: { appId, userId } } }))?.role ?? null;
const remove = (userId: string, actor = admin) =>
  orgMutations.removeOrgMember({}, { orgRef: orgId, userRef: userId }, as(actor));

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'o', urn: `o-${uid()}.test` } });
  orgId = org.id;
  admin = (await db.user.create({ data: { handle: `adm-${uid()}` } })).id;
  person = (await db.user.create({ data: { handle: `per-${uid()}` } })).id;
  other = (await db.user.create({ data: { handle: `oth-${uid()}` } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: admin, role: 'OWNER' },
    { organizationId: orgId, userId: person, role: 'CONTRIBUTOR' },
    { organizationId: orgId, userId: other, role: 'CONTRIBUTOR' },
  ] });
  appA = (await db.app.create({ data: { organizationId: orgId, name: 'a', urn: `${org.urn}:a` } })).id;
  appB = (await db.app.create({ data: { organizationId: orgId, name: 'b', urn: `${org.urn}:b` } })).id;
  const org2 = await db.organization.create({ data: { name: 'o2', urn: `o2-${uid()}.test` } });
  await db.orgMember.create({ data: { organizationId: org2.id, userId: person, role: 'CONTRIBUTOR' } });
  otherOrgApp = (await db.app.create({ data: { organizationId: org2.id, name: 'x', urn: `${org2.urn}:x` } })).id;
  ownApp = (await db.app.create({ data: { ownerUserId: person, name: 'mine', urn: `mine-${uid()}:app` } })).id;
});
afterAll(async () => { await cleanDb(db); });

const seed = (appId: string, userId: string, role: string) => db.appMember.create({ data: { appId, userId, role } });

describe('removing an org member ends their owner role on the organization\'s Apps (QHN = A)', () => {
  it('row 1: removal succeeds and the owner membership ends on every org App, with another owner present', async () => {
    await seed(appA, person, 'owner'); await seed(appB, person, 'owner'); await seed(appA, other, 'owner');
    await expect(remove(person)).resolves.toBe(true);
    expect(await roleOf(appA, person)).toBeNull();
    expect(await roleOf(appB, person)).toBeNull();
    expect(await roleOf(appA, other)).toBe('owner');
  });

  it('row 2: the only owner leaves: still succeeds, no owner remains, no one is made owner, admins still manage', async () => {
    await seed(appA, person, 'owner');
    await expect(remove(person)).resolves.toBe(true);
    expect(await db.appMember.count({ where: { appId: appA } })).toBe(0);
    expect(await managesApp({ workerCredential: null, db, userId: admin, roles: ['READER'] }, { id: appA, organizationId: orgId, ownerUserId: null })).toBe(true);
  });

  it('row 3: an administrator removes THEMSELF: the same holds', async () => {
    const second = (await db.user.create({ data: { handle: `ad2-${uid()}` } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: second, role: 'ADMIN' } });
    await seed(appA, second, 'owner');
    await expect(remove(second, second)).resolves.toBe(true);
    expect(await roleOf(appA, second)).toBeNull();
  });

  it('row 4: non-owner roles, other organizations\' Apps and user-owned Apps are untouched', async () => {
    await seed(appA, person, 'member'); await seed(appB, person, 'guide');
    await seed(otherOrgApp, person, 'owner'); await seed(ownApp, person, 'owner');
    await remove(person);
    expect(await roleOf(appA, person)).toBe('member');
    expect(await roleOf(appB, person)).toBe('guide');
    expect(await roleOf(otherOrgApp, person)).toBe('owner');
    expect(await roleOf(ownApp, person)).toBe('owner');
  });

  it('row 4: a member who owns nothing is removed as before', async () => {
    await expect(remove(person)).resolves.toBe(true);
    expect((await db.orgMember.findFirst({ where: { organizationId: orgId, userId: person } }))?.deletedAt).not.toBeNull();
  });

  it('row 5: rejoining does not restore the ended owner membership', async () => {
    await seed(appA, person, 'owner');
    await remove(person);
    await db.orgMember.update({
      where: { organizationId_userId: { organizationId: orgId, userId: person } }, data: { deletedAt: null, deletedBy: null },
    });
    expect(await roleOf(appA, person)).toBeNull();
  });

  it('a refused removal (last org owner) ends nothing', async () => {
    await seed(appA, admin, 'owner');
    await expect(remove(admin)).rejects.toThrow(/last owner/i);
    expect(await roleOf(appA, admin)).toBe('owner');
  });

  it('a repeated removal is the idempotent no-op and does not fail', async () => {
    await seed(appA, person, 'owner');
    await remove(person);
    await expect(remove(person)).resolves.toBe(true);
  });
});

describe('an owner admission racing the removal (Bianca SEC P2)', () => {
  it('an owner admitted while the removal waits is not left behind: the removal retries and ends it', async () => {
    const policy = { maxMembers: 'unlimited', memberRoles: ['owner', 'member'] };
    const agent = await db.agent.create({ data: { organizationId: orgId, urn: `ag-${uid()}.test`, name: 'ag', installationPolicy: policy } });
    await db.appAgent.create({ data: { appId: appA, agentId: agent.id } });
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let admitted!: () => void;
    const admittedP = new Promise<void>((r) => { admitted = r; });
    // The admission holds its transaction open after writing the owner row; the removal starts, snapshots, then waits on the org row.
    let holderPid!: number;
    const admission = db.$transaction(async (tx) => {
      await ensureAppMember(tx, appA, person, 'owner');
      holderPid = await backendPid(tx); admitted();
      await hold;
    });
    await admittedP;
    const removal = remove(person);
    await waitForLockWaitersBlockedBy(db, holderPid);
    release();
    await admission;
    await expect(removal).resolves.toBe(true);
    expect(await roleOf(appA, person)).toBeNull();
    expect((await db.orgMember.findFirst({ where: { organizationId: orgId, userId: person } }))?.deletedAt).not.toBeNull();
  });
});

describe('row 6 (path 1 pin): merging a member owner', () => {
  it('leaves the survivor a live org member and a live owner', async () => {
    const survivor = (await db.user.create({ data: { handle: `sur-${uid()}` } })).id;
    await seed(appA, person, 'owner');
    await mergeUsers(db, { sourceUserId: person, targetUserId: survivor });
    const om = await db.orgMember.findFirst({ where: { organizationId: orgId, userId: survivor, deletedAt: null } });
    expect(om).not.toBeNull();
    expect(await roleOf(appA, survivor)).toBe('owner');
  });
});
