/** hadron-internal#125 (cor:dmo:050:12): the owner-role arm of the warning recipients asks for a live member of the App's organization. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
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
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: admin, role: 'OWNER' },
    { organizationId: orgId, userId: member, role: 'CONTRIBUTOR' },
  ] });
  app = await db.app.create({ data: { name: 'a', urn: `${org.urn}:a`, organizationId: orgId }, select: { id: true, organizationId: true, ownerUserId: true } });
  await db.appMember.createMany({ data: [{ appId: app.id, userId: member, role: 'owner' }, { appId: app.id, userId: legacy, role: 'owner' }] });
});

describe('warningRecipients on an organization\'s App', () => {
  it('names the live-member owner and the organization\'s owner, never an owner-role holder outside the organization', async () => {
    expect((await recipients()).sort()).toEqual([admin, member].sort());
  });
});
