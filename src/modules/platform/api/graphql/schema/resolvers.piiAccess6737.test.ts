/**
 * #6737: who reads a personal-data access record beyond a live organization App: the members a person names as reviewers of
 * their own App (QNG A), the two readers of a deleted App (QNH A) or an uninstalled one (QNS A), and their list of deleted
 * Apps that still have a record (QNR A). Deletion, uninstall, reinstall and handle reuse go through the real doors.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { deleteUserAccount } from '../../../../auth/controller/operations/deleteUser.js';
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { purgeExpiredPiiAccessRecords } from '../../../lib/piiAccess/purge.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

const SET_LIST = `mutation($a: ID!) { setAppPiiAccessList(appRef: $a, entries: [{ kind: PATH, pattern: "data/**" }]) { revision } }`;
const GET_LIST = `query($a: ID!) { appPiiAccessList(appRef: $a) { revision } }`;
const SET_REVIEWERS = `mutation($a: ID!, $u: [ID!]!) { setAppSecurityReviewers(appRef: $a, userRefs: $u) { userId } }`;
const GET_REVIEWERS = `query($a: ID!) { appSecurityReviewers(appRef: $a) { userId } }`;
const RECORD = `mutation($a: ID!) { recordPiiAccess(appRef: $a, entry: { kind: ACCESS, toolName: "Read", harness: "claude", path: "data/a", listRevision: 1 }) { id } }`;
const LOG = `query($a: ID!, $limit: Int, $after: String) { piiAccessRecords(appRef: $a, limit: $limit, after: $after) { hasMore endCursor items { id kind } } }`;
const DELETED = `query($limit: Int, $after: String) { deletedAppsWithPiiAccessRecord(limit: $limit, after: $after) { hasMore endCursor items { appId name deletedAt } } }`;
const DELETE = `mutation($a: ID!) { deleteApp(ref: $a) }`;
const UNINSTALL = `mutation($a: ID!) { uninstallApp(ref: $a) }`;
const REINSTALL = `mutation($a: ID!) { reinstallApp(ref: $a) }`;

let org: { id: string }, otherOrg: { id: string };
let app: { id: string; urn: string }, mine: { id: string; urn: string };
let admin: string, orgOwner: string, reader: string, appOwnerMember: string, foreignAdmin: string, sam: string, kim: string, root: string;

const as = (userId: string, more: Partial<Context> = {}): Partial<Context> => ({ userId, roles: ['READER'], ...more });
async function run(query: string, variables: Record<string, unknown>, ctx: Partial<Context>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  const { data, errors } = res.body.singleResult;
  return { data: data as any, code: errors?.[0]?.extensions?.code as string | undefined, message: errors?.[0]?.message };
}
const user = async (handle: string) => (await db.user.create({ data: { id: generateId(), handle, name: handle } })).id;
const join = (organizationId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'READER') => db.orgMember.create({ data: { organizationId, userId, role } });
const makeApp = (slug: string, owner: { organizationId?: string; ownerUserId?: string }) =>
  db.app.create({ data: { id: generateId(), name: slug, urn: `pii.example:${slug}`, ...owner } });
const ok = async (r: ReturnType<typeof run>) => { const { code, message, data } = await r; expect({ code, message }).toEqual({ code: undefined, message: undefined }); return data; };
const kinds = async (a: string, ctx: Partial<Context>) => (await ok(run(LOG, { a }, ctx))).piiAccessRecords.items.map((i: any) => i.kind);
const listed = async (ctx: Partial<Context>) => (await ok(run(DELETED, {}, ctx))).deletedAppsWithPiiAccessRecord.items.map((i: any) => i.appId);

/** The one answer of every refused read, taken from an App that never existed. */
async function expectRefused(query: string, a: string, ctx: Partial<Context>, why = '') {
  const missing = await run(query, { a: generateId(), u: [] }, ctx);
  const { code, message } = await run(query, { a, u: [] }, ctx);
  expect({ code, message }, why).toEqual({ code: 'APP_NOT_FOUND', message: 'App not found.' });
  expect({ code, message }, why).toEqual({ code: missing.code, message: missing.message });
}

/** The personal-data list, named reviewers and one more row: three rows in all. */
async function fill(a: string, manager: string, reviewers: string[]) {
  await ok(run(SET_LIST, { a }, as(manager)));
  await ok(run(SET_REVIEWERS, { a, u: reviewers }, as(manager)));
  await ok(run(RECORD, { a }, as(manager)));
}
const ALL = ['ACCESS', 'REVIEWERS_CHANGE', 'LIST_CHANGE'];

