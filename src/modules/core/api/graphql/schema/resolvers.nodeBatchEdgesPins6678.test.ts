/**
 * #6678 (cor:dmo:060:03, cor:acl:010:01, cor:dmo:050:09): three regression pins for the batch edge reader
 * (`resolvers.nodeBatchEdges.ts`) whose mutants survived the review of #6670. Test-only: no production line changes.
 *
 * 1. The request's readable set is computed once, whatever the number of parents; each parent's own and admitted
 *    memories stay its own (a shared set must never carry parent A's admitted memory into parent B).
 * 2. A pure App key reads an edge held in a PUBLIC knowledge memory when the far node is readable; the App-scoped and
 *    owned PUBLIC memories (`PUBLIC_KNOWLEDGE_WHERE` leaves them out) stay out.
 * 3. The public-knowledge arm applies to a principal with an App and no user only. For every user principal, an
 *    impersonation included, the batch list is the list the existing access gate gives (the unmarked read, which asks
 *    `isMemoryReadableCached` per memory), and the arm adds nothing. Dropping either `!auth.userId` or `!auth.impersonation` from
 *    the principal condition is an equivalent mutant: every impersonation context carries a `userId`, so either clause alone excludes it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { ImpersonationContext } from '../../../../auth/lib/auth/impersonation.js';
import { batchReadEdges, markAdmittedMemories, markBatchReadNodes } from './resolvers.nodeBatchEdges.js';

let orgId: string, foreignOrgId: string, member: string, outsider: string, alice: string, admin: string, appId: string, otherAppId: string;
let shared: string, near: string, sibling: string;

const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `p6678:${slug}`, vectorIndexEnabled: false, ...data } as never }).then((m) => m.id);
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `p6678-loc:${name}`, name, memoryId, sourceId, targetId, createdBy: alice } as never });
const publicKnowledge = (slug: string, extra: Record<string, unknown> = {}) =>
  memory(slug, { organizationId: foreignOrgId, class: 'knowledge', visibility: 'PUBLIC', ...extra });

const userCtx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] }) as Context;
const appKeyCtx = (): Context => ({ workerCredential: null, db, roles: [], appId }) as Context;
const names = (rows: unknown) => (rows as Array<{ name: string }>).map((e) => e.name).sort();

/** The batch path: the parent is marked, so its edges come from the one SQL read. */
async function marked(parent: { id: string; memoryId: string }, ctx: Context, admitted?: Set<string>) {
  markBatchReadNodes([parent]);
  if (admitted) markAdmittedMemories([parent], admitted);
  return names(await batchReadEdges(parent, ctx, 'out'));
}
/** The access gate's own answer: the parent is not marked, so every edge is judged by `isMemoryReadableCached`. */
async function gated(nodeId: string, ctx: Context, admitted?: Set<string>) {
  const raw = await db.node.findUniqueOrThrow({ where: { id: nodeId }, include: { outgoingEdges: { include: { target: true } } } });
  if (admitted) markAdmittedMemories([raw], admitted);
  return names(await batchReadEdges(raw as never, ctx, 'out'));
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'p6678', urn: 'p6678' } })).id;
  foreignOrgId = (await db.organization.create({ data: { id: generateId(), name: 'p6678-foreign', urn: 'p6678-foreign' } })).id;
  const user = async (handle: string, role?: 'READER', roles: string[] = []) => {
    const u = await db.user.create({ data: { id: generateId(), handle, email: `${handle}@example.test`, roles: roles as never } });
    if (role) await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: u.id, role } });
    return u.id;
  };
  member = await user('p6678-member', 'READER');
  alice = await user('p6678-alice', 'READER');
  admin = await user('p6678-admin', undefined, ['ADMIN']);
  outsider = await user('p6678-outsider');
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'p6678 app', urn: 'p6678:app' } })).id;
  otherAppId = (await db.app.create({ data: { id: generateId(), organizationId: foreignOrgId, name: 'p6678 other', urn: 'p6678:other' } })).id;
  shared = await memory('shared', { organizationId: orgId, class: 'knowledge', visibility: 'ORGANIZATION' });
  near = (await createDbNode(db, { loc: 'near', memoryId: shared })).id;
  sibling = (await createDbNode(db, { loc: 'sibling', memoryId: shared })).id;
  await edge('same-out', shared, near, sibling);
});

