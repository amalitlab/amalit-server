/**
 * #7037 (cor:api:040:03: each batch entry is gated like the single read; cor:acl:140:02 Proposed for the branch): `nodeBatch` serves a node
 * a caller reaches ONLY through a `memory.read` grant carrying a `branch`, by `refs` (an id, a current address, an old address of a moved
 * node) and by `memory` + `locPrefix`, exactly as `node(ref:)` does (#5412 section 5).
 *
 *   1. a node inside the branch is served, both forms;
 *   2. a node served this way carries nothing from outside the branch (the Node field guard, which the batch shares);
 *   3. outside the branch, revoked or expired: the answer is the one for a missing node, byte for byte;
 *   4. the whole-memory reader is unchanged.
 *
 * Grants are rows written around the ceremony; the table is append-only, so a case that needs another grant state builds a memory of its own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { BATCH_READ_MAX_NODES } from '../../modules/core/lib/batchRead.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node, rig } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';
import { DB_NOW, dbNowPlus, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';
vi.setConfig({ testTimeout: 60_000 });

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const keyCtx = (): Context => ({ db, ...keyAuth() } as unknown as Context);
type Body = { data?: Record<string, any> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
async function gql(query: string, variables: Record<string, unknown> = {}): Promise<Body> {
  const res = await server.executeOperation({ query, variables }, { contextValue: keyCtx() });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as Body;
}

const REFS = `query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id loc content } unavailable truncated omitted } }`;
const PREFIX = `query($m: ID, $p: String) { nodeBatch(memory: $m, locPrefix: $p) { nodes { id loc content } unavailable truncated omitted } }`;
const FIELDS = `query($refs: [ID!]) { nodeBatch(refs: $refs) { nodes { id loc outgoingEdges { id } incomingEdges { id } memory { id } inheritedFrom { agentId } commentSummary { comments } } } }`;
const refs = (r: string[]) => gql(REFS, { refs: r });
const prefix = (m: string, p: string) => gql(PREFIX, { m, p });
const locsOf = (b: Body) => (b.data?.nodeBatch?.nodes ?? []).map((n: { loc: string }) => n.loc).sort();

/** A memory with nodes inside `docs` (the branch), beside it (`docsx`, the boundary), and elsewhere; edges across the boundary. */
async function branchWorld() {
  const m = await alicesMemory();
  const inside = { docs: await node(m.id, 'docs'), api: await node(m.id, 'docs:api'), v1: await node(m.id, 'docs:api:v1') };
  const outside = { docsx: await node(m.id, 'docsx'), other: await node(m.id, 'other'), secret: await node(m.id, 'other:secret', 'zebrafish SECRET') };
  const e1 = await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: inside.api.id, targetId: outside.secret.id, name: 'relates_to', loc: 'e1' } as never });
  const e2 = await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: outside.other.id, targetId: inside.api.id, name: 'relates_to', loc: 'e2' } as never });
  await activeGrant({ memory: m.id, branch: 'docs' });
  return { m, inside, outside, edges: [e1.id, e2.id] };
}

beforeEach(() => seedBranchRig('nb7037'));

describe('#7037 acceptance 1: a node inside the branch is served by nodeBatch', () => {
  it('refs: an id, a current address, in one batch; the node outside the branch is unavailable', async () => {
    const { m, inside, outside } = await branchWorld();
    const urn = (loc: string) => emitNodeUrnV2(m.urn, loc);
    const b = await refs([inside.docs.id, urn('docs:api'), inside.v1.id, outside.other.id, urn('docsx')]);
    expect(b.errors).toBeUndefined();
    expect(locsOf(b)).toEqual(['docs', 'docs:api', 'docs:api:v1']);
    expect(b.data!.nodeBatch.nodes.map((n: { id: string }) => n.id)).toEqual([inside.docs.id, inside.api.id, inside.v1.id]);
    expect(b.data!.nodeBatch.unavailable).toEqual([outside.other.id, urn('docsx')]);
  });

  it('refs: the old address of a moved node inside the branch is served (cor:urn:030:02)', async () => {
    const { inside } = await branchWorld();
    await db.urnAlias.create({ data: { id: generateId(), urn: 'moved7037:old:docs:api', entityType: 'NODE', entityId: inside.api.id, reason: 'RENAME' } as never });
    const b = await refs(['hrn:node:moved7037:old:docs:api']);
    expect(b.errors).toBeUndefined();
    expect(b.data!.nodeBatch.nodes.map((n: { id: string }) => n.id)).toEqual([inside.api.id]);
    expect(b.data!.nodeBatch.unavailable).toEqual([]);
  });

  it('refs: the old address of a moved node that now lies outside the branch is unavailable', async () => {
    const { outside } = await branchWorld();
    await db.urnAlias.create({ data: { id: generateId(), urn: 'moved7037:old:docs:gone', entityType: 'NODE', entityId: outside.other.id, reason: 'RENAME' } as never });
    const b = await refs(['hrn:node:moved7037:old:docs:gone']);
    expect(b.data!.nodeBatch.nodes).toEqual([]);
    expect(b.data!.nodeBatch.unavailable).toEqual(['hrn:node:moved7037:old:docs:gone']);
  });

  it('memory + locPrefix: the branch alone, on a `:` boundary, whatever the prefix', async () => {
    const { m } = await branchWorld();
    for (const memory of [m.id, `hrn:mem:${m.urn}`]) {
      expect(locsOf(await prefix(memory, 'docs')), memory).toEqual(['docs', 'docs:api', 'docs:api:v1']);
      expect(locsOf(await prefix(memory, 'docs:api')), memory).toEqual(['docs:api', 'docs:api:v1']);
      expect(locsOf(await prefix(memory, '')), 'the empty prefix lists the branch, not the memory').toEqual(['docs', 'docs:api', 'docs:api:v1']);
    }
    const none = await prefix(m.id, 'other');
    expect(none.errors).toBeUndefined();
    expect(none.data!.nodeBatch.nodes).toEqual([]);
  });
});