async function workerSession(appId: string, userId: string) {
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'w', urn: `pii.example:w-${generateId()}` } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: 'w', slug: 'w' } });
  return (await db.session.create({ data: { id: generateId(), workerId: worker.id, userId, appId } })).id;
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'PII', urn: 'pii.example' } });
  otherOrg = await db.organization.create({ data: { id: generateId(), name: 'Other', urn: 'other.example' } });
  [admin, orgOwner, reader, appOwnerMember, foreignAdmin, sam, kim, root] =
    await Promise.all(['ada', 'olga', 'rita', 'amos', 'fred', 'sam', 'kim', 'root'].map(user));
  await join(org.id, admin, 'ADMIN');
  await join(org.id, orgOwner, 'OWNER');
  await join(org.id, reader, 'READER');
  await join(org.id, appOwnerMember, 'READER');
  await join(otherOrg.id, foreignAdmin, 'ADMIN');
  app = await makeApp('team', { organizationId: org.id });
  mine = await makeApp('mine', { ownerUserId: sam });
  await db.appMember.create({ data: { appId: app.id, userId: appOwnerMember, role: 'owner' } });
  await db.appMember.create({ data: { appId: mine.id, userId: kim, role: 'guide' } });
});

/** Everyone but the two readers of the organization's App, once it is deleted or uninstalled. */
async function strangers(): Promise<Array<[string, Partial<Context>]>> {
  return [
    ['a named reviewer', as(reader)], ['a former App manager', as(appOwnerMember)], ['an admin of another organization', as(foreignAdmin)],
    ['a platform admin', as(root, { roles: ['ADMIN'] })], ['a platform owner', as(root, { roles: ['OWNER'] })], ['nobody', {}], ['an App key', { appId: app.id, appKeyId: 'k' }],
    ['an App key of the admin', as(admin, { appId: app.id, appKeyId: 'k' })], ['an impersonation', as(admin, { impersonation: { orgId: org.id } as never })],
    ['a run', as(admin, { appId: app.id, clientId: 'run:x' })], ['a worker session', as(admin, { sessionId: await workerSession((await makeApp('live', { organizationId: org.id })).id, admin) })],
  ];
}

describe('reviewers of an App a person owns (QNG A)', () => {
  it('the owner names a live member, who reads the record and gets no write', async () => {
    expect((await ok(run(SET_REVIEWERS, { a: mine.id, u: [kim, sam] }, as(sam)))).setAppSecurityReviewers.map((r: any) => r.userId).sort()).toEqual([kim, sam].sort());
    expect(await kinds(mine.id, as(kim))).toEqual(['REVIEWERS_CHANGE']);
    for (const q of [SET_LIST, SET_REVIEWERS, GET_REVIEWERS]) await expectRefused(q, mine.id, as(kim));
  });

  it('refuses whoever is not a member of that App like an unknown person, and the message names the rule', async () => {
    const gone = await user('gone');
    await db.appMember.create({ data: { appId: mine.id, userId: gone, role: 'guide' } });
    await db.user.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    // reader is a member of an organization, and appOwnerMember of ANOTHER App.
    const answers = await Promise.all([reader, appOwnerMember, gone, generateId()].map((u) => run(SET_REVIEWERS, { a: mine.id, u: [kim, u] }, as(sam))));
    expect(new Set(answers.map((a) => `${a.code}|${a.message}`)).size).toBe(1);
    expect(answers[0].code).toBe('SECURITY_REVIEWER_NOT_ELIGIBLE');
    expect(answers[0].message).toMatch(/person-owned App, its owner or a member of the App/);
    expect(await db.appSecurityReviewer.count()).toBe(0);
  });

  it('a named member who is no longer in the App reads nothing, though the row is still there', async () => {
    await ok(run(SET_REVIEWERS, { a: mine.id, u: [kim] }, as(sam)));
    expect(await kinds(mine.id, as(kim))).toHaveLength(1);
    await db.appMember.deleteMany({ where: { appId: mine.id, userId: kim } });
    expect(await db.appSecurityReviewer.count({ where: { userId: kim } })).toBe(1);
    await expectRefused(LOG, mine.id, as(kim));
    expect((await ok(run(GET_REVIEWERS, { a: mine.id }, as(sam)))).appSecurityReviewers).toEqual([]);
  });

  it('a named member whose account is deleted is no longer among the reviewers', async () => {
    await ok(run(SET_REVIEWERS, { a: mine.id, u: [kim] }, as(sam)));
    await db.user.update({ where: { id: kim }, data: { deletedAt: new Date() } });
    expect((await ok(run(GET_REVIEWERS, { a: mine.id }, as(sam)))).appSecurityReviewers).toEqual([]);
  });

  it('an App an organization owns still takes members of the organization only', async () => {
    const guest = await user('guest');
    await db.appMember.create({ data: { appId: app.id, userId: guest, role: 'guide' } });
    expect((await run(SET_REVIEWERS, { a: app.id, u: [guest] }, as(admin))).code).toBe('SECURITY_REVIEWER_NOT_ELIGIBLE');
    await ok(run(SET_REVIEWERS, { a: app.id, u: [reader] }, as(admin)));
  });
});

