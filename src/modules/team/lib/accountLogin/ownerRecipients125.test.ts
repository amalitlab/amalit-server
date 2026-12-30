/** hadron-internal#125 (cor:dmo:050:12): the owner-role arm of the warning recipients asks for a live member of the App's organization. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgMember } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { warningRecipients } from './accountLogin.js';

let app: { id: string; organizationId: string | null; ownerUserId: string | null };
let orgId: string, admin: string, member: string, legacy: string;

const recipients = async () => (await warningRecipients(db, app, { workerId: null, userId: null })).userIds;

beforeEach(async () => {
  await cleanDb(db);
  const user = async (p: string) => (await db.user.create({ data: { handle: `${p}-${generateId().slice(-10)}`, roles: ['READER'] } })).id;
  [admin, member, legacy] = await Promise.all([user('adm'), user('mem'), user('leg')]);
  const org = await db.organization.create({ data: { name: 'o', urn: `o-${generateId().slice(-10)}.test` } });
  orgId = org.id;
  await createDbOrgMember(db, orgId, admin, 'OWNER');
  await createDbOrgMember(db, orgId, member, 'CONTRIBUTOR');
  app = await db.app.create({ data: { name: 'a', urn: `${org.urn}:a`, organizationId: orgId }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appMember.createMany({ data: [{ appId: app.id, userId: member, role: 'owner' }, { appId: app.id, userId: legacy, role: 'owner' }] });
});

describe('warningRecipients on an organization\'s App', () => {
  it('names the live-member owner and the organization\'s owner, never an owner-role holder outside the organization', async () => {
    expect((await recipients()).sort()).toEqual([admin, member].sort());
  });
});

/**
 * hadron-internal#263: the user-owned case. This states what the code does today (the App's user-owner and its owner-role members
 * are the candidates; a platform admin is never mentioned; a non-owner role is not a candidate), not a decided rule: the account-use
 * attribution rule it follows is still a draft that has no citation yet
 * (hrn:node:hadronmemory.com:hadron-dev-team-shared:spec-drafts:agt:account-use-attribution, proposed cor:agt:140:06), so this block is
 * PROVISIONAL: change it with the rule. A user-owned App has no organization, so no membership is asked of an owner-role holder.
 */
describe('warningRecipients on a user-owned App (provisional: the attribution rule is an unminted draft)', () => {
  let userApp: { id: string; organizationId: string | null; ownerUserId: string | null };
  let userOwner: string, ownerRoleMember: string, plainMember: string, platformAdminOwnerRole: string;

  beforeEach(async () => {
    const user = async (p: string, roles: Array<'READER' | 'ADMIN'> = ['READER']) =>
      (await db.user.create({ data: { handle: `${p}-${generateId().slice(-10)}`, roles } })).id;
    [userOwner, ownerRoleMember, plainMember] = await Promise.all([user('uow'), user('orm'), user('plm')]);
    platformAdminOwnerRole = await user('pao', ['ADMIN']);
    userApp = await db.app.create({
      data: { name: 'u', urn: `mine-${generateId().slice(-10)}:u`, ownerUserId: userOwner },
      select: { id: true, organizationId: true, ownerUserId: true },
    });
    await db.appMember.createMany({ data: [
      { appId: userApp.id, userId: ownerRoleMember, role: 'owner' },
      { appId: userApp.id, userId: plainMember, role: 'cook' },
      { appId: userApp.id, userId: platformAdminOwnerRole, role: 'owner' },
    ] });
  });

  it('names the App\'s user-owner and its owner-role member, with no organization to belong to; not a plain member, not a platform admin', async () => {
    const got = (await warningRecipients(db, userApp, { workerId: null, userId: null })).userIds;
    expect(got.sort()).toEqual([userOwner, ownerRoleMember].sort());
  });
});
