/**
 * #6154 (cor:dmo:050:12, cor:dmo:050:04; Holger's QCS ruling 2026-12-04): on an organization's App every
 * owner-role member is a live member of that organization. The one door is `ensureAppMember`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureAppMember, OwnerNotOrgMemberError } from './ensureAppMember.js';

let orgId: string;
let appId: string;
let userApp: string;

async function makeUser(handle: string): Promise<string> {
  return (await db.user.create({ data: { id: generateId(), handle } })).id;
}
const roleOf = (userId: string, app = appId) =>
  db.appMember.findUnique({ where: { appId_userId: { appId: app, userId } } }).then((m) => m?.role ?? null);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o6154', urn: 'o6154' } });
  orgId = org.id;
  const policy = { maxMembers: 'unlimited', memberRoles: ['owner', 'guide'] };
  const agent = await db.agent.create({
    data: { id: generateId(), organizationId: org.id, urn: 'o6154:a', name: 'a', installationPolicy: policy },
  });
  appId = (await db.app.create({
    data: { id: generateId(), organizationId: org.id, urn: 'o6154:app', name: 'app', appAgents: { create: { agentId: agent.id } } },
  })).id;
  const owner = await makeUser('owner6154');
  userApp = (await db.app.create({
    data: { id: generateId(), ownerUserId: owner, urn: 'u6154:app', name: 'uapp', appAgents: { create: { agentId: agent.id } } },
  })).id;
});

describe('#6154 owner-role grants on an organization App', () => {
  it('refuses owner to a user with no org row, writes nothing', async () => {
    const u = await makeUser('outsider');
    await expect(ensureAppMember(db, appId, u, 'owner')).rejects.toBeInstanceOf(OwnerNotOrgMemberError);
    expect(await roleOf(u)).toBeNull();
  });

  it('grants owner to a live member of any org role', async () => {
    for (const role of ['READER', 'CONTRIBUTOR', 'ADMIN', 'OWNER'] as const) {
      const u = await makeUser(`m${role}`);
      await db.orgMember.create({ data: { organizationId: orgId, userId: u, role } });
      await ensureAppMember(db, appId, u, 'owner');
      expect(await roleOf(u)).toBe('owner');
    }
  });

  it('refuses a member whose org row is soft-deleted', async () => {
    const u = await makeUser('gone');
    await db.orgMember.create({ data: { organizationId: orgId, userId: u, role: 'ADMIN', deletedAt: new Date() } });
    await expect(ensureAppMember(db, appId, u, 'owner')).rejects.toBeInstanceOf(OwnerNotOrgMemberError);
    expect(await roleOf(u)).toBeNull();
  });

  it('refuses a member of a soft-deleted organization', async () => {
    const u = await makeUser('deadorg');
    await db.orgMember.create({ data: { organizationId: orgId, userId: u, role: 'ADMIN' } });
    await db.organization.update({ where: { id: orgId }, data: { deletedAt: new Date() } });
    await expect(ensureAppMember(db, appId, u, 'owner')).rejects.toBeInstanceOf(OwnerNotOrgMemberError);
  });

  it('a member of ANOTHER organization is refused', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'x6154', urn: 'x6154' } });
    const u = await makeUser('otherorg');
    await db.orgMember.create({ data: { organizationId: other.id, userId: u, role: 'OWNER' } });
    await expect(ensureAppMember(db, appId, u, 'owner')).rejects.toBeInstanceOf(OwnerNotOrgMemberError);
  });

  it('other roles for a non-member are unchanged', async () => {
    const u = await makeUser('guest');
    await ensureAppMember(db, appId, u, 'guide');
    expect(await roleOf(u)).toBe('guide');
  });

  it('a role change raising an existing non-member to owner is refused and keeps the old role', async () => {
    const u = await makeUser('raised');
    await ensureAppMember(db, appId, u, 'guide');
    await expect(ensureAppMember(db, appId, u, 'owner')).rejects.toBeInstanceOf(OwnerNotOrgMemberError);
    expect(await roleOf(u)).toBe('guide');
  });

  it('the refusal text is fixed: it names no member, user or organization', async () => {
    const a = await makeUser('refA');
    const b = await makeUser('refB');
    await db.orgMember.create({ data: { organizationId: orgId, userId: await makeUser('insider'), role: 'ADMIN' } });
    const msg = async (id: string) => ensureAppMember(db, appId, id, 'owner').catch((e: Error) => `${e.name}|${e.message}`);
    const first = await msg(a);
    expect(first).toBe(await msg(b));
    expect(first).toMatch(/^OWNER_NOT_ORG_MEMBER\|/);
    for (const secret of ['refA', 'insider', 'o6154', orgId, a]) expect(first).not.toContain(secret);
  });

  it('a user-owned App still accepts owner-role grants', async () => {
    const u = await makeUser('anyone');
    await ensureAppMember(db, userApp, u, 'owner');
    expect(await roleOf(u, userApp)).toBe('owner');
  });

  it('an org removal in flight wins: the grant waits on the OrgMember row, then refuses (same transaction, same lock)', async () => {
    const u = await makeUser('racing');
    await db.orgMember.create({ data: { organizationId: orgId, userId: u, role: 'ADMIN' } });
    let grant: Promise<unknown> | undefined;
    let settled = false;
    let settledBeforeCommit: boolean | undefined;
    await db.$transaction(async (tx) => {
      await tx.orgMember.update({
        where: { organizationId_userId: { organizationId: orgId, userId: u } },
        data: { deletedAt: new Date() },
      });
      grant = ensureAppMember(db, appId, u, 'owner').then(() => 'granted', (e) => e);
      void grant.then(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 400));
      // #6647: read here, while the removal still holds the row. The grant may settle between the commit and the code below.
      settledBeforeCommit = settled;
    });
    // One assertion, so a wrong timing also shows which outcome came of it.
    expect({ settledBeforeCommit, outcome: await grant, role: await roleOf(u) })
      .toEqual({ settledBeforeCommit: false, outcome: expect.any(OwnerNotOrgMemberError), role: null });
  });
});