describe('the names the record and the reviewers show', () => {
  const ACTORS = `query($a: ID!) { piiAccessRecords(appRef: $a) { items { kind actor { kind id name erased } } } }`;
  const NAMED = `query($a: ID!) { appSecurityReviewers(appRef: $a) { userId name } }`;
  const SET_NAMED = `mutation($a: ID!, $u: [ID!]!) { setAppSecurityReviewers(appRef: $a, userRefs: $u) { userId name } }`;
  /** The person behind the one ACCESS row, which kim wrote. */
  const actor = async (ctx: Partial<Context>) =>
    (await ok(run(ACTORS, { a: mine.id }, ctx))).piiAccessRecords.items.find((i: any) => i.kind === 'ACCESS').actor;
  const named = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.userId, r.name]));
  const reviewers = async (ctx: Partial<Context>) => named((await ok(run(NAMED, { a: mine.id }, ctx))).appSecurityReviewers);
  const meet = async () => { await join(otherOrg.id, sam, 'READER'); await join(otherOrg.id, kim, 'READER'); };

  beforeEach(async () => {
    await ok(run(SET_LIST, { a: mine.id }, as(sam)));
    await ok(run(SET_REVIEWERS, { a: mine.id, u: [kim, sam] }, as(sam)));
    await ok(run(RECORD, { a: mine.id }, as(kim)));
  });

  it('the record: a person of no common organization is an id without a name, named or not, and is not erased', async () => {
    const unnamed = { kind: 'PERSON', id: kim, name: null, erased: false };
    expect(await actor(as(sam))).toEqual(unnamed);
    await db.user.update({ where: { id: kim }, data: { name: null } });
    expect(await actor(as(sam))).toEqual(unnamed);
  });

  it('the record: themselves, a member of a common organization and a platform admin see the name', async () => {
    expect((await actor(as(kim))).name).toBe('kim');
    expect((await actor(as(sam, { roles: ['ADMIN'] }))).name).toBe('kim');
    await meet();
    expect((await actor(as(sam))).name).toBe('kim');
    await db.orgMember.updateMany({ where: { userId: kim }, data: { deletedAt: new Date() } });
    expect((await actor(as(sam))).name).toBeNull();
  });

  it('the record of a deleted App follows the same rule', async () => {
    await ok(run(DELETE, { a: mine.id }, as(sam)));
    expect(await actor(as(sam))).toEqual({ kind: 'PERSON', id: kim, name: null, erased: false });
  });

  it('the reviewers, read and set: a person of no common organization is an id without a name, named or not', async () => {
    const without = { [sam]: 'sam', [kim]: null };
    expect(await reviewers(as(sam))).toEqual(without);
    expect(named((await ok(run(SET_NAMED, { a: mine.id, u: [kim, sam] }, as(sam)))).setAppSecurityReviewers)).toEqual(without);
    await db.user.update({ where: { id: kim }, data: { name: null } });
    expect(await reviewers(as(sam))).toEqual(without);
  });

  it('the reviewers, read and set: a member of a common organization is named', async () => {
    await meet();
    const both = { [sam]: 'sam', [kim]: 'kim' };
    expect(await reviewers(as(sam))).toEqual(both);
    expect(named((await ok(run(SET_NAMED, { a: mine.id, u: [kim, sam] }, as(sam)))).setAppSecurityReviewers)).toEqual(both);
  });

  it('a person without a name shows none to whoever may see it, and the handle never stands in', async () => {
    await meet();
    for (const name of [null, '']) {
      await db.user.update({ where: { id: kim }, data: { name } });
      expect(await actor(as(sam))).toEqual({ kind: 'PERSON', id: kim, name: null, erased: false });
      expect(await reviewers(as(sam))).toEqual({ [sam]: 'sam', [kim]: null });
    }
  });
});

