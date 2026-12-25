/**
 * hadron-internal#106 (cor:dmo:050:02, cor:dmo:050:12): "this App runs this Agent" has one audience on every list that answers
 * it: `apps(filter: {agentRef})`, `Agent.apps` and `Agent.appAgents`. The App's owning user and a CURRENT owner-role member of a
 * user-owned App see the App; a plain member of a user-owned App, and a plain member of an organization's App who is outside the
 * organization, do not; a member of the owning organization does, as before; an owner-role row on an organization's App counts
 * as `orgAppOwnerMemberWhere` rules, the same on every list; an impersonated session gets nothing through the owner or member
 * arms. The filtered list decides in its `where`, so `total` and paging agree with the rows.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { isUserOwnedAppOwnerMember, userOwnedAppOwnerMemberIds } from './resolvers.helpers.app.js';

const A = (resolvers as any).Agent;
const Q = (resolvers as any).Query;
const as = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;
const admin = (userId: string, over: Partial<Context> = {}) => as(userId, { roles: ['ADMIN'], ...over } as never);

let owner: { id: string }, boss: { id: string }, cook: { id: string }, solo: { id: string }, outsideBoss: { id: string };
let orgReader: { id: string };
let app: { id: string }, soloApp: { id: string }, orgApp: { id: string };
let orgId: string;
let agentId: string;

const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });
const userApp = (name: string, ownerUserId: string) =>
  db.app.create({ data: { id: generateId(), name, urn: `${name}-${generateId().slice(-6)}:papp`, ownerUserId } });

beforeEach(async () => {
  await cleanDb(db);
  [owner, boss, cook, solo, outsideBoss, orgReader] = await Promise.all(
    ['abowner', 'abboss', 'abcook', 'absolo', 'aboutboss', 'aborg'].map(user),
  );
  app = await userApp('abapp', owner.id);
  await createDbAppMember(db, app.id, owner.id, 'owner');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  await createDbAppMember(db, app.id, cook.id, 'cook');
  soloApp = await userApp('absolo', solo.id); // its owning user holds no AppMember row
  const org = await db.organization.create({ data: { id: generateId(), name: 'AbOrg', urn: `aborg-${generateId().slice(-6)}` } });
  orgId = org.id;
  orgApp = await db.app.create({ data: { id: generateId(), name: 'aborgapp', urn: `${org.urn}:orgapp`, organizationId: org.id } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: orgReader.id, role: 'READER' } as never });
  await createDbAppMember(db, orgApp.id, outsideBoss.id, 'owner'); // an owner-role member outside the organization
  await createDbAppMember(db, orgApp.id, cook.id, 'cook'); // a plain member outside the organization
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Ab', urn: `${org.urn}:ab`, organizationId: org.id, visibility: 'PUBLIC' } });
  agentId = agent.id;
  await Promise.all([app, soloApp, orgApp].map((a) => createDbAppAgent(db, a.id, agentId)));
});

const filtered = async (ctx: Context) => {
  const page = await Q.apps({}, { filter: { agentRef: agentId } }, ctx);
  return { ids: page.items.map((a: { id: string }) => a.id), total: page.total as number };
};
const appsSeenBy = async (ctx: Context) => (await A.apps({ id: agentId }, {}, ctx)).map((a: { id: string }) => a.id);
const appAgentsSeenBy = async (ctx: Context) => (await A.appAgents({ id: agentId }, {}, ctx)).map((r: { appId: string }) => r.appId);

describe('hadron-internal#106 apps(filter: {agentRef}) has the audience of Agent.apps', () => {
  it('a current owner-role member finds the user-owned App, and total counts it', async () => {
    const got = await filtered(as(boss.id));
    expect(got.ids).toEqual([app.id]);
    expect(got.total).toBe(1);
  });

  it('an owner-role member outside the organization gets the answer Agent.apps gives, and total counts it', async () => {
    // One audience for both lists; which owner-role rows of an organization's App count is the organization-App owner
    // predicate's rule (orgAppOwnerMemberWhere), which both lists take, and is held where that predicate is pinned.
    const got = await filtered(as(outsideBoss.id));
    expect([...got.ids].sort()).toEqual([...(await appsSeenBy(as(outsideBoss.id)))].sort());
    expect(got.total).toBe(got.ids.length);
  });

  it('a platform admin who is an owner-role member of another user\'s App finds it, and total counts it', async () => {
    const got = await filtered(admin(boss.id));
    expect(got.ids).toContain(app.id);
    expect(got.ids).not.toContain(soloApp.id); // another user's App the admin holds no role on
    expect(got.total).toBe(got.ids.length);
  });

  it('a plain member gets no row and total 0, for a user-owned App and as an outside member of an organization\'s App', async () => {
    expect(await filtered(as(cook.id))).toEqual({ ids: [], total: 0 });
  });

  it('a platform admin who is a plain member of another user\'s App gets no row for it, and total does not count it', async () => {
    const got = await filtered(admin(cook.id));
    expect(got.ids).not.toContain(app.id);
    expect(got.total).toBe(got.ids.length);
  });

  it('the owning user and a member of the owning organization keep what they saw', async () => {
    expect((await filtered(as(owner.id))).ids).toEqual([app.id]);
    expect((await filtered(as(solo.id))).ids).toEqual([soloApp.id]);
    expect((await filtered(as(orgReader.id))).ids).toEqual([orgApp.id]);
  });

  it('an impersonated session gets no row through the owner-role arms', async () => {
    const imp = { impersonation: { orgId } } as never;
    expect((await filtered(as(boss.id, imp))).ids).not.toContain(app.id);
    expect((await filtered(as(outsideBoss.id, imp))).ids).not.toContain(orgApp.id);
    expect((await filtered(admin(boss.id, imp))).ids).not.toContain(app.id);
  });
});

describe('hadron-internal#106 the owning user needs no member row on Agent.apps and Agent.appAgents', () => {
  it('the owning user with no AppMember row sees the App on both fields', async () => {
    expect(await appsSeenBy(as(solo.id))).toContain(soloApp.id);
    expect(await appAgentsSeenBy(as(solo.id))).toContain(soloApp.id);
  });

  it('an impersonated session of that owning user sees it on neither field', async () => {
    const imp = { impersonation: { orgId } } as never;
    expect(await appsSeenBy(as(solo.id, imp))).not.toContain(soloApp.id);
    expect(await appAgentsSeenBy(as(solo.id, imp))).not.toContain(soloApp.id);
  });

  it('another user gets no row for it', async () => {
    expect(await appsSeenBy(as(boss.id))).not.toContain(soloApp.id);
    expect(await appAgentsSeenBy(as(boss.id))).not.toContain(soloApp.id);
  });
});

describe('hadron-internal#106 the row check where no prefilter runs (platform admin)', () => {
  it('a platform admin who is an owner-role member and is impersonating gets no row on either field', async () => {
    const ctx = admin(boss.id, { impersonation: { orgId } } as never);
    expect(await appsSeenBy(ctx)).not.toContain(app.id);
    expect(await appAgentsSeenBy(ctx)).not.toContain(app.id);
  });

  it('an owner-role member of a soft-deleted user-owned App gets no row on either field, as a platform admin', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await appsSeenBy(admin(boss.id))).not.toContain(app.id);
    expect(await appAgentsSeenBy(admin(boss.id))).not.toContain(app.id);
    expect((await filtered(admin(boss.id))).ids).not.toContain(app.id);
  });
});

describe('hadron-internal#106 the owner-role member row is read with the App, in one statement', () => {
  it('a row loaded before the App was deleted does not admit, on the point query or the batch', async () => {
    const stale = await db.app.findUniqueOrThrow({ where: { id: app.id } }); // loaded live
    expect(await isUserOwnedAppOwnerMember(as(boss.id), stale)).toBe(true);
    expect(await userOwnedAppOwnerMemberIds(db, boss.id, [app.id])).toEqual(new Set([app.id]));
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await isUserOwnedAppOwnerMember(as(boss.id), stale)).toBe(false);
    expect(await userOwnedAppOwnerMemberIds(db, boss.id, [app.id])).toEqual(new Set());
  });

  it('a plain member row does not count, and an empty id list reads nothing', async () => {
    expect(await userOwnedAppOwnerMemberIds(db, cook.id, [app.id])).toEqual(new Set());
    expect(await userOwnedAppOwnerMemberIds(db, boss.id, [])).toEqual(new Set());
  });
});
