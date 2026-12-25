/**
 * #6849: the personal-data access record gives people and workers an addressable `urn` (a person `hrn:user:<handle>`, a worker
 * `hrn:worker:<root>:<app-slug>:<worker-slug>`, built on the slug), and a `REVIEWERS_CHANGE` row carries `reviewers` beside
 * `reviewerUserIds`. A null `urn` is never an error and is never the viewer's doing (cor:acl:070:01); a name the viewer may not
 * see is the handle in `reviewers`. Who may read the record and the reviewers does not change.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

const SET_LIST = `mutation($a: ID!) { setAppPiiAccessList(appRef: $a, entries: [{ kind: PATH, pattern: "data/**" }]) { revision } }`;
const SET_REVIEWERS = `mutation($a: ID!, $u: [ID!]!) { setAppSecurityReviewers(appRef: $a, userRefs: $u) { userId name urn } }`;
const GET_REVIEWERS = `query($a: ID!) { appSecurityReviewers(appRef: $a) { userId name urn } }`;
const LOG = `query($a: ID!) { piiAccessRecords(appRef: $a, limit: 50) { items { id kind actor { kind id name urn erased } reviewerUserIds reviewers { id name urn erased } } } }`;

let org: { id: string }, app: { id: string; urn: string };
let manager: string, member: string, rex: string;

const as = (userId: string, more: Partial<Context> = {}): Partial<Context> => ({ userId, roles: ['READER'], ...more });
async function run(query: string, variables: Record<string, unknown>, ctx: Partial<Context>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  const { data, errors } = res.body.singleResult;
  return { data: data as any, code: errors?.[0]?.extensions?.code as string | undefined, message: errors?.[0]?.message };
}
const user = async (handle: string, inOrg?: 'ADMIN' | 'READER', name: string | null = handle) => {
  const u = await db.user.create({ data: { id: generateId(), handle, name } });
  if (inOrg) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: inOrg } });
  return u.id;
};
async function makeWorker(slug: string, name: string, retired = false) {
  const agent = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `pii.example:${slug}-agent` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  return (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agent.id, name, slug, retiredAt: retired ? new Date() : null } })).id;
}
async function accessRow(actor: { actorUserId: string } | { workerId: string }) {
  // A worker row names the worker's session too (chk_pii_access_actor).
  const who = 'workerId' in actor ? { ...actor, sessionId: (await db.session.create({ data: { id: generateId(), workerId: actor.workerId, userId: null, appId: app.id } })).id } : actor;
  return db.piiAccessRecord.create({ data: { appId: app.id, kind: 'ACCESS', toolName: 'Read', harness: 'claude', path: 'data/a', listRevision: 1, ...who } as never });
}
const log = async (viewer = manager) => (await run(LOG, { a: app.id }, as(viewer))).data.piiAccessRecords.items as any[];
const actorOf = (items: any[], id: string) => items.find((i) => i.actor.id === id).actor;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'PII', urn: 'pii.example' } });
  manager = await user('mia', 'ADMIN');
  member = await user('max', 'READER', 'Max Member');
  rex = await user('rex', 'READER', 'Rex Reviewer');
  app = await db.app.create({ data: { id: generateId(), name: 'team', urn: 'pii.example:team', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member, role: 'guide' } });
  expect((await run(SET_LIST, { a: app.id }, as(manager))).code).toBeUndefined();
});

describe('#6849 the reviewers carry a urn', () => {
  it('appSecurityReviewers and setAppSecurityReviewers return hrn:user:<handle>', async () => {
    const set = await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    expect(set.code).toBeUndefined();
    expect(set.data.setAppSecurityReviewers).toEqual([{ userId: member, name: 'Max Member', urn: 'hrn:user:max' }]);
    expect((await run(GET_REVIEWERS, { a: app.id }, as(manager))).data.appSecurityReviewers).toEqual([{ userId: member, name: 'Max Member', urn: 'hrn:user:max' }]);
  });
});

describe('#6849 the actors carry a urn', () => {
  it('a person is hrn:user:<handle>; a worker is built on its slug, not its name; a retired worker keeps it', async () => {
    const live = await makeWorker('wendy-slug', 'Wendy The Worker');
    const old = await makeWorker('olga-slug', 'Olga', true);
    await accessRow({ actorUserId: member }); await accessRow({ workerId: live }); await accessRow({ workerId: old });
    const items = await log();
    expect(actorOf(items, member)).toMatchObject({ kind: 'PERSON', name: 'Max Member', urn: 'hrn:user:max', erased: false });
    expect(actorOf(items, live)).toMatchObject({ kind: 'WORKER', name: 'Wendy The Worker', urn: 'hrn:worker:pii.example:team:wendy-slug', erased: false });
    expect(actorOf(items, old)).toMatchObject({ kind: 'WORKER', urn: 'hrn:worker:pii.example:team:olga-slug', erased: false });
  });

  it('an erased account keeps its id and loses its name and urn; the rest of the page is intact', async () => {
    await accessRow({ actorUserId: member }); await accessRow({ actorUserId: manager });
    await db.user.update({ where: { id: member }, data: { deletedAt: new Date() } });
    const items = await log();
    expect(actorOf(items, member)).toEqual({ kind: 'PERSON', id: member, name: null, urn: null, erased: true });
    expect(actorOf(items, manager)).toMatchObject({ urn: 'hrn:user:mia', erased: false });
  });

  it('an account whose handle cannot form a urn has a null urn and no error', async () => {
    const odd = await user('Odd Handle!', 'READER');
    await accessRow({ actorUserId: odd });
    const r = await run(LOG, { a: app.id }, as(manager));
    expect(r.code).toBeUndefined();
    expect(actorOf(r.data.piiAccessRecords.items, odd)).toMatchObject({ urn: null, erased: false });
  });

  it("a worker's urn is null on a read of a deleted or an uninstalled App's record (the App's handle may be reused)", async () => {
    const live = await makeWorker('wendy-slug', 'Wendy');
    await accessRow({ workerId: live });
    for (const gone of [{ uninstalledAt: new Date() }, { uninstalledAt: null, deletedAt: new Date() }]) {
      await db.app.update({ where: { id: app.id }, data: gone });
      const r = await run(LOG, { a: app.id }, as(manager));
      expect(r.code, JSON.stringify(gone)).toBeUndefined();
      expect(actorOf(r.data.piiAccessRecords.items, live)).toMatchObject({ kind: 'WORKER', urn: null });
    }
  });
});

describe('#6849 a REVIEWERS_CHANGE row carries reviewers beside reviewerUserIds', () => {
  it('lists them in the same order with id, name, urn and erased; other kinds and an empty set', async () => {
    await accessRow({ actorUserId: member });
    await run(SET_REVIEWERS, { a: app.id, u: [member, rex] }, as(manager));
    await run(SET_REVIEWERS, { a: app.id, u: [] }, as(manager));
    const items = await log();
    const changes = items.filter((i) => i.kind === 'REVIEWERS_CHANGE');
    expect(changes).toHaveLength(2);
    const [empty, both] = changes; // newest first
    expect(empty.reviewerUserIds).toEqual([]);
    expect(empty.reviewers).toEqual([]);
    expect(both.reviewerUserIds).toEqual([member, rex].sort());
    expect(both.reviewers.map((r: { id: string }) => r.id)).toEqual(both.reviewerUserIds);
    expect(both.reviewers.find((r: { id: string }) => r.id === member)).toEqual({ id: member, name: 'Max Member', urn: 'hrn:user:max', erased: false });
    const access = items.find((i) => i.kind === 'ACCESS');
    expect(access.reviewerUserIds).toBeNull();
    expect(access.reviewers).toBeNull();
  });

  it('a person who is gone is erased in a past set: id kept, no name, no urn', async () => {
    await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    await db.user.update({ where: { id: member }, data: { deletedAt: new Date() } });
    const change = (await log()).find((i) => i.kind === 'REVIEWERS_CHANGE');
    expect(change.reviewers).toEqual([{ id: member, name: null, urn: null, erased: true }]);
    expect(change.reviewerUserIds).toEqual([member]);
  });

  it('a reader who shares no organization with a reviewer gets the handle and the urn, not the name', async () => {
    await run(SET_REVIEWERS, { a: app.id, u: [rex] }, as(manager));
    await db.orgMember.deleteMany({ where: { userId: rex } }); // rex left the organization: no shared organization with the reader
    const change = (await log(manager)).find((i) => i.kind === 'REVIEWERS_CHANGE');
    expect(change.reviewers).toEqual([{ id: rex, name: 'rex', urn: 'hrn:user:rex', erased: false }]);
  });
});