describe('the record of a deleted App (QNH A)', () => {
  it('its organization\'s admins and owners page through the whole record, by id only', async () => {
    await fill(app.id, admin, [reader]);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    for (const who of [admin, orgOwner]) {
      const seen: string[] = [];
      for (let after: string | null = null, more = true; more;) {
        const page: any = (await ok(run(LOG, { a: app.id, limit: 1, after }, as(who)))).piiAccessRecords;
        seen.push(...page.items.map((i: any) => i.kind));
        ({ endCursor: after, hasMore: more } = page);
      }
      expect(seen).toEqual(ALL);
    }
    for (const a of [app.urn, `hrn:app:${app.urn}`]) expect((await run(LOG, { a }, as(admin))).code).toBe('APP_NOT_FOUND');
  });

  it.each([['deleted', { deletedAt: new Date() }], ['uninstalled', { uninstalledAt: new Date() }]])('a URN does not reach an App that is %s just after the URN was looked up', async (_, gone) => {
    await fill(app.id, admin, []);
    let ended = 0;
    const findFirst = async (args: any) => {
      const found = await db.app.findFirst(args);
      if (args.where.urn && found) ended += (await db.app.updateMany({ where: { id: app.id }, data: gone })).count;
      return found;
    };
    const apps = new Proxy(db.app, { get: (t, k) => (k === 'findFirst' ? findFirst : Reflect.get(t, k)) });
    const racing = new Proxy(db, { get: (t, k) => (k === 'app' ? apps : Reflect.get(t, k)) });
    expect((await run(LOG, { a: `hrn:app:${app.urn}` }, as(admin, { db: racing as never }))).code).toBe('APP_NOT_FOUND');
    expect(ended).toBe(1);
    expect(await kinds(app.id, as(admin))).toEqual(ALL);
  });

  it('the person who owned it reads it, and a member they named does not', async () => {
    await fill(mine.id, sam, [kim]);
    await ok(run(DELETE, { a: mine.id }, as(sam)));
    expect(await kinds(mine.id, as(sam))).toEqual(ALL);
    await expectRefused(LOG, mine.id, as(kim));
    await expectRefused(LOG, mine.id, as(root, { roles: ['ADMIN'] }));
  });

  it('everyone else gets the answer of a missing App', async () => {
    await fill(app.id, admin, [reader]);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    for (const [why, ctx] of await strangers()) await expectRefused(LOG, app.id, ctx, why);
  });

  it('the standing is judged at the read: a demoted or departed admin is refused, a new one admitted', async () => {
    await fill(app.id, admin, []);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    await db.orgMember.updateMany({ where: { userId: admin }, data: { role: 'READER' } });
    await expectRefused(LOG, app.id, as(admin));
    await db.orgMember.updateMany({ where: { userId: admin }, data: { role: 'ADMIN', deletedAt: new Date() } });
    await expectRefused(LOG, app.id, as(admin));
    await db.orgMember.updateMany({ where: { userId: reader }, data: { role: 'ADMIN' } });
    expect(await kinds(app.id, as(reader))).toEqual(ALL);
  });

  it('a new App under the handle hard-deletes the old one: its readers still read by id, the new managers never', async () => {
    await fill(app.id, admin, []);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'a', urn: 'pii.example:agent-a' } });
    const next = await (resolvers as any).Mutation.createApp({}, { orgRef: org.id, agentRef: agent.id, name: 'Next', urn: 'team' }, { db, roles: ['READER'], userId: orgOwner });
    expect(await db.app.findUnique({ where: { id: app.id } })).toBeNull();
    expect(next.urn).toBe(app.urn);
    await db.appMember.create({ data: { appId: next.id, userId: reader, role: 'owner' } });

    expect(await kinds(app.id, as(admin))).toEqual(ALL);
    await expectRefused(LOG, app.id, as(reader));
    expect(await kinds(`hrn:app:${app.urn}`, as(reader))).toEqual([]);
    expect(await kinds(`hrn:app:${app.urn}`, as(admin))).toEqual([]);
  });

  it('an account merge carries the owner\'s right to the survivor', async () => {
    await fill(mine.id, sam, []);
    await ok(run(DELETE, { a: mine.id }, as(sam)));
    const platform = await db.user.create({ data: { id: generateId(), handle: 'boss', roles: ['ADMIN'] } });
    await mergeUsers(db, { sourceUserId: sam, targetUserId: kim, actorUserId: platform.id });
    expect(await kinds(mine.id, as(kim))).toEqual(ALL);
    expect(await listed(as(kim))).toEqual([mine.id]);
    await expectRefused(LOG, mine.id, as(sam));
  });

  it('with the owner\'s account erased or the organization deleted nobody reads it, and its rows stay', async () => {
    await fill(mine.id, sam, []);
    await fill(app.id, admin, []);
    await ok(run(DELETE, { a: mine.id }, as(sam)));
    await ok(run(DELETE, { a: app.id }, as(admin)));
    await deleteUserAccount(db, { targetUserId: sam, actorUserId: sam });
    await db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } });
    for (const who of [sam, admin, orgOwner]) {
      await expectRefused(LOG, mine.id, as(who));
      await expectRefused(LOG, app.id, as(who));
      expect(await listed(as(who))).toEqual([]);
    }
    expect(await db.piiAccessRecord.count()).toBe(6);
  });

  it('an App whose owner was never stored has no reader', async () => {
    await fill(app.id, admin, []);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    await db.piiAccessAppOwner.deleteMany();
    await expectRefused(LOG, app.id, as(admin));
    expect(await listed(as(admin))).toEqual([]);
  });

  it('nor has one that was uninstalled first: the uninstalled App\'s readers end with its deletion', async () => {
    await fill(app.id, admin, []);
    await ok(run(UNINSTALL, { a: app.id }, as(admin)));
    await ok(run(DELETE, { a: app.id }, as(admin)));
    await db.piiAccessAppOwner.deleteMany();
    await expectRefused(LOG, app.id, as(admin));
  });

  it('nothing else of it is readable and no write is accepted', async () => {
    await fill(app.id, admin, [reader]);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    for (const q of [GET_LIST, GET_REVIEWERS, SET_LIST, SET_REVIEWERS, RECORD]) await expectRefused(q, app.id, as(admin));
    expect(await db.piiAccessRecord.count()).toBe(3);
  });
});

