/**
 * hadron-server#603 (cor:api:120:02 Sorting), first slice: `teamWorkItems(sort:)`. Pins, for BOTH read paths (the ownerless
 * github ref reads raw SQL; every other filter reads the sorted raw SQL that replaces Prisma's findMany under a sort):
 *  1. one key; direction; two keys; the id breaks a tie; a missing value is last in BOTH directions;
 *  2. `sort` absent, null or [] keeps newest first;
 *  3. the whole list is sorted, then paged: page 2 continues page 1;
 *  4. the same field twice, and a field outside the set, are BAD_USER_INPUT before any read;
 *  5. the schema offers exactly the five fields, and refuses a free-text one.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { WORKLOG_OBJECT_TYPE } from './resolvers.teamWork.js';


const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId?: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

let app: { id: string };
let contrib: { id: string };
let session: { id: string };
let ids: Record<string, string>;

const record = (args: Record<string, unknown>) =>
  M.recordTeamWork({}, { appRef: app.id, sessionRef: session.id, tool: 'github', kind: 'pr', ref: 'o/r#1', action: 'opened', ...args }, ctx(contrib.id));
const items = async (args: Record<string, unknown> = {}) =>
  (await Q.teamWorkItems({}, { appRef: app.id, limit: 50, ...args }, ctx(contrib.id))) as { items: Array<{ nodeId: string; kind: string; action: string; model: string | null }>; total: number };
const names = (page: { items: Array<{ nodeId: string }> }) => page.items.map((i) => Object.keys(ids).find((k) => ids[k] === i.nodeId));

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'ws-org', urn: `ws-${suffix}.com` } });
  const admin = await db.user.create({ data: { id: generateId(), githubId: 96301, githubUsername: `ws-${suffix}`, roles: ['READER'] } });
  contrib = await db.user.create({ data: { id: generateId(), githubId: 96302, githubUsername: `ws-c-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: contrib.id, role: 'CONTRIBUTOR' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  await db.node.create({ data: { id: generateId(), memoryId: agent.systemMemoryId, loc: 'roles:backend-engineer', name: 'backend-engineer', content: 'You are {{name}}, a {{role}}.', data: { names: ['Iris'] } } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  session = await M.startSession({}, { input: { id: generateId(), appRef: app.id, tool: 'zcode' } }, ctx(contrib.id));

  // Five records, created in the order a..e, then stamped one minute apart so newest first is e,d,c,b,a.
  // kind:   a=pr b=issue c=pr    d=commit e=issue
  // action: a=opened b=closed c=merged d=pushed e=closed
  // model:  a=glm   b=none  c=glm d=opus   e=none
  const rows: Array<[string, string, string, string, string | undefined]> = [
    ['a', 'pr', 'o/r#1', 'opened', 'glm'],
    ['b', 'issue', 'o/r#2', 'closed', undefined],
    ['c', 'pr', 'o/r#3', 'merged', 'glm'],
    ['d', 'commit', 'o/r@abcdef1', 'pushed', 'opus'],
    ['e', 'issue', 'o/r#5', 'closed', undefined],
  ];
  ids = {};
  const base = Date.parse('2026-01-01T00:00:00Z');
  for (const [i, [name, kind, ref, action, model]] of rows.entries()) {
    const r = await record({ kind, ref, action, ...(model ? { model } : {}) });
    ids[name] = r.nodeId;
    await db.node.update({ where: { id: r.nodeId }, data: { createdAt: new Date(base + i * 60_000) } });
  }
  // b and e carry NO model at all (the session has none): the key is absent, which reads back null.
  for (const n of ['b', 'e']) {
    const row = await db.node.findUniqueOrThrow({ where: { id: ids[n] } });
    const p = { ...(row.properties as Record<string, unknown>) }; delete p.model;
    await db.node.update({ where: { id: ids[n] }, data: { properties: p as never } });
  }
});

describe('#603 teamWorkItems sort', () => {
  it('without sort, null and [] the order is newest first', async () => {
    for (const s of [undefined, null, []]) expect(names(await items({ sort: s }))).toEqual(['e', 'd', 'c', 'b', 'a']);
  });

  it('one key, both directions; ties by id', async () => {
    expect(names(await items({ sort: [{ field: 'kind' }] }))).toEqual(['d', ...[ids.b, ids.e].sort().map((x) => Object.keys(ids).find((k) => ids[k] === x)), ...[ids.a, ids.c].sort().map((x) => Object.keys(ids).find((k) => ids[k] === x))]);
    expect(names(await items({ sort: [{ field: 'at', direction: 'asc' }] }))).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(names(await items({ sort: [{ field: 'at', direction: 'desc' }] }))).toEqual(['e', 'd', 'c', 'b', 'a']);
  });

  it('two keys: the second orders what the first leaves equal', async () => {
    // kind asc (commit, issue, issue, pr, pr), then action desc: issue: closed,closed (tie -> id); pr: opened < merged? desc => opened, merged
    const r = names(await items({ sort: [{ field: 'kind', direction: 'asc' }, { field: 'action', direction: 'desc' }] }));
    expect(r[0]).toBe('d');
    expect(r.slice(3)).toEqual(['a', 'c']);
  });

  it('a missing model is last in BOTH directions', async () => {
    const asc = names(await items({ sort: [{ field: 'model', direction: 'asc' }] }));
    const desc = names(await items({ sort: [{ field: 'model', direction: 'desc' }] }));
    expect(asc.slice(0, 3)).toEqual(['a', 'c', 'd']);
    expect(desc.slice(0, 3)).toEqual(['d', 'a', 'c']);
    expect(new Set(asc.slice(3))).toEqual(new Set(['b', 'e']));
    expect(new Set(desc.slice(3))).toEqual(new Set(['b', 'e']));
  });

  it('the whole list is sorted, then paged: page 2 continues page 1', async () => {
    const whole = names(await items({ sort: [{ field: 'action' }] }));
    const p1 = names(await items({ sort: [{ field: 'action' }], limit: 2, offset: 0 }));
    const p2 = names(await items({ sort: [{ field: 'action' }], limit: 2, offset: 2 }));
    const p3 = names(await items({ sort: [{ field: 'action' }], limit: 2, offset: 4 }));
    expect([...p1, ...p2, ...p3]).toEqual(whole);
    expect((await items({ sort: [{ field: 'action' }], limit: 2 })).total).toBe(5);
  });

  it('the ownerless-ref path (raw SQL, #1554) sorts the same way: keys, direction, missing last, id last, paging', async () => {
    // Four owners share the repo name `r` and PR number 1: the ownerless spelling `r#1` matches all four, and no other row.
        for (const [name, owner, action, model] of [['f', 'p', 'zeta', 'glm'], ['g', 'q', 'alpha', undefined], ['h', 'r2', 'alpha', 'opus']] as const) {
      const r = await record({ ref: `${owner}/r#1`, action, ...(model ? { model } : {}) });
      ids[name] = r.nodeId;
    }
    const q = (sort: unknown, more: Record<string, unknown> = {}) => items({ ref: 'r#1', tool: 'github', sort, ...more });
    const base = await q(undefined);
    expect(base.total).toBe(4); // a (o/r#1), f (p/r#1), g (q/r#1), h (r2/r#1)
    const idsOf = (p: { items: Array<{ nodeId: string }> }) => p.items.map((i) => i.nodeId);
    const act = await q([{ field: 'action', direction: 'desc' }]);
    expect(act.items.map((i) => i.action)).toEqual([...act.items.map((i) => i.action)].sort().reverse());
    const mdl = await q([{ field: 'model', direction: 'desc' }]);
    expect(mdl.items.map((i) => i.model).slice(-1)[0]).toBeNull();
    const mdlAsc = await q([{ field: 'model', direction: 'asc' }]);
    expect(mdlAsc.items.map((i) => i.model).slice(-1)[0]).toBeNull();
    // id last: the two equal-action rows come in id order
    const tie = (await q([{ field: 'action' }])).items.filter((i) => i.action === 'alpha').map((i) => i.nodeId);
    expect(tie).toEqual([...tie].sort());
    const whole = idsOf(await q([{ field: 'action' }]));
    const pages = [...idsOf(await q([{ field: 'action' }], { limit: 2, offset: 0 })), ...idsOf(await q([{ field: 'action' }], { limit: 2, offset: 2 }))];
    expect(pages).toEqual(whole);
    expect(idsOf(await q([]))).toEqual(idsOf(base));
  });

  it('the same field twice, and a field outside the set, are BAD_USER_INPUT', async () => {
    await expect(items({ sort: [{ field: 'kind' }, { field: 'kind', direction: 'desc' }] })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(items({ sort: [{ field: 'workerName' }] })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });

  it('the schema offers exactly the five fields and refuses a free-text one', async () => {
    const api = new ApolloServer<Context>({ typeDefs, resolvers });
    await api.start();
    try {
      const q = (field: string) => api.executeOperation(
        { query: `query($a:ID!){teamWorkItems(appRef:$a,sort:[{field:${field}}]){total}}`, variables: { a: app.id } }, { contextValue: ctx(contrib.id) });
      for (const f of ['at', 'kind', 'action', 'tool', 'model']) {
        const r = await q(f); if (r.body.kind !== 'single') throw new Error('body');
        expect(r.body.singleResult.errors).toBeUndefined();
      }
      for (const f of ['workerName', 'sessionId', '"kind"']) {
        const r = await q(f); if (r.body.kind !== 'single') throw new Error('body');
        expect(r.body.singleResult.errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
      }
    } finally { await api.stop(); }
  });

  it('keeps worklog nodes only (guards the shared scope)', async () => {
    expect(WORKLOG_OBJECT_TYPE).toBe('worklog');
    expect((await items({ sort: [{ field: 'at' }] })).total).toBe(5);
  });
});

describe('#603 sorted read keeps every filter, and a non-string value is missing', () => {
  it('the sorted page is the unsorted page, for each filter, with another memory and a deleted record present', async () => {
    const src = await db.node.findUniqueOrThrow({ where: { id: ids.a } });
    const org = await db.app.findUniqueOrThrow({ where: { id: app.id } });
    // a worker of this App bound to record c, so workerRef has something to keep and something to drop
    const agentId = (await db.appAgent.findFirstOrThrow({ where: { appId: app.id } })).agentId;
    const worker = await db.worker.create({ data: { id: generateId(), appId: app.id, agentId, name: 'Sorter', slug: 'sorter', signature: 'sig', trailer: 'trl' } as never });
    const c = await db.node.findUniqueOrThrow({ where: { id: ids.c } });
    await db.node.update({ where: { id: ids.c }, data: { properties: { ...(c.properties as object), workerId: worker.id } as never } });
    // a copy in another memory (another App's worklog) and a deleted record
    const other = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'other', urn: `other-${generateId().toLowerCase()}:m`, organizationId: org.organizationId, visibility: 'ORGANIZATION' } });
    await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'foreign', name: 'foreign', content: 'x', objectType: WORKLOG_OBJECT_TYPE, properties: src.properties as never } });
    await db.node.create({ data: { id: generateId(), memoryId: src.memoryId, loc: 'gone', name: 'gone', content: 'x', objectType: WORKLOG_OBJECT_TYPE, properties: src.properties as never, deletedAt: new Date() } });
    for (const f of [{}, { ref: 'o/r#1' }, { sessionRef: session.id }, { sessionRef: 'nobody' }, { tool: 'github' }, { tool: 'jira' }, { kind: 'pr' }, { workerRef: worker.id }]) {
      const plain = await items(f);
      const sorted = await items({ ...f, sort: [{ field: 'at', direction: 'desc' }] });
      expect([sorted.total, sorted.items.map((i) => i.nodeId)], JSON.stringify(f)).toEqual([plain.total, plain.items.map((i) => i.nodeId)]);
    }
    expect((await items({ workerRef: worker.id })).total).toBe(1);
  });

  it('a record whose kind is not a string sorts last, as the projection shows it empty', async () => {
    const row = await db.node.findUniqueOrThrow({ where: { id: ids.d } });
    await db.node.update({ where: { id: ids.d }, data: { properties: { ...(row.properties as object), kind: 7 } as never } });
    for (const direction of ['asc', 'desc'] as const) {
      const r = names(await items({ sort: [{ field: 'kind', direction }] }));
      expect(r[r.length - 1], direction).toBe('d');
    }
  });
});
