/**
 * #6007 (follow-up to #5978 / #6000; Holger's QCI = A, 2026-12-03): the owner-role AppMember arm of the two remaining
 * manager checks must count only while the App's owner is live, the way `managesApp` already does through
 * OWNER_MEMBER_OF_LIVE_APP_OWNER. A member outside a soft-deleted organization:
 *   1. no longer finds the App's install memory in the `memories` listing (`listableInstallMemoryIds`);
 *   3. is no longer in `appManagerUserIds`, so the alarm chain and the role pick (step 4) follow; the alarm chain pin is in
 *      proj/lib/agentTasks/darkAlarmChainOwnerRole6007.test.ts (a platform test may not import proj).
 * The role pick (`registerRolePick` step 4) has no pin of its own, on reachability grounds: it routes to `appManagerUserIds`
 * only for a caller `managesApp` admits, and once the organization is deleted that door refuses every caller the pick could
 * list the member to (a pin written against it passed with the old predicate restored, so it pinned nothing). Its
 * source of truth is `appManagerUserIds`, pinned below, and the other consumers follow it.
 * Both are reversible: restoring the organization brings the member back. A user-owned App has no organization to
 * delete and is unchanged. Item 2 (`requireLogManage`'s owner arm) is covered by the question-log pins in
 * resolvers.questions6007.test.ts if a red pin without a guard mutation exists, else dropped on the PR.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { appManagerUserIds } from './appManagement.js';
import { listableInstallMemoryIds } from './installMemory.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';

let orgId: string, appId: string, userAppId: string, installId: string, userInstallId: string;
let member: string, stranger: string, orgAdmin: string, userOwner: string, userAppMember: string;

const deleteOrg = () => db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
const restoreOrg = () => db.organization.update({ where: { id: orgId }, data: { deletedAt: null } });
const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true } });
const listed = (userId: string) => listableInstallMemoryIds(db, { userId, roles: [] } as never);

beforeEach(async () => {
  await cleanDb(db);
  const user = async () => (await db.user.create({ data: { handle: `m6007-${generateId().slice(-10)}`, roles: ['READER'] } })).id;
  [member, stranger, orgAdmin, userOwner, userAppMember] = await Promise.all([user(), user(), user(), user(), user()]);
  const org = await db.organization.create({ data: { name: 'Gone', urn: `gone-${generateId()}.example` } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdmin, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  userAppId = (await db.app.create({ data: { name: 'Mine', urn: `mine-${generateId()}:mine`, ownerUserId: userOwner } })).id;
  // hadron-internal#125: the owner role counts only for a live member of the organization, so the member is one. The soft
  // delete below is what removes their reach, as before.
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'CONTRIBUTOR' } });
  await db.appMember.create({ data: { appId, userId: member, role: 'owner' } });
  await db.appMember.create({ data: { appId: userAppId, userId: userAppMember, role: 'owner' } });
  const agent = await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: orgId } });
  installId = (await db.memory.create({
    data: {
      id: generateId(), class: 'system', name: 'im-install', urn: `${org.urn}:im-install`, organizationId: orgId,
      appId, installOfAgentId: agent.id, isInstallMemory: true,
    },
  })).id;
  userInstallId = (await db.memory.create({
    data: {
      id: generateId(), class: 'system', name: 'im-user-install', urn: `mine-${generateId()}:im-install`, ownerUserId: userOwner,
      appId: userAppId, installOfAgentId: agent.id, isInstallMemory: true,
    },
  })).id;
});

describe('#6007 item 1: listableInstallMemoryIds', () => {
  it('an owner-role member outside the organization lists the install memory while it is live, and not after the soft delete (like a stranger)', async () => {
    expect(await listed(member)).toContain(installId);
    await deleteOrg();
    expect(await listed(member)).not.toContain(installId);
    expect(await listed(member)).toEqual(await listed(stranger));
  });

  it('restoring the organization lists it again (the refusal destroys nothing)', async () => {
    await deleteOrg();
    expect(await listed(member)).not.toContain(installId);
    await restoreOrg();
    expect(await listed(member)).toContain(installId);
  });

  it('control: an owner-role member of a USER-owned App still lists its install memory', async () => {
    expect(await listed(userAppMember)).toContain(userInstallId);
    expect(await listed(stranger)).not.toContain(userInstallId);
  });
});

/** The public `memories` listing (the door the issue names), not only the helper under it. */
const memoriesFor = async (userId: string) => {
  const page = await (resolvers.Query as any).memories(null, { filter: { memoryClasses: ['system'] } }, { db, userId, roles: ['READER'] });
  return (page.items as Array<{ id: string }>).map((m) => m.id);
};

describe('#6007 item 1 through the public memories listing', () => {
  it('an owner-role member outside the organization sees the install memory while it is live, and not after the soft delete or like a stranger; a restore brings it back', async () => {
    expect(await memoriesFor(member)).toContain(installId);
    await deleteOrg();
    expect(await memoriesFor(member)).not.toContain(installId);
    expect(await memoriesFor(member)).toEqual(await memoriesFor(stranger));
    await restoreOrg();
    expect(await memoriesFor(member)).toContain(installId);
  });

  it('control: an owner-role member of a USER-owned App still sees its install memory', async () => {
    expect(await memoriesFor(userAppMember)).toContain(userInstallId);
  });
});

describe('#6007 item 3: appManagerUserIds and its consumers', () => {
  it('the owner-role member is a manager while the organization is live, absent after the soft delete, present after a restore', async () => {
    const app = await appRow(appId);
    expect(await appManagerUserIds(db, app)).toContain(member);
    await deleteOrg();
    expect(await appManagerUserIds(db, app)).not.toContain(member);
    await restoreOrg();
    expect(await appManagerUserIds(db, app)).toContain(member);
  });

  it('control: a user-owned App lists its owner and its owner-role member, unchanged', async () => {
    expect(await appManagerUserIds(db, await appRow(userAppId))).toEqual(expect.arrayContaining([userOwner, userAppMember]));
  });
});
