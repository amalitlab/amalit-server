/**
 * #6007 item 3: the alarm chain's empty-reporting-line fallback (`darkAlarmChain`) reads `appManagerUserIds`, so an owner-role
 * App member outside a soft-deleted organization drops out of it, and comes back with the organization. The other #6007 pins
 * are in platform/lib/auth/ownerRoleLiveOrg6007.test.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { darkAlarmChain } from '../../../platform/lib/agentTasks/alarmChain.js';

let orgId: string, appId: string, member: string;

beforeEach(async () => {
  await cleanDb(db);
  member = (await db.user.create({ data: { handle: `m6007-${generateId().slice(-10)}`, roles: ['READER'] } })).id;
  const org = await db.organization.create({ data: { name: 'Gone', urn: `gone-${generateId()}.example` } });
  orgId = org.id;
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  // // hadron-internal#125: an owner of an org App is a live member of it (a contributor, so only the owner-role row admits them as a manager).
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'CONTRIBUTOR' } });
  await db.appMember.create({ data: { appId, userId: member, role: 'owner' } });
  await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: orgId } });
});

describe('#6007 item 3: darkAlarmChain', () => {
  it('the empty-reporting-line fallback drops the owner-role member after the organization is soft-deleted and restores it', async () => {
    const app = await db.app.findUniqueOrThrow({ where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true } });
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: orgId } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), name: 'Wren', slug: 'wren', appId, agentId: agent.id, role: 'engineer' } });
    const users = async () => (await darkAlarmChain(db, app, worker.id)).flatMap((e) => ('userId' in e ? [e.userId] : []));
    expect(await users()).toContain(member);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    expect(await users()).not.toContain(member);
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: null } });
    expect(await users()).toContain(member);
  });
});
