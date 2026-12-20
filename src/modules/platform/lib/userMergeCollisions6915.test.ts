/**
 * #6915 (follow-ups of the #6863 review; cor:api:010:02 "Previewing it"): the collision rows the merge preview lists from
 * `platform`, each through the record gate of its own read surface.
 *
 * Items 1 and 3 of the issue:
 * - the App and Agent read filters beyond the member-only case (item 1);
 * - the two kinds the merge drops on collision that the preview did not list (item 3, Victor's spec check on the issue):
 *   `app_security_reviewers` behind `appSecurityReviewers`' gate (whoever manages the App, both accounts still eligible),
 *   `app_memory_links` behind `App.attachedMemories`' gates (a readable App, not the member projection, the roster not
 *   withheld, the memory read in the caller's own right).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { AuthRequest } from '../../auth/lib/auth/authRequest.js';
import { mergeUsers } from '../../auth/test/mergeConsent.js';
import { readableUserMergeCollisions } from './userMergeCollisions.js';

let n: string;
let admin: string;
let source: string;
let target: string;
let other: string;
let org: { id: string; urn: string };

const asAdmin = (): AuthRequest => ({ db, userId: admin, roles: ['ADMIN'] } as AuthRequest);
const rows = (ctx: AuthRequest = asAdmin()) => readableUserMergeCollisions(ctx, source, target);
const person = async (h: string, roles: string[] = ['READER']) =>
  (await db.user.create({ data: { handle: `${h}-${n}`, roles: roles as never } })).id;

beforeEach(async () => {
  await cleanDb(db);
  n = generateId().slice(-8);
  admin = await person('m6915-admin', ['ADMIN']);
  source = await person('m6915-source');
  target = await person('m6915-target');
  other = await person('m6915-other');
  org = await db.organization.create({ data: { name: 'M6915', urn: `m6915-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'OWNER' } });
  for (const userId of [source, target]) await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'READER' } });
});

async function orgApp(name = 'app') {
  return db.app.create({ data: { name, urn: `${org.urn}:${name}`, organizationId: org.id } });
}
async function othersApp(name = 'private') {
  return db.app.create({ data: { name, urn: `m6915-other-${n}:${name}`, ownerUserId: other } });
}
async function bothMembers(appId: string) {
  await db.appMember.createMany({ data: [{ appId, userId: source, role: 'member' }, { appId, userId: target, role: 'member' }] });
}

describe('#6915 item 1: the App and Agent read filters', () => {
  it('lists an App collision on an organization App the admin reads, and drops it once the App is deleted', async () => {
    const app = await orgApp();
    await bothMembers(app.id);
    expect(await rows()).toContainEqual(expect.objectContaining({ kind: 'app', resourceId: app.id, rule: 'target-wins' }));
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect((await rows()).some(r => r.resourceId === app.id)).toBe(false);
  });

  it('lists an Agent subscription collision only on a live Agent the caller administers', async () => {
    // A platform ADMIN administers every Agent (requireAgentAccess), so only the deleted arm narrows the preview's audience
    // today; the reader and ADMIN arms are pinned on the gate itself with an organization's own members (item 4: the audience
    // grows when a non-admin proof holder can start a merge).
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `m6915-o2-${n}.example` }, select: { id: true, urn: true } });
    const sysOf = async (key: string) => (await db.memory.create({ data: { class: 'system', organizationId: org2.id, name: key, urn: `${org2.urn}:${key}` } })).id;
    const publicAgent = await db.agent.create({ data: { organizationId: org2.id, name: 'Public', urn: `${org2.urn}:public`, visibility: 'PUBLIC', systemMemoryId: await sysOf('psys') } });
    const orgAgent = await db.agent.create({ data: { organizationId: org2.id, name: 'Org', urn: `${org2.urn}:org`, visibility: 'ORGANIZATION', systemMemoryId: await sysOf('osys') } });
    for (const agentId of [publicAgent.id, orgAgent.id]) {
      await db.agentSubscription.createMany({ data: [{ userId: source, agentId, activatedAt: new Date() }, { userId: target, agentId, activatedAt: new Date() }] });
    }
    const agentRows = async (ctx: AuthRequest) => (await rows(ctx)).filter(r => r.kind === 'agent-subscription').map(r => r.resourceId).sort();
    expect(await agentRows(asAdmin())).toEqual([publicAgent.id, orgAgent.id].sort());
    const outsider = await person('m6915-outsider');
    const member = await person('m6915-member');
    const orgAdmin = await person('m6915-orgadmin');
    await db.orgMember.create({ data: { organizationId: org2.id, userId: member, role: 'CONTRIBUTOR' } });
    await db.orgMember.create({ data: { organizationId: org2.id, userId: orgAdmin, role: 'ADMIN' } });
    const asUser = (userId: string) => ({ db, userId, roles: ['READER'] } as AuthRequest);
    expect(await agentRows(asUser(outsider))).toEqual([]); // reads the PUBLIC Agent, administers neither
    expect(await agentRows(asUser(member))).toEqual([]); // reads both, administers neither
    expect(await agentRows(asUser(orgAdmin))).toEqual([publicAgent.id, orgAgent.id].sort());
    await db.agent.update({ where: { id: orgAgent.id }, data: { deletedAt: new Date() } });
    expect(await agentRows(asAdmin())).toEqual([publicAgent.id]);
  });
});

describe('#6915 item 3: app_security_reviewers collisions', () => {
  async function reviewedApp() {
    const app = await orgApp('reviewed');
    await db.appSecurityReviewer.createMany({ data: [{ appId: app.id, userId: source }, { appId: app.id, userId: target }] });
    return app;
  }

  it('lists a reviewer collision as target-wins to whoever manages the App, and the merge keeps only the target', async () => {
    const app = await reviewedApp();
    expect(await rows()).toContainEqual({ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' });
    await mergeUsers(db, { sourceUserId: source, targetUserId: target, actorUserId: admin });
    expect(await db.appSecurityReviewer.findMany({ where: { appId: app.id }, select: { userId: true } })).toEqual([{ userId: target }]);
  });

  it('lists nothing to a caller who does not manage the App, and lists it once they do', async () => {
    // A platform ADMIN manages every App (planManagesApp), so the gate is pinned with an organization member.
    const app = await reviewedApp();
    const member = await person('m6915-member');
    await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'CONTRIBUTOR' } });
    const asMember = { db, userId: member, roles: ['READER'] } as AuthRequest;
    expect((await rows(asMember)).some(r => r.kind === 'app-security-reviewer')).toBe(false);
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: member }, data: { role: 'ADMIN' } });
    expect(await rows(asMember)).toContainEqual({ kind: 'app-security-reviewer', resourceId: app.id, rule: 'target-wins' });
  });

  it.each(['source', 'target'] as const)('lists nothing while the %s is no longer an eligible reviewer', async who => {
    const app = await reviewedApp();
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: who === 'source' ? source : target }, data: { deletedAt: new Date() } });
    expect((await rows()).some(r => r.kind === 'app-security-reviewer' && r.resourceId === app.id)).toBe(false);
  });
});

describe('#6915 item 3: app_memory_links collisions', () => {
  async function knowledge(key: string, extra: Record<string, unknown> = {}) {
    return db.memory.create({ data: { name: key, urn: `${org.urn}:${key}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...extra } as never });
  }
  async function link(appId: string, memoryId: string) {
    await db.appMemoryLink.createMany({ data: [{ appId, memoryId, attachedBy: source }, { appId, memoryId, attachedBy: target }] });
  }

  it('lists one row per (App, memory) pair both accounts attached, keyed on the memory and naming the App', async () => {
    const [a, b] = [await orgApp('a'), await orgApp('b')];
    const memory = await knowledge('shared');
    await link(a.id, memory.id);
    await link(b.id, memory.id);
    const links = (await rows()).filter(r => r.kind === 'app-memory-link');
    expect(links).toHaveLength(2);
    expect(links).toEqual(expect.arrayContaining([
      { kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: a.id },
      { kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: b.id },
    ]));
    await mergeUsers(db, { sourceUserId: source, targetUserId: target, actorUserId: admin });
    expect(await db.appMemoryLink.findMany({ where: { memoryId: memory.id }, select: { appId: true, attachedBy: true }, orderBy: { appId: 'asc' } }))
      .toEqual([a.id, b.id].sort().map(appId => ({ appId, attachedBy: target })));
  });

  it('lists nothing for a memory the caller does not read in their own right', async () => {
    const app = await orgApp();
    const hidden = await db.memory.create({ data: { name: 'hidden', urn: `m6915-other-${n}:hidden`, class: 'knowledge', ownerUserId: other } });
    await link(app.id, hidden.id);
    expect((await rows()).some(r => r.kind === 'app-memory-link')).toBe(false);
  });

  it('lists nothing for a deleted memory', async () => {
    const app = await orgApp();
    const memory = await knowledge('gone', { deletedAt: new Date() });
    await link(app.id, memory.id);
    expect((await rows()).some(r => r.kind === 'app-memory-link')).toBe(false);
  });

  it('lists nothing on an App the caller cannot read, or reads only as a plain member', async () => {
    const app = await othersApp();
    const memory = await knowledge('k');
    await link(app.id, memory.id);
    expect((await rows()).some(r => r.kind === 'app-memory-link')).toBe(false);
    await db.appMember.create({ data: { appId: app.id, userId: admin, role: 'member' } });
    expect((await rows()).some(r => r.kind === 'app-memory-link')).toBe(false);
    await db.appMember.update({ where: { appId_userId: { appId: app.id, userId: admin } }, data: { role: 'owner' } });
    expect(await rows()).toContainEqual({ kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: app.id });
  });

  it('lists nothing to a caller from whom the App roster is withheld', async () => {
    // The attachers are a roster fact. For a person as themselves the withheld roster IS the member projection: an
    // organization's App withholds it from a plain App member outside the organization, who still reads the App and, here,
    // the memory (a member of the memory's organization). Joining the App's organization gives the roster, and the row.
    const reader = await person('m6915-reader');
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const org2 = await db.organization.create({ data: { name: 'Other', urn: `m6915-o3-${n}.example` }, select: { id: true, urn: true } });
    const app = await db.app.create({ data: { name: 'outer', urn: `${org2.urn}:outer`, organizationId: org2.id } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    const memory = await knowledge('outer-k');
    await link(app.id, memory.id);
    const asReader = { db, userId: reader, roles: ['READER'] } as AuthRequest;
    expect((await rows(asReader)).some(r => r.kind === 'app-memory-link')).toBe(false);
    await db.orgMember.create({ data: { organizationId: org2.id, userId: reader, role: 'READER' } });
    expect(await rows(asReader)).toContainEqual({ kind: 'app-memory-link', resourceId: memory.id, rule: 'target-wins', appId: app.id });
  });
});