describe('#6678 pin 1: the request memoizes its readable set', () => {
  /** Calls the readable-set computation makes on the way (it reads memberships and memories; the edge read is not counted). */
  const spies = () => [vi.spyOn(db.memory, 'findMany'), vi.spyOn(db.orgMember, 'findMany')];
  const total = (s: ReturnType<typeof spies>) => s.reduce((n, x) => n + x.mock.calls.length, 0);

  it('two different parents in one request compute it once; a second request computes it again', async () => {
    /** Fresh marked parents each time: a parent's own load is cached too, so only the readable set is under test. */
    const parents = () => {
      const a = { id: near, memoryId: shared };
      const b = { id: sibling, memoryId: shared };
      markBatchReadNodes([a, b]);
      return [a, b] as const;
    };
    const s = spies();
    try {
      await batchReadEdges(parents()[0], userCtx(member), 'out');
      const one = total(s);
      expect(one).toBeGreaterThan(0);
      s.forEach((x) => x.mockClear());
      const [a, b] = parents();
      const ctx = userCtx(member);
      await batchReadEdges(a, ctx, 'out');
      await batchReadEdges(b, ctx, 'out');
      expect(total(s)).toBe(one);
      // Two batches of one request (two aliases of nodeBatch) resolve concurrently, each on its own allocation lane: a memo that
      // kept the resolved value instead of the promise would pay twice.
      s.forEach((x) => x.mockClear());
      const e = { id: near, memoryId: shared };
      const f = { id: sibling, memoryId: shared };
      markBatchReadNodes([e]);
      markBatchReadNodes([f]);
      const sameRequest = userCtx(member);
      await Promise.all([batchReadEdges(e, sameRequest, 'out'), batchReadEdges(f, sameRequest, 'out')]);
      expect(total(s)).toBe(one);
      // The control: the counter does measure the computation. A new request (a new context) pays it again.
      s.forEach((x) => x.mockClear());
      const [c, d] = parents();
      await batchReadEdges(c, userCtx(member), 'out');
      await batchReadEdges(d, userCtx(member), 'out');
      expect(total(s)).toBe(2 * one);
    } finally { s.forEach((x) => x.mockRestore()); }
  });

  it('each parent keeps its own and its admitted memories: nothing one parent was admitted leaks to the other', async () => {
    const admittedA = await memory('admitted-a', { class: 'private', userId: alice, ownerUserId: alice });
    const admittedB = await memory('admitted-b', { class: 'private', userId: alice, ownerUserId: alice });
    const ta = (await createDbNode(db, { loc: 'ta', memoryId: admittedA })).id;
    const tb = (await createDbNode(db, { loc: 'tb', memoryId: admittedB })).id;
    for (const parent of [near, sibling]) {
      await edge(`to-a-from-${parent === near ? 'near' : 'sibling'}`, shared, parent, ta);
      await edge(`to-b-from-${parent === near ? 'near' : 'sibling'}`, shared, parent, tb);
    }
    const a = { id: near, memoryId: shared };
    const b = { id: sibling, memoryId: shared };
    markBatchReadNodes([a, b]);
    markAdmittedMemories([a], new Set([admittedA]));
    markAdmittedMemories([b], new Set([admittedB]));
    const ctx = userCtx(member);
    expect(names(await batchReadEdges(a, ctx, 'out'))).toEqual(['same-out', 'to-a-from-near']);
    expect(names(await batchReadEdges(b, ctx, 'out'))).toEqual(['to-b-from-sibling']);
    // And the memoized set itself holds neither admitted memory: a parent admitted to nothing sees neither.
    const c = { id: (await createDbNode(db, { loc: 'c', memoryId: shared })).id, memoryId: shared };
    await edge('to-a-from-c', shared, c.id, ta);
    await edge('to-b-from-c', shared, c.id, tb);
    markBatchReadNodes([c]);
    expect(names(await batchReadEdges(c, ctx, 'out'))).toEqual([]);
  });
});

