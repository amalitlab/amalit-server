/**
 * hadron-internal#125 (QABF = C, Holger, 2026-12-24; spec cor:dmo:050:12 and :04): on an ORGANIZATION's App the `owner`
 * role counts only while its holder is a live member of that organization, in every reader of the role. The departure
 * half (`endDepartedMemberGrants` deletes the owner rows in `removeOrgMember`'s transaction, #6516) already holds and is
 * pinned here once more; the read-time half is what these pins are red for: an owner row whose holder is no longer a
 * live member (a row older than the write-time check, or one a departure did not reach) must not authorize.
 *
 * Readers pinned here: `managesApp`, `managesAppBatch`, `appManagerUserIds` and the question-log gate (`createQuestionLog`); the
 * App read surfaces (member-only view, apps list, install lists) are pinned in resolvers.orgAppMemberRead5761.test.ts. The
 * owner arm of `listableInstallMemoryIds` and the login candidates go through the same two predicates but have no pin of
 * their own: a legacy owner is still an App participant, so the install-memory listing reaches them by that arm (a pin
 * written against the owner arm passed with the old predicate restored), and the login candidates are not reachable from
 * a test without the host. Only the owner ROLE is in scope: a non-owner role of someone outside the organization is not. A USER-owned App has no organization to be a member of and is unchanged (control rows).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { waitForLockWaiters } from '../../../../shared/test/lockWait.js';
import { orgMutations } from '../../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { resolvers } from '../../../../composition/api/graphql/schema/resolvers.js';
import { appManagerUserIds, managesApp, managesAppBatch } from './appManagement.js';
import type { AuthRequest } from '../../../auth/lib/auth/authRequest.js';

const uid = () => generateId().slice(-10);
const as = (userId: string) => ({ db, userId, roles: ['READER'] }) as unknown as AuthRequest;

let orgId: string, otherOrgId: string, orgUrn: string;
let appId: string, app2Id: string, otherOrgAppId: string, userAppId: string;
let admin: string, member: string, legacy: string, stranger: string, userOwner: string;
let memoryId: string;

const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true } });
const manages = async (userId: string, id = appId) => managesApp({ db, userId, roles: ['READER'], workerCredential: null }, await appRow(id));
const roleOf = async (id: string, userId: string) => (await db.appMember.findUnique({ where: { appId_userId: { appId: id, userId } } }))?.role ?? null;
const join = (userId: string, organizationId = orgId) =>
  db.orgMember.upsert({
    where: { organizationId_userId: { organizationId, userId } },
    create: { organizationId, userId, role: 'CONTRIBUTOR' }, update: { deletedAt: null, deletedBy: null },
  });
const remove = (userId: string) => orgMutations.removeOrgMember({}, { orgRef: orgId, userRef: userId }, as(admin));
const logGate = (userId: string) =>
  (resolvers.Mutation as any).createQuestionLog(
    null, { memoryRef: memoryId, loc: `questions-${uid()}`, defaultDeciders: [admin] }, { db, userId, roles: ['READER'] },
  ).then(() => 'OK', (e: any) => String(e?.extensions?.code ?? e?.message));

beforeEach(async () => {
  await cleanDb(db);
  const user = async (p: string) => (await db.user.create({ data: { handle: `${p}-${uid()}`, roles: ['READER'] } })).id;
  [admin, member, legacy, stranger, userOwner] = await Promise.all([user('adm'), user('mem'), user('leg'), user('str'), user('uo')]);
  const org = await db.organization.create({ data: { name: 'o', urn: `o-${uid()}.test` } });
  orgId = org.id; orgUrn = org.urn;
  const org2 = await db.organization.create({ data: { name: 'o2', urn: `o2-${uid()}.test` } });
  otherOrgId = org2.id;
  await db.orgMember.createMany({ data: [
    { organizationId: orgId, userId: admin, role: 'OWNER' },
    { organizationId: orgId, userId: member, role: 'CONTRIBUTOR' },
    { organizationId: otherOrgId, userId: legacy, role: 'CONTRIBUTOR' }, // a member of a DIFFERENT organization only
  ] });
  appId = (await db.app.create({ data: { name: 'a', urn: `${org.urn}:a`, organizationId: orgId } })).id;
  app2Id = (await db.app.create({ data: { name: 'b', urn: `${org.urn}:b`, organizationId: orgId } })).id;
  otherOrgAppId = (await db.app.create({ data: { name: 'x', urn: `${org2.urn}:x`, organizationId: otherOrgId } })).id;
  userAppId = (await db.app.create({ data: { name: 'm', urn: `mine-${uid()}:m`, ownerUserId: userOwner } })).id;
  // `legacy` holds owner rows without being a member of the organization (a row from before the write-time check).
  for (const id of [appId, app2Id]) await db.appMember.create({ data: { appId: id, userId: legacy, role: 'owner' } });
  await db.appMember.create({ data: { appId: appId, userId: member, role: 'owner' } });
  await db.appMember.create({ data: { appId: otherOrgAppId, userId: legacy, role: 'owner' } });
  await db.appMember.create({ data: { appId: userAppId, userId: stranger, role: 'owner' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), class: 'app', name: 'log', urn: `${orgUrn}:log-${uid()}`, organizationId: orgId, appId },
  })).id;
});

describe('managesApp (single)', () => {
  it('a legacy owner who is not a member of the App\'s organization does not manage it', async () => {
    expect(await manages(legacy)).toBe(false);
    expect(await manages(legacy, app2Id)).toBe(false);
  });

  it('control: an owner who is a live member of the organization manages it', async () => {
    expect(await manages(member)).toBe(true);
  });

  it('a member of ANOTHER organization is not enough: the membership must be the App\'s own organization', async () => {
    expect(await roleOf(appId, legacy)).toBe('owner');
    expect(await manages(legacy, otherOrgAppId)).toBe(true); // their own organization's App
    expect(await manages(legacy, appId)).toBe(false);
  });

  it('an owner row whose organization membership is soft-deleted does not authorize (a departure that left the row)', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: member } }, data: { deletedAt: new Date() } });
    expect(await roleOf(appId, member)).toBe('owner');
    expect(await manages(member)).toBe(false);
  });

  it('control: an owner-role member of a USER-owned App still manages it (no organization to belong to)', async () => {
    expect(await manages(stranger, userAppId)).toBe(true);
  });

  it('a legacy owner who joins the organization manages again: the rule is "owner AND live member", the same meaning as LIVE_ORG_MEMBERSHIP', async () => {
    expect(await manages(legacy)).toBe(false);
    await join(legacy);
    expect(await manages(legacy)).toBe(true);
  });
});

describe('managesAppBatch (App.viewerManages)', () => {
  const batch = async (userId: string, ids: string[]) =>
    managesAppBatch({ db, userId, roles: ['READER'], workerCredential: null }, await Promise.all(ids.map(appRow)));

  it('answers each App on its own: the legacy owner is refused on the organization\'s Apps and admitted on the other cases', async () => {
    const got = await batch(legacy, [appId, app2Id, otherOrgAppId, userAppId]);
    expect([...got.entries()]).toEqual(expect.arrayContaining([[appId, false], [app2Id, false], [otherOrgAppId, true], [userAppId, false]]));
  });

  it('control: the live member is admitted on the organization\'s App, and the user-owned App\'s owner-role member on theirs', async () => {
    expect((await batch(member, [appId, app2Id])).get(appId)).toBe(true);
    expect((await batch(stranger, [userAppId])).get(userAppId)).toBe(true);
  });

  it('agrees with managesApp for every (person, App) pair, so the two cannot drift', async () => {
    const apps = [appId, app2Id, otherOrgAppId, userAppId];
    for (const who of [admin, member, legacy, stranger, userOwner]) {
      const got = await batch(who, apps);
      for (const id of apps) expect(got.get(id), `${who} on ${id}`).toBe(await manages(who, id));
    }
  });
});

describe('the other readers of the owner role', () => {
  it('appManagerUserIds leaves out a legacy non-member owner and keeps the live member', async () => {
    const ids = await appManagerUserIds(db, await appRow(appId));
    expect(ids).toContain(member);
    expect(ids).toContain(admin); // an org admin: the other arm
    expect(ids).not.toContain(legacy);
  });

  it('appManagerUserIds leaves out an owner whose organization membership is soft-deleted while the owner row remains', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: member } }, data: { deletedAt: new Date() } });
    expect(await appManagerUserIds(db, await appRow(appId))).not.toContain(member);
  });

  it('a partial App row never widens the manager list: a missing owner field admits no owner the whole row would refuse', async () => {
    for (const partial of [{ id: appId, organizationId: orgId }, { id: appId }]) {
      expect(await appManagerUserIds(db, partial as never)).not.toContain(legacy);
    }
  });

  it('control: appManagerUserIds of a user-owned App lists its owner-role member', async () => {
    expect(await appManagerUserIds(db, await appRow(userAppId))).toEqual(expect.arrayContaining([userOwner, stranger]));
  });

  it('the question-log gate: a legacy non-member owner is refused, a live member owner may create a log', async () => {
    expect(await logGate(legacy)).toBe('QUESTION_FORBIDDEN');
    expect(await logGate(member)).toBe('OK');
  });
});

describe('departure and rejoin (the delete that already exists still holds, and nothing is restored)', () => {
  it('removing a member ends their owner row and their management; a rejoin restores neither', async () => {
    expect(await manages(member)).toBe(true);
    await expect(remove(member)).resolves.toBe(true);
    expect(await roleOf(appId, member)).toBeNull();
    expect(await manages(member)).toBe(false);
    await join(member);
    expect(await roleOf(appId, member)).toBeNull();
    expect(await manages(member)).toBe(false);
  });

  it('removing a member leaves a legacy owner of the same App as they were: still refused, row untouched', async () => {
    await remove(member);
    expect(await roleOf(appId, legacy)).toBe('owner');
    expect(await manages(legacy)).toBe(false);
  });
});

describe('a removal racing a manage call', () => {
  it('a manage check holding the owner row FOR SHARE delays the removal; once it commits the removal ends the role and the next check refuses', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let checked!: () => void;
    const checkedP = new Promise<void>((r) => { checked = r; });
    const check = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM app_members WHERE app_id = ${appId} AND user_id = ${member} FOR SHARE`;
      const ok = await managesApp({ db: tx as never, userId: member, roles: ['READER'], workerCredential: null }, await appRow(appId));
      checked();
      await hold;
      return ok;
    });
    await checkedP;
    const removal = remove(member);
    await waitForLockWaiters(db, 1);
    release();
    expect(await check).toBe(true); // decided under the held row, before the removal could commit
    await expect(removal).resolves.toBe(true);
    expect(await roleOf(appId, member)).toBeNull();
    expect(await manages(member)).toBe(false);
  });
});
