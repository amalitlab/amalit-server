/**
 * memoryEdges lists an edge only when the caller may read BOTH of its ends, the rule Edge.source and Edge.target apply
 * (#781): the row carries the raw ids of its source and its target. It also holds that rule when the caller's reach
 * changes while the page is being read, and for every kind of caller. Driven through the schema, not the bare resolver.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const QUERY = `query($m: ID!, $limit: Int, $offset: Int) { memoryEdges(memoryRef: $m, limit: $limit, offset: $offset) { total nextCursor edges { id loc sourceId targetId } } }`;

let api: ApolloServer<Context>;
async function ask(c: Context, vars: { m: string; limit?: number; offset?: number }) {
  const r = await api.executeOperation({ query: QUERY, variables: vars }, { contextValue: c });
  if (r.body.kind !== 'single') throw new Error('unexpected incremental response');
  const { data, errors } = r.body.singleResult;
  return { page: (data as any)?.memoryEdges as { total: number; nextCursor: string | null; edges: Array<{ id: string; loc: string; sourceId: string; targetId: string }> } | null, errors };
}
const locs = (p: { edges: Array<{ loc: string }> } | null) => (p?.edges ?? []).map((e) => e.loc);
const as = (userId?: string, extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId, roles: ['READER'], ...extra }) as Context;

let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let reader: { id: string };   // member of org A only
let both: { id: string };     // member of org A and org B
let memA: { id: string };
let memB: { id: string };     // org B, ORGANIZATION visibility: `reader` cannot read it
let a1: { id: string };
let a2: { id: string };
let b1: { id: string };

async function edge(loc: string, sourceId: string, targetId: string, memoryId = memA.id) {
  return db.edge.create({ data: { id: generateId(), memoryId, loc, name: loc, sourceId, targetId } as any });
}

beforeEach(async () => {
  vi.stubEnv('GRAPH_VIEW_DISABLED', 'false');
  await cleanDb(db);
  api = new ApolloServer<Context>({ typeDefs, resolvers });
  await api.start();
  const t = Date.now();
  orgA = await db.organization.create({ data: { id: generateId(), name: 'meA', urn: `me204A-${t}` } });
  orgB = await db.organization.create({ data: { id: generateId(), name: 'meB', urn: `me204B-${t}` } });
  reader = await db.user.create({ data: { id: generateId(), githubId: 93201, githubUsername: 'me204-reader' } });
  both = await db.user.create({ data: { id: generateId(), githubId: 93202, githubUsername: 'me204-both' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgA.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgA.id, userId: both.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgB.id, userId: both.id, role: 'READER' } });
  memA = await db.memory.create({ data: { id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:a`, name: 'a', class: 'knowledge', visibility: 'ORGANIZATION' } });
  memB = await db.memory.create({ data: { id: generateId(), organizationId: orgB.id, urn: `${orgB.urn}:b`, name: 'b', class: 'knowledge', visibility: 'ORGANIZATION' } });
  a1 = await createDbNode(db, { loc: 'a1', memoryId: memA.id });
  a2 = await createDbNode(db, { loc: 'a2', memoryId: memA.id });
  b1 = await createDbNode(db, { loc: 'b1', memoryId: memB.id });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await api.stop(); });

describe('memoryEdges: the source of a row must be readable too', () => {
  it('leaves out a row whose source node now sits in a memory the caller cannot read; a caller who can read it keeps the row', async () => {
    const moved = await createDbNode(db, { loc: 'moved', memoryId: memA.id });
    await edge('e.keep', a1.id, a2.id);
    await edge('e.moved', moved.id, a2.id);
    await db.node.update({ where: { id: moved.id }, data: { memoryId: memB.id } }); // the source now sits in memB
    const mine = await ask(as(reader.id), { m: memA.id });
    expect(locs(mine.page)).toEqual(['e.keep']);
    expect(mine.page?.total).toBe(1);
    expect(mine.page?.edges.map((e) => e.sourceId)).not.toContain(moved.id);
    const wide = await ask(as(both.id), { m: memA.id }); // CONTROL: the same row is listed for a caller who reads both memories
    expect(locs(wide.page)).toEqual(['e.keep', 'e.moved']);
  });
});

describe('memoryEdges: the reach a page is cut from is the reach at the end of the read', () => {
  it('lists no row of a memory whose access was withdrawn while the page was being read', async () => {
    await edge('e.cross', a1.id, b1.id);
    await edge('e.same', a1.id, a2.id);
    const realCount = db.edge.count.bind(db.edge);
    let revoked = false;
    vi.spyOn(db.edge, 'count').mockImplementation(((args: unknown) => {
      return (async () => {
        if (!revoked) { revoked = true; await db.orgMember.deleteMany({ where: { organizationId: orgB.id, userId: both.id } }); }
        return realCount(args as never);
      })();
    }) as never);
    const r = await ask(as(both.id), { m: memA.id });
    expect(revoked).toBe(true); // CONTROL: the revocation happened between the first read of the reach and the page
    expect(locs(r.page)).toEqual(['e.same']);
    expect(r.page?.total).toBe(1);
  });

  it('answers the empty page, in the one response shape, when the reach keeps moving on every pass', async () => {
    await edge('e.cross', a1.id, b1.id);
    await edge('e.same', a1.id, a2.id);
    const realCount = db.edge.count.bind(db.edge);
    let calls = 0;
    vi.spyOn(db.edge, 'count').mockImplementation(((args: unknown) => (async () => {
      calls += 1;
      if (calls % 2 === 1) await db.orgMember.deleteMany({ where: { organizationId: orgB.id, userId: both.id } });
      else await db.orgMember.create({ data: { id: generateId(), organizationId: orgB.id, userId: both.id, role: 'READER' } });
      return realCount(args as never);
    })()) as never);
    const r = await ask(as(both.id), { m: memA.id });
    expect(calls).toBe(3); // CONTROL: three passes were cut, each from a reach that had just moved
    expect(r.page).toEqual({ total: 0, nextCursor: null, edges: [] });
  });

  it('asks the gate about every chunk of end memories, not only the first 500', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ id: generateId(), organizationId: orgA.id, urn: `${orgA.urn}:m${i}`, name: `m${i}`, class: 'knowledge' as const, visibility: 'ORGANIZATION' as const }));
    await db.memory.createMany({ data: many as never });
    const nodes = many.map((m, i) => ({ id: generateId(), memoryId: m.id, loc: `x${i}`, name: `x${i}`, content: '' }));
    await db.node.createMany({ data: nodes as never });
    await db.edge.createMany({ data: nodes.map((n, i) => ({ id: generateId(), memoryId: memA.id, loc: `m.${String(i).padStart(3, '0')}`, name: `m${i}`, sourceId: a1.id, targetId: n.id })) as never });
    const r = await ask(as(reader.id), { m: memA.id, limit: 1 });
    expect(r.page?.total).toBe(501); // every end memory is the caller's: one dropped chunk would show as a smaller total
  });
});

describe('memoryEdges: the far end through every kind of caller and every way a memory is reached', () => {
  beforeEach(async () => {
    await edge('e.cross', a1.id, b1.id);
    await edge('e.same', a1.id, a2.id);
  });

  it('no user gets the empty page', async () => {
    expect((await ask(as(undefined), { m: memA.id })).page).toEqual({ total: 0, nextCursor: null, edges: [] });
  });

  it('a worker session, a refused binding, an impersonation and an App key each get the page of the plain person for the same memories', async () => {
    const shapes: Array<Partial<Context>> = [{ sessionId: 's1' }, { sessionBindingRefused: true }, { impersonation: { orgId: orgA.id } as never }, { appKeyId: 'k1' }];
    for (const s of shapes) {
      const mine = await ask(as(reader.id, s), { m: memA.id });
      expect(locs(mine.page), JSON.stringify(Object.keys(s))).toEqual(['e.same']); // the cross edge's target memory is not theirs
      expect(mine.page?.total).toBe(1);
    }
  });

  it('a target memory reached through a share is readable, and no longer once the share is withdrawn', async () => {
    const owner = await db.user.create({ data: { id: generateId(), githubId: 93203, githubUsername: 'me204-owner' } });
    const mine = await db.memory.create({ data: { id: generateId(), userId: owner.id, ownerUserId: owner.id, urn: `me204-personal-${Date.now()}`, name: 'p', class: 'personal' } as any });
    const p1 = await createDbNode(db, { loc: 'p1', memoryId: mine.id });
    await edge('e.shared', a1.id, p1.id);
    expect(locs((await ask(as(reader.id), { m: memA.id })).page)).toEqual(['e.same']); // not shared yet
    await db.memoryShare.create({ data: { memoryId: mine.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
    expect(locs((await ask(as(reader.id), { m: memA.id })).page)).toEqual(['e.same', 'e.shared']);
    await db.memoryShare.deleteMany({ where: { memoryId: mine.id, granteeId: reader.id } });
    expect(locs((await ask(as(reader.id), { m: memA.id })).page)).toEqual(['e.same']);
  });

  it('a target memory reached through a subscription of the caller\'s organization is readable', async () => {
    expect(locs((await ask(as(reader.id), { m: memA.id })).page)).toEqual(['e.same']);
    await db.memorySubscription.create({ data: { id: generateId(), memoryId: memB.id, organizationId: orgA.id, role: 'READER', activated: true } as any });
    expect(locs((await ask(as(reader.id), { m: memA.id })).page)).toEqual(['e.cross', 'e.same']);
  });

  it('a target in a deleted memory is left out, for a caller who could read it before', async () => {
    expect(locs((await ask(as(both.id), { m: memA.id })).page)).toEqual(['e.cross', 'e.same']);
    await db.memory.update({ where: { id: memB.id }, data: { deletedAt: new Date() } });
    const r = await ask(as(both.id), { m: memA.id });
    expect(locs(r.page)).toEqual(['e.same']);
    expect(r.page?.total).toBe(1);
  });

  it('an unreadable row first in loc order does not take the place of a readable one: limit and total count readable rows', async () => {
    await edge('e.0first', a1.id, b1.id); // sorts before every other loc and is not theirs to list
    const first = await ask(as(reader.id), { m: memA.id, limit: 1 });
    expect(locs(first.page)).toEqual(['e.same']);
    expect(first.page?.total).toBe(1);
    expect(first.page?.nextCursor).toBeNull();
  });
});
