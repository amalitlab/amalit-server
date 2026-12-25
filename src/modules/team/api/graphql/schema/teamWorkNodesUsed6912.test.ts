/**
 * #6912: the worklog doors announce their use of nodes through `core`'s slot `nodesUsed` (cor:dmo:080:02: once per node):
 * `recordTeamWork` a write of the record it created, and each of the three `teamWorkItems` read paths (the default
 * query, the sorted raw SQL and the ownerless github ref) a read of exactly the records it returns. A refused record and
 * a count-only read announce nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { coreNeeds, type NodeUse } from '../../../../core/needs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'], clientId: 'pin-6912' });

let app: { id: string };
let member: string;
let outsider: string;
let session: { id: string };
let seen: Array<{ use: NodeUse; ids: string[]; client: string | undefined }>;
let putBack: () => void;

const record = (ref: string, userId = member) =>
  M.recordTeamWork({}, { appRef: app.id, sessionRef: session.id, tool: 'github', kind: 'pr', ref, action: 'opened' }, ctx(userId));
const items = (args: Record<string, unknown>) => Q.teamWorkItems({}, { appRef: app.id, limit: 50, ...args }, ctx(member));
const announced = () => seen.map((s) => ({ ...s, ids: [...s.ids].sort() }));

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'wu-org', urn: `wu-${suffix}.com` } });
  const admin = await db.user.create({ data: { handle: `wu-a-${suffix}`, roles: ['READER'] } });
  member = (await db.user.create({ data: { handle: `wu-m-${suffix}`, roles: ['READER'] } })).id;
  outsider = (await db.user.create({ data: { handle: `wu-o-${suffix}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'CONTRIBUTOR' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin.id));
  await db.node.create({ data: { id: generateId(), memoryId: agent.systemMemoryId, loc: 'roles:backend-engineer', name: 'backend-engineer', content: 'You are {{name}}.', data: { names: ['Iris'] } } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  session = await M.startSession({}, { input: { id: generateId(), appRef: app.id, tool: 'zcode' } }, ctx(member));
  putBack = coreNeeds.clearForTests();
  putBack();
  seen = [];
  coreNeeds.provide('nodesUsed', 'pin-6912', (_db, use, nodes, user) => {
    seen.push({ use, ids: nodes.map((n) => n.id), client: user.clientId ?? undefined });
  });
});

afterEach(() => putBack());

describe('#6912 the worklog doors announce through nodesUsed', () => {
  it('recordTeamWork: one write of the record; a refused record announces nothing', async () => {
    await expect(record('o/r#1', outsider)).rejects.toThrow();
    expect(seen).toEqual([]);
    const r = await record('o/r#1');
    expect(announced()).toEqual([{ use: 'write', ids: [r.nodeId], client: 'pin-6912' }]);
  });

  it.each([
    ['the default query', {}],
    ['the sorted query', { sort: [{ field: 'at' }] }],
    ['the ownerless github ref', { ref: 'r#1', tool: 'github' }],
    ['the sorted ownerless github ref', { ref: 'r#1', tool: 'github', sort: [{ field: 'at' }] }],
  ])('teamWorkItems, %s: one read of exactly the returned records', async (_name, args) => {
    await record('o/r#1');
    await record('p/r#1');
    seen = [];
    const page = await items(args);
    const returned = page.items.map((i: { nodeId: string }) => i.nodeId).sort();
    expect(returned).toHaveLength(2);
    expect(announced()).toEqual([{ use: 'read', ids: returned, client: 'pin-6912' }]);

    seen = [];
    expect((await items({ ...args, limit: 0 })).total).toBe(2);
    expect(seen).toEqual([]);
  });
});