describe('the list of deleted Apps that still have a record (QNR A)', () => {
  it('shows each reader their own Apps, with id, last name and deletion time', async () => {
    const theirs = await makeApp('theirs', { organizationId: otherOrg.id });
    await fill(app.id, admin, [reader]);
    await fill(mine.id, sam, [kim]);
    await fill(theirs.id, foreignAdmin, []);
    await db.app.update({ where: { id: app.id }, data: { name: 'Renamed' } });
    for (const [a, who] of [[app.id, admin], [mine.id, sam], [theirs.id, foreignAdmin]]) await ok(run(DELETE, { a }, as(who)));
    const { deletedAt } = await db.app.findUniqueOrThrow({ where: { id: app.id } });

    const { items, hasMore } = (await ok(run(DELETED, {}, as(admin)))).deletedAppsWithPiiAccessRecord;
    expect(hasMore).toBe(false);
    expect(items).toEqual([{ appId: app.id, name: 'Renamed', deletedAt: deletedAt!.toISOString() }]);
    expect(await listed(as(orgOwner))).toEqual([app.id]);
    expect(await listed(as(sam))).toEqual([mine.id]);
    expect(await listed(as(foreignAdmin))).toEqual([theirs.id]);
    for (const ctx of [as(reader), as(kim), as(appOwnerMember), as(root, { roles: ['ADMIN'] })]) expect(await listed(ctx)).toEqual([]);
  });

  it('is a person\'s own act: every other principal is refused', async () => {
    await fill(app.id, admin, []);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    const refused = (await strangers()).filter(([why]) => /nobody|App key|impersonation|run|worker/.test(why));
    expect(refused).toHaveLength(6);
    for (const [why, ctx] of refused) expect((await run(DELETED, {}, ctx)).code, why).toBe('APP_NOT_FOUND');
  });

  it('holds no live App, no uninstalled one and none without a record', async () => {
    const bare = await makeApp('bare', { organizationId: org.id });
    const live = await makeApp('live', { organizationId: org.id });
    for (const a of [app.id, live.id]) await fill(a, admin, []);
    await ok(run(DELETE, { a: bare.id }, as(admin)));
    await ok(run(UNINSTALL, { a: app.id }, as(admin)));
    expect(await listed(as(admin))).toEqual([]);
    await ok(run(DELETE, { a: app.id }, as(admin)));
    expect(await listed(as(admin))).toEqual([app.id]);
  });

  it('drops an App when the sweep removes the last row of its record', async () => {
    const at = (age: string) => db.$executeRaw`INSERT INTO pii_access_records (id, app_id, kind, actor_user_id, tool_name, harness, path, list_revision, recorded_at)
      VALUES (${generateId()}, ${app.id}, 'ACCESS', 'u', 'Read', 'claude', 'data/a', 1, (clock_timestamp() AT TIME ZONE 'UTC') - ${age}::interval)`;
    await at('14 months');
    await at('13 months 1 day');
    await ok(run(DELETE, { a: app.id }, as(admin)));
    await purgeExpiredPiiAccessRecords(db, { batchSize: 1, maxBatches: 1 });
    expect(await listed(as(admin))).toEqual([app.id]);
    expect(await kinds(app.id, as(admin))).toHaveLength(1);
    await purgeExpiredPiiAccessRecords(db);
    expect(await listed(as(admin))).toEqual([]);
    expect(await db.piiAccessAppOwner.count()).toBe(0); // the App's name goes with its record
  });

  it('shows no App whose last row is gone, also before the sweep has removed its stored owner', async () => {
    await db.$executeRaw`INSERT INTO pii_access_records (id, app_id, kind, actor_user_id, tool_name, harness, path, list_revision, recorded_at)
      VALUES (${generateId()}, ${app.id}, 'ACCESS', 'u', 'Read', 'claude', 'data/a', 1, (clock_timestamp() AT TIME ZONE 'UTC') - interval '14 months')`;
    await ok(run(DELETE, { a: app.id }, as(admin)));
    expect(await listed(as(admin))).toEqual([app.id]);
    await db.piiAccessRecord.deleteMany();
    expect(await db.piiAccessAppOwner.count()).toBe(1);
    expect(await listed(as(admin))).toEqual([]);
  });

  it('pages, the latest deletion first', async () => {
    const apps = [];
    for (const slug of ['p1', 'p2', 'p3']) {
      const a = await makeApp(slug, { organizationId: org.id });
      await fill(a.id, admin, []);
      await ok(run(DELETE, { a: a.id }, as(admin)));
      apps.unshift(a.id);
    }
    const first = (await ok(run(DELETED, { limit: 2 }, as(admin)))).deletedAppsWithPiiAccessRecord;
    const rest = (await ok(run(DELETED, { limit: 2, after: first.endCursor }, as(admin)))).deletedAppsWithPiiAccessRecord;
    expect([first.hasMore, rest.hasMore]).toEqual([true, false]);
    expect([...first.items, ...rest.items].map((i: any) => i.appId)).toEqual(apps);
    expect((await run(DELETED, { after: 'x' }, as(admin))).code).toBe('BAD_USER_INPUT');
  });
});