describe('#7037 acceptance 2: a node served by the batch shows nothing from outside the branch', () => {
  it('refs: edges, backlinks, memory and inheritance answer their empty value, as on the single read', async () => {
    const { inside } = await branchWorld();
    const b = await gql(FIELDS, { refs: [inside.api.id] });
    expect(b.errors).toBeUndefined();
    const [n] = b.data!.nodeBatch.nodes;
    expect(n).toMatchObject({ loc: 'docs:api', outgoingEdges: [], incomingEdges: [], memory: null, inheritedFrom: null });
    expect(n.commentSummary.comments).toBe(0);
  });

  it('both forms: no id, address, edge or content of anything outside the branch appears in the answer', async () => {
    const { m, inside, outside, edges } = await branchWorld();
    // An unavailable entry repeats the ref the caller asked for, so that one id is masked in the answer to it.
    const texts = [
      JSON.stringify(await gql(FIELDS, { refs: [inside.api.id, inside.docs.id] })),
      JSON.stringify(await prefix(m.id, 'docs')),
      JSON.stringify(await refs([inside.api.id, outside.secret.id])).replaceAll(`"${outside.secret.id}"`, '"ASKED"'),
    ];
    for (const t of texts) {
      for (const leak of [outside.other.id, outside.secret.id, outside.docsx.id, ...edges, 'SECRET', 'other:secret', 'docsx']) expect(t).not.toContain(leak);
    }
  });
});