describe('#6678 pin 2: a pure App key and an edge held in PUBLIC knowledge', () => {
  it('lists an edge held in a PUBLIC knowledge memory when the far node is readable, and the batch answers as the gate', async () => {
    const held = await publicKnowledge('held-public');
    await edge('held-in-public', held, near, sibling);
    const parent = { id: near, memoryId: shared };
    const batchNames = await marked(parent, appKeyCtx());
    expect(batchNames).toEqual(['held-in-public', 'same-out']);
    expect(await gated(near, appKeyCtx())).toEqual(batchNames);
  });

  it('leaves out an edge held in an App-scoped PUBLIC memory, an owned one, and a private one', async () => {
    const appScoped = await publicKnowledge('held-app', { appId: otherAppId });
    const owned = await publicKnowledge('held-owned', { organizationId: null, ownerUserId: alice });
    const priv = await memory('held-private', { class: 'private', userId: alice, ownerUserId: alice });
    await edge('held-app', appScoped, near, sibling);
    await edge('held-owned', owned, near, sibling);
    await edge('held-private', priv, near, sibling);
    const parent = { id: near, memoryId: shared };
    expect(await marked(parent, appKeyCtx())).toEqual(['same-out']);
  });

  it('leaves out an edge whose far node sits in an App-scoped PUBLIC memory, held in a PUBLIC one', async () => {
    const held = await publicKnowledge('held-public');
    const appScoped = await publicKnowledge('far-app', { appId: otherAppId });
    const far = (await createDbNode(db, { loc: 'far-app-node', memoryId: appScoped })).id;
    await edge('held-in-public-far-app', held, near, far);
    expect(await marked({ id: near, memoryId: shared }, appKeyCtx())).toEqual(['same-out']);
  });
});

describe('#6678 pin 3: the arm is for a principal with an App and no user', () => {
  // The real shape: an impersonated session sees into the one org it names (ImpersonationContext).
  const impersonation = (): ImpersonationContext => ({ sessionId: generateId(), actorUserId: admin, orgId, expiresAt: new Date(Date.now() + 3_600_000) });
  const ALL = ['far-in-foreign-public', 'held-in-foreign-public', 'same-out'];
  const principals: Array<[string, () => Context, { plain: string[]; admitted: string[] }]> = [
    ['a user with no App', () => userCtx(member), { plain: ALL, admitted: ['held-in-foreign-public', 'same-out', 'to-admitted'] }],
    ['a user whose context carries an App', () => ({ workerCredential: null, db, userId: member, roles: [], appId }) as Context, { plain: ALL, admitted: ['held-in-foreign-public', 'same-out', 'to-admitted'] }],
    ['an outsider', () => userCtx(outsider), { plain: ALL, admitted: ['held-in-foreign-public', 'same-out', 'to-admitted'] }],
    // The one principal for whom the arm is observable: its own gate stops at its org, so a foreign-org PUBLIC memory is not its reach.
    ['an impersonated user', () => ({ workerCredential: null, db, userId: member, roles: [], appId, impersonation: impersonation() }) as Context, { plain: ['same-out'], admitted: ['same-out', 'to-admitted'] }],
    ['a platform admin', () => ({ db, userId: admin, roles: ['ADMIN'] }) as Context, { plain: ALL, admitted: ['held-in-foreign-public', 'same-out', 'to-admitted'] }],
  ];

  it.each(principals)('%s: an edge held in a foreign-org PUBLIC memory is listed exactly when the access gate lists it', async (_name, ctx, expected) => {
    const held = await publicKnowledge('held-foreign-public');
    const heldFar = await publicKnowledge('far-foreign-public');
    const far = (await createDbNode(db, { loc: 'far-foreign', memoryId: heldFar })).id;
    await edge('held-in-foreign-public', held, near, sibling);
    await edge('far-in-foreign-public', shared, near, far);
    const batchNames = await marked({ id: near, memoryId: shared }, ctx());
    expect(batchNames).toEqual(expected.plain);
    expect(batchNames).toEqual(await gated(near, ctx()));
  });

  it.each(principals)('%s: the same holds with an admitted memory marked', async (_name, ctx, expected) => {
    const admitted = await memory('admitted', { class: 'private', userId: alice, ownerUserId: alice });
    const a = (await createDbNode(db, { loc: 'admitted-node', memoryId: admitted })).id;
    const held = await publicKnowledge('held-foreign-public');
    await edge('to-admitted', shared, near, a);
    await edge('held-in-foreign-public', held, near, sibling);
    const batchNames = await marked({ id: near, memoryId: shared }, ctx(), new Set([admitted]));
    expect(batchNames).toEqual(expected.admitted);
    expect(batchNames).toEqual(await gated(near, ctx(), new Set([admitted])));
  });
});