describe('the record of an uninstalled App (QNS A)', () => {
  it('only the two readers read it, by id; the normal readers return with the reinstall', async () => {
    await fill(app.id, admin, [reader]);
    await ok(run(UNINSTALL, { a: app.id }, as(admin)));
    for (const who of [admin, orgOwner]) expect(await kinds(app.id, as(who))).toEqual(ALL);
    expect((await run(LOG, { a: `hrn:app:${app.urn}` }, as(admin))).code).toBe('APP_NOT_FOUND');
    for (const [why, ctx] of await strangers()) await expectRefused(LOG, app.id, ctx, why);
    for (const q of [GET_LIST, GET_REVIEWERS, SET_LIST, SET_REVIEWERS, RECORD]) await expectRefused(q, app.id, as(admin));

    await ok(run(REINSTALL, { a: app.id }, as(admin)));
    for (const who of [admin, reader, appOwnerMember]) expect(await kinds(app.id, as(who))).toEqual(ALL);
  });

  it('the person who owns it reads it, and a member they named does not until the reinstall', async () => {
    await fill(mine.id, sam, [kim]);
    await ok(run(UNINSTALL, { a: mine.id }, as(sam)));
    expect(await kinds(mine.id, as(sam))).toEqual(ALL);
    await expectRefused(LOG, mine.id, as(kim));
    await ok(run(REINSTALL, { a: mine.id }, as(sam)));
    expect(await kinds(mine.id, as(kim))).toEqual(ALL);
  });

  it('a deleted organization leaves an uninstalled App no reader', async () => {
    await fill(app.id, admin, []);
    await ok(run(UNINSTALL, { a: app.id }, as(admin)));
    await db.organization.update({ where: { id: org.id }, data: { deletedAt: new Date() } });
    await expectRefused(LOG, app.id, as(admin));
  });
});