describe('#7037 acceptance 3: outside the branch, revoked or expired answers as a missing node', () => {
  const missingId = () => generateId();
  const same = (a: unknown, ida: string, b: unknown, idb: string) => expect(JSON.stringify(a).replaceAll(ida, 'ID')).toBe(JSON.stringify(b).replaceAll(idb, 'ID'));

  it('refs: a node outside the branch is byte-identical to a never-existing id, for an id and for an address', async () => {
    const { m, outside } = await branchWorld();
    const gone = missingId();
    same(await refs([outside.other.id]), outside.other.id, await refs([gone]), gone);
    const goneUrn = emitNodeUrnV2(m.urn, 'nothing7037');
    same(await refs([emitNodeUrnV2(m.urn, 'other')]), emitNodeUrnV2(m.urn, 'other'), await refs([goneUrn]), goneUrn);
  });

  it('refs and prefix: a grant that was revoked, or has expired, serves nothing', async () => {
    for (const state of ['revoked', 'expired'] as const) {
      await seedBranchRig(`nb7037${state}`);
      const m = await alicesMemory();
      const n = await node(m.id, 'docs:api');
      await insertGrantUnguarded({ appId: rig.app.id, userId: rig.alice } as World, {
        user_id: null, grantee_app_id: rig.app.id, issuer_user_id: rig.alice, action: 'memory.read', action_values: { memory: m.id, branch: 'docs' },
        activated_at: dbNowPlus('-2 hours'), verification_kind: 'PASSKEY', verified_by: rig.alice,
        ...(state === 'revoked' ? { revoked_at: raw(DB_NOW), revoked_by: rig.alice } : { starts_at: dbNowPlus('-2 hours'), expires_at: dbNowPlus('-1 hour') }),
      } as never);
      const b = await refs([n.id]);
      expect(b.data!.nodeBatch.nodes, state).toEqual([]);
      expect(b.data!.nodeBatch.unavailable, state).toEqual([n.id]);
      const p = await prefix(m.id, 'docs');
      const missing = await prefix(generateId(), 'docs');
      expect(p.data, state).toEqual(missing.data);
      expect(p.errors?.[0]?.extensions?.code, state).toBe(missing.errors?.[0]?.extensions?.code);
      expect(JSON.stringify(p.errors ?? null), state).not.toContain(m.urn);
    }
  });

  it('prefix: a memory the caller holds no grant on answers as a missing memory', async () => {
    const stranger = await alicesMemory();
    await node(stranger.id, 'docs', 'zebrafish stranger');
    const p = await prefix(stranger.id, 'docs');
    const missing = await prefix(generateId(), 'docs');
    expect(p.data).toEqual(missing.data);
    expect(p.errors?.[0]?.extensions?.code).toBe(missing.errors?.[0]?.extensions?.code);
    expect(JSON.stringify(p)).not.toContain('stranger');
  });

  it('prefix: an address held by a memory the caller reads only through a branch and by one it cannot read is refused as ambiguous, not concealed (#6509 predicate)', async () => {
    const foreign = await alicesMemory();
    const x = await alicesMemory();
    for (const m of [foreign, x]) await db.memory.update({ where: { id: m.id }, data: { legacyUrn: 'legacy7037:kb' } });
    await node(foreign.id, 'docs');
    await node(x.id, 'docs');
    await activeGrant({ memory: x.id, branch: 'docs' });
    const p = await prefix('legacy7037:kb', 'docs');
    expect(p.errors).toHaveLength(1);
    expect(p.errors![0]!.message).toMatch(/^AMBIGUOUS_LEGACY_URN:/);
    expect(JSON.stringify(p)).not.toContain(foreign.id);
  });

  it('a branch on another prefix of the same memory does not admit this node', async () => {
    const m = await alicesMemory();
    const docs = await node(m.id, 'docs:api');
    await activeGrant({ memory: m.id, branch: 'guides' });
    const b = await refs([docs.id]);
    expect(b.data!.nodeBatch.nodes).toEqual([]);
    expect(b.data!.nodeBatch.unavailable).toEqual([docs.id]);
    expect(locsOf(await prefix(m.id, 'docs'))).toEqual([]);
  });
});

describe('#7037: a caller who reads the memory whole is unchanged', () => {
  it('serves every node, the edges included, in both forms; a whole grant wins over a branch grant', async () => {
    const m = await alicesMemory();
    const a = await node(m.id, 'docs:api');
    const o = await node(m.id, 'other', 'zebrafish other');
    await db.edge.create({ data: { id: generateId(), memoryId: m.id, sourceId: a.id, targetId: o.id, name: 'relates_to', loc: 'e1' } as never });
    await activeGrant({ memory: m.id });
    const b = await gql(FIELDS, { refs: [a.id, o.id] });
    expect(b.errors).toBeUndefined();
    expect(b.data!.nodeBatch.nodes.map((n: { loc: string }) => n.loc)).toEqual(['docs:api', 'other']);
    expect(b.data!.nodeBatch.nodes[0].outgoingEdges).toHaveLength(1);
    expect(locsOf(await prefix(m.id, 'other'))).toEqual(['other']);
  });
});

/**
 * The request races a writer: a node is moved out of the branch, or the grant is revoked, AFTER the batch selected it. A `$transaction`-free
 * hook on the db the request runs against fires once, immediately before the Nth `node.findMany` (1 = the id lookup, 2 = the branch arm of it,
 * 3 = the re-validation, 4 = the branch arm of that) or before the first `$transaction` (the locked hydration of the first row).
 */
type Hook = { beforeFindMany?: number; beforeTransaction?: boolean; act: () => Promise<void> };
async function gqlRacing(hook: Hook, query: string, variables: Record<string, unknown>): Promise<Body> {
  let findManyCalls = 0;
  let fired = false;
  const fire = async () => { if (!fired) { fired = true; await hook.act(); } };
  const racing = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === 'node') {
        return new Proxy(value as object, {
          get(t, op) {
            const fn = (t as Record<string | symbol, unknown>)[op];
            if (op !== 'findMany' || typeof fn !== 'function') return fn;
            return async (...args: unknown[]) => {
              findManyCalls += 1;
              if (findManyCalls === hook.beforeFindMany) await fire();
              return (fn as (...a: unknown[]) => unknown).apply(t, args);
            };
          },
        });
      }
      if (prop === '$transaction' && hook.beforeTransaction) {
        return async (...args: unknown[]) => { await fire(); return (value as (...a: unknown[]) => unknown).apply(target, args); };
      }
      return value;
    },
  });
  const res = await server.executeOperation({ query, variables }, { contextValue: { db: racing, ...keyAuth() } as unknown as Context });
  if (res.body.kind !== 'single') throw new Error('incremental');
  expect(fired, 'the hook fired inside the request').toBe(true);
  return res.body.singleResult as Body;
}
const revokeGrantsOn = (memoryId: string) => async () => {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(`UPDATE grants SET revoked_at = ${DB_NOW}, revoked_by = $1 WHERE action = 'memory.read' AND action_values->>'memory' = $2`, rig.alice, memoryId);
    await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
};

describe('#7037: a change that lands after the batch selected a node (the re-validation and the locked re-check)', () => {
  it('a grant revoked before the locked read: the node is unavailable, not served from the earlier selection', async () => {
    const m = await alicesMemory();
    const n = await node(m.id, 'docs:api');
    await activeGrant({ memory: m.id, branch: 'docs' });
    const b = await gqlRacing({ beforeTransaction: true, act: revokeGrantsOn(m.id) }, REFS, { refs: [n.id] });
    expect(b.data!.nodeBatch.nodes).toEqual([]);
    expect(b.data!.nodeBatch.unavailable).toEqual([n.id]);
  });

  it('a node moved out of the branch before the locked read: unavailable, by id and by prefix', async () => {
    for (const form of ['refs', 'prefix'] as const) {
      await seedBranchRig(`nb7037move${form}`);
      const m = await alicesMemory();
      const n = await node(m.id, 'docs:api');
      await activeGrant({ memory: m.id, branch: 'docs' });
      const act = async () => { await db.node.update({ where: { id: n.id }, data: { loc: 'other:api' } }); };
      const b = form === 'refs'
        ? await gqlRacing({ beforeTransaction: true, act }, REFS, { refs: [n.id] })
        : await gqlRacing({ beforeTransaction: true, act }, PREFIX, { m: m.id, p: 'docs' });
      expect(b.data!.nodeBatch.nodes, form).toEqual([]);
      expect(JSON.stringify(b), form).not.toContain('other:api');
    }
  });

  it('a node moved out of the branch before the re-validation: it is not returned again by the branch arm, so it is unavailable', async () => {
    const m = await alicesMemory();
    const n = await node(m.id, 'docs:api');
    await activeGrant({ memory: m.id, branch: 'docs' });
    const act = async () => { await db.node.update({ where: { id: n.id }, data: { loc: 'other:api' } }); };
    const b = await gqlRacing({ beforeFindMany: 3, act }, REFS, { refs: [n.id] });
    expect(b.data!.nodeBatch.nodes).toEqual([]);
    expect(b.data!.nodeBatch.unavailable).toEqual([n.id]);
  });
});

describe('#7037: the batch cap counts only what the branch admits (cor:api:040:02)', () => {
  it('prefix: rows outside the branch neither appear in nor count toward the cap; the cap still holds inside it', async () => {
    const m = await alicesMemory();
    const inside = BATCH_READ_MAX_NODES;
    for (let i = 0; i < inside; i += 50) await Promise.all(Array.from({ length: Math.min(50, inside - i) }, (_, k) => node(m.id, `docs:n${String(i + k).padStart(4, '0')}`)));
    for (let i = 0; i < 20; i += 1) await node(m.id, `other:n${i}`);
    await activeGrant({ memory: m.id, branch: 'docs' });
    const full = await gql(`query($m: ID, $p: String) { nodeBatch(memory: $m, locPrefix: $p) { nodes { loc } unavailable truncated omitted } }`, { m: m.id, p: '' });
    expect(full.errors).toBeUndefined();
    expect(full.data!.nodeBatch.nodes).toHaveLength(inside);
    expect(full.data!.nodeBatch.truncated).toBe(false);
    expect(full.data!.nodeBatch.omitted).toEqual([]);
    expect(full.data!.nodeBatch.nodes.every((n: { loc: string }) => n.loc.startsWith('docs:'))).toBe(true);
    await node(m.id, 'docs:zzz-one-more');
    const over = await gql(`query($m: ID, $p: String) { nodeBatch(memory: $m, locPrefix: $p) { nodes { loc } } }`, { m: m.id, p: 'docs' });
    expect(over.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
  });
});
