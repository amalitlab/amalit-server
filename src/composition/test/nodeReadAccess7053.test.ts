/**
 * #7053 — a node read that names one memory asks the gate about that memory alone instead of listing every readable one.
 * Pinned here: the answer is the list's for every caller shape and surface, a branch grant still decides by itself, access
 * is never carried to a next request or across a mutation, and a read over several memories costs no more than the list.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { getAccessibleMemoryIds, type Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { readsPublicKnowledgeWithoutUser } from '../../modules/core/lib/auth/publicKnowledgeRead.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { requestReadCachesPlugin } from '../api/graphql/requestReadCachesPlugin.js';
import { getWorkerMemoryAccess } from '../../modules/platform/lib/auth/workingMemoryReach.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { callers, gctx, ids, memories, seedWorld, users } from './accessGateWorld6153.js';

const SLOW_MS = 240_000;
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [requestReadCachesPlugin] });
/** One request: a fresh context, as the endpoint builds it. */
async function ask(auth: AuthContext, query: string, variables: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: gctx(auth) });
  if (res.body.kind !== 'single') throw new Error('incremental response');
  return { data: res.body.singleResult.data as Record<string, any> | null, errors: res.body.singleResult.errors };
}
const RESOLVE = 'query($urn: String!) { resolveUrn(urn: $urn) { id } }';
const NODE = 'query($ref: ID!) { node(ref: $ref) { id } }';
const BATCH = 'query($refs: [ID!]) { nodeBatch(refs: $refs) { unavailable nodes { id } } }';

/** In every memory: `b:in`, inside the branch of app1's branch grant, and `c:out`, outside it. */
const LOCS = ['b:in', 'c:out'] as const;
const nodes: Record<string, Record<(typeof LOCS)[number], string>> = {};
const IMPERSONATED = 'imp:padmin>o1-reader';

beforeAll(async () => {
  await seedWorld();
  // The impersonated person also manages the other organization, which the impersonation must not reach.
  await db.orgMember.create({ data: { organizationId: ids.o2!, userId: users['o1-reader']!, role: 'ADMIN' } });
  // Its App's team space and a Worker's working memory: what that role opens through the App rules.
  for (const name of ['app:team:app2', 'app:worker:app2']) {
    const urn = `gp-o2:${name.replaceAll(':', '-')}`;
    const row = await db.memory.create({ data: { id: generateId(), name, urn, class: 'app', appId: ids.app2!, organizationId: ids.o2! } });
    memories[name] = { id: row.id, urn, organizationId: row.organizationId, visibility: row.visibility };
  }
  const agent = await db.agent.findFirstOrThrow({ where: { urn: 'gp-o2:agent-x' } });
  await db.appAgent.create({ data: { appId: ids.app2!, agentId: agent.id } });
  await db.worker.create({ data: {
    ...WORKER_SIGNATURE_DEFAULTS, appId: ids.app2!, agentId: agent.id, name: 'w7053', slug: 'w7053', memoryId: memories['app:worker:app2']!.id,
  } });
  callers['padmin+app1'] = { ...callers.padmin!, appId: ids.app1 };
  callers[`${IMPERSONATED}+app1`] = { ...callers[IMPERSONATED]!, appId: ids.app1 };
  for (const [name, memory] of Object.entries(memories)) {
    const made = {} as Record<(typeof LOCS)[number], string>;
    for (const loc of LOCS) {
      made[loc] = generateId();
      await db.node.create({ data: { id: made[loc], memoryId: memory.id, loc, name: loc, content: loc } });
    }
    nodes[name] = made;
  }
}, SLOW_MS);
afterAll(() => server.stop());

describe('#7053 the answer about one memory is the list\'s answer', () => {
  it.each([
    'o1-owner', 'o1-contrib', 'o1-contrib+app1', 'padmin', 'padmin+app1', 'app-member', 'x-member', 'o1-reader',
    IMPERSONATED, `${IMPERSONATED}+app1`, 'run:app1:o1-contrib', 'run:app1:userless', 'key:app1', 'key:app1+session', 'nobody',
  ])('%s', async (name) => {
    const auth = callers[name]!;
    const list = new Set(await getAccessibleMemoryIds(gctx(auth)));
    if (auth.userId) {
      for (const [memory, { id }] of Object.entries(memories)) {
        expect([memory, (await getAccessibleMemoryIds(gctx(auth), id)).includes(id)]).toEqual([memory, list.has(id)]);
      }
    }
    // The surfaces: one permitted and one refused memory of every class the world holds for this caller.
    const classOf = new Map((await db.memory.findMany({ select: { id: true, class: true } })).map((m) => [m.id, m.class]));
    const picked = new Map<string, string>();
    for (const [memory, { id }] of Object.entries(memories)) {
      const key = `${classOf.get(id)}:${list.has(id)}`;
      if (!picked.has(key)) picked.set(key, memory);
    }
    if (name !== 'nobody') expect([...picked.keys()].some((k) => k.endsWith(':true'))).toBe(true);
    expect([...picked.keys()].some((k) => k.endsWith(':false'))).toBe(true);
    for (const memory of picked.values()) {
      const { id, urn, visibility } = memories[memory]!;
      const node = nodes[memory]!['c:out'];
      const publicByName = readsPublicKnowledgeWithoutUser(gctx(auth)) && visibility === 'PUBLIC';
      const listed = list.has(id);
      const [resolved, single, batch] = [
        await ask(auth, RESOLVE, { urn: `hrn:node:${urn}:c:out` }), await ask(auth, NODE, { ref: node }), await ask(auth, BATCH, { refs: [node] }),
      ];
      expect([memory, resolved.data?.resolveUrn?.id ?? null]).toEqual([memory, listed ? node : null]);
      expect([memory, single.data?.node?.id ?? null]).toEqual([memory, listed || publicByName ? node : null]);
      expect([memory, batch.data?.nodeBatch.nodes.map((n: { id: string }) => n.id)]).toEqual([memory, listed ? [node] : []]);
      expect([memory, batch.data?.nodeBatch.unavailable]).toEqual([memory, listed ? [] : [node]]);
    }
  }, SLOW_MS);

  it.each(['k:o2:org', 'sys:agentX', 'app:team:app2', 'app:worker:app2'])(
    'impersonation reads its one organization only, though the person manages another: %s', async (memory) => {
      const ref = nodes[memory]!['c:out'];
      expect((await ask(callers['o1-reader']!, NODE, { ref })).data!.node?.id).toBe(ref);
      expect((await ask(callers[IMPERSONATED]!, NODE, { ref })).data!.node).toBeNull();
      expect((await ask(callers[`${IMPERSONATED}+app1`]!, NODE, { ref })).data!.node).toBeNull();
    });

  it('an impersonation whose organization is empty manages no Worker memory, rather than every one the person manages', async () => {
    const worker = memories['app:worker:app2']!.id;
    const reach = (orgId: string) => getWorkerMemoryAccess(db, {
      userId: users['o1-reader']!, impersonation: { ...callers[IMPERSONATED]!.impersonation!, orgId },
    });
    expect(await reach(ids.o2!)).toContain(worker);
    expect(await reach('')).toEqual([]);
  });

  it.each([['sys:agentA', 'o1-owner'], ['sys:agentSolo', 'solo']])(
    '#6715: the platform role alone opens no Agent\'s instructions through a one-memory read, its manager does: %s', async (memory, manager) => {
      const ref = nodes[memory]!['c:out'];
      const urn = `hrn:node:${memories[memory]!.urn}:c:out`;
      const answers = async (caller: string) => {
        const auth = callers[caller]!;
        const [resolved, single, batch] = [await ask(auth, RESOLVE, { urn }), await ask(auth, NODE, { ref }), await ask(auth, BATCH, { refs: [ref] })];
        for (const { errors } of [resolved, single, batch]) expect(errors).toBeUndefined();
        return [resolved.data!.resolveUrn?.id, single.data!.node?.id, batch.data!.nodeBatch.nodes[0]?.id];
      };
      expect(await answers(manager)).toEqual([ref, ref, ref]);
      for (const admin of ['padmin', 'padmin+app1']) expect([admin, await answers(admin)]).toEqual([admin, [undefined, undefined, undefined]]);
    });

  it('a caller without a user reads a named PUBLIC memory through node(ref:) only, as before', async () => {
    const { id, urn } = memories['k:o2:public']!;
    const node = nodes['k:o2:public']!['c:out'];
    const auth = callers['key:app1']!;
    expect(await getAccessibleMemoryIds(gctx(auth))).not.toContain(id);
    expect((await ask(auth, NODE, { ref: node })).data!.node.id).toBe(node);
    expect((await ask(auth, RESOLVE, { urn: `hrn:node:${urn}:c:out` })).data!.resolveUrn).toBeNull();
    expect((await ask(auth, BATCH, { refs: [node] })).data!.nodeBatch).toEqual({ unavailable: [node], nodes: [] });
  });

  // #8435 (cor:api:040:01, cor:api:040:03, cor:urn:030:02): the batch's own gate decides whether a `#data` ref's literal is a
  // hit. Here the literal resolves (the key reads the named PUBLIC memory, as node(ref:) does) but the batch does not admit it,
  // so it is a miss and the parent decides: an old address ambiguous between two nodes the key reads refuses the whole batch.
  it('a #data literal the batch does not admit is a miss: an ambiguous parent the caller reads refuses the batch', async () => {
    const { id: memoryId, urn } = memories['k:o2:public']!;
    const tag = generateId();
    const literal = await db.node.create({ data: { id: generateId(), memoryId, loc: `amb${tag}#data`, name: 'lit', content: 'lit' } });
    for (const loc of [`one${tag}`, `two${tag}`]) {
      const claimant = await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: loc } });
      await db.urnAlias.create({ data: { urn: `${urn}:amb${tag}`, entityType: 'NODE', entityId: claimant.id, reason: 'RENAME' } });
    }
    const auth = callers['key:app1']!;
    const ref = `hrn:node:${urn}:amb${tag}#data`;
    expect((await ask(auth, NODE, { ref })).data!.node.id).toBe(literal.id); // the single read admits the literal
    const refused = await ask(auth, BATCH, { refs: [ref] });
    expect(refused.data).toBeNull();
    expect(refused.errors?.[0]?.message).toContain('AMBIGUOUS_LEGACY_URN');
    // Control: the parent address alone refuses the same way.
    expect((await ask(auth, BATCH, { refs: [`hrn:node:${urn}:amb${tag}`] })).errors?.[0]?.message).toBe(refused.errors?.[0]?.message);
  });

  it('a branch grant admits a node inside the branch and refuses one outside it', async () => {
    const run = callers['run:app1:userless']!;
    const { 'b:in': inside, 'c:out': outside } = nodes['k:o2:branch']!;
    expect((await ask(run, NODE, { ref: inside })).data!.node.id).toBe(inside);
    expect((await ask(run, NODE, { ref: outside })).data!.node).toBeNull();
  });

  it('an edge to a node the caller cannot read is left out', async () => {
    const from = nodes['k:o1:org']!['b:in'];
    for (const [loc, memory] of [['to-hidden', 'k:o2:org'], ['to-shown', 'k:o1:item-r']] as const) {
      await db.edge.create({ data: { memoryId: memories['k:o1:org']!.id, loc, sourceId: from, targetId: nodes[memory]!['c:out'] } });
    }
    const { data, errors } = await ask(callers['o1-contrib']!, 'query($ref: ID!) { node(ref: $ref) { outgoingEdges { loc target { id } } } }', { ref: from });
    expect(errors).toBeUndefined();
    const targets = Object.fromEntries(data!.node.outgoingEdges.map((e: { loc: string; target: { id: string } }) => [e.loc, e.target.id]));
    expect(targets).toEqual({ 'to-shown': nodes['k:o1:item-r']!['c:out'] });
  });
});

describe('#7053 several memories in one batch', () => {
  /** The model operations a read runs, inside transactions too. */
  async function cost(auth: AuthContext, run: (ctx: Context) => Promise<unknown>): Promise<number> {
    let reads = 0;
    const counted = db.$extends({ query: { $allModels: { $allOperations: ({ args, query }) => { reads++; return query(args); } } } });
    await run({ ...gctx(auth), db: counted } as unknown as Context);
    return reads;
  }
  const QUERY = resolvers.Query as Record<string, (p: unknown, a: unknown, c: Context) => Promise<unknown>>;

  it('asks the list once, and answers each ref as the list does', async () => {
    const auth = callers['o1-contrib']!;
    const list = new Set(await getAccessibleMemoryIds(gctx(auth)));
    const refs = Object.keys(memories).map((m) => nodes[m]!['c:out']);
    const { data } = await ask(auth, BATCH, { refs });
    const readable = Object.entries(memories).filter(([, m]) => list.has(m.id)).map(([name]) => nodes[name]!['c:out']);
    expect(data!.nodeBatch.nodes.map((n: { id: string }) => n.id).sort()).toEqual(readable.sort());
    // Memories the caller reads nothing of: no body is loaded, so what is left is the gate and the two identity reads.
    const refused = Object.entries(memories).filter(([, m]) => !list.has(m.id)).map(([name]) => nodes[name]!['c:out']);
    expect(refused.length).toBeGreaterThan(3);
    const whole = await cost(auth, (ctx) => getAccessibleMemoryIds(ctx));
    expect(await cost(auth, (ctx) => QUERY.nodeBatch!(null, { refs: refused }, ctx))).toBeLessThanOrEqual(whole + 2);
  });

  it('refs that name no node of their own memory ask the list once too, not once per memory', async () => {
    const auth = callers['o1-contrib']!;
    const refs = Object.values(memories).map(({ urn }) => `hrn:node:${urn}:no:such`);
    const batch = (count: number) => cost(auth, (ctx) => QUERY.nodeBatch!(null, { refs: refs.slice(0, count) }, ctx));
    const [three, six] = [await batch(3), await batch(6)];
    // Resolving one such ref runs 7 reads; asking the gate about each memory by itself would make it 16.
    expect((six - three) / 3).toBeLessThanOrEqual(10);
  });
});

describe('#7053 access ends when it ends', () => {
  const READ = 'query($ref: ID!, $refs: [ID!], $urn: String!) { resolveUrn(urn: $urn) { id } node(ref: $ref) { id } nodeBatch(refs: $refs) { nodes { id } } }';

  it('a membership revoked between two requests refuses on the second', async () => {
    const ref = nodes['k:o2:org']!['c:out'];
    const variables = { ref, refs: [ref], urn: `hrn:node:${memories['k:o2:org']!.urn}:c:out` };
    const auth = callers['o2-contrib']!;
    expect((await ask(auth, READ, variables)).data).toEqual({ resolveUrn: { id: ref }, node: { id: ref }, nodeBatch: { nodes: [{ id: ref }] } });
    const where = { organizationId_userId: { organizationId: ids.o2!, userId: users['o2-contrib']! } };
    await db.orgMember.update({ where, data: { deletedAt: new Date() } });
    try {
      expect((await ask(auth, READ, variables)).data).toEqual({ resolveUrn: null, node: null, nodeBatch: { nodes: [] } });
    } finally {
      await db.orgMember.update({ where, data: { deletedAt: null } });
    }
  });

  it('a mutation that ends the caller\'s own membership is seen by the next field of the same document', async () => {
    const auth = callers['o1-admin']!;
    const ref = nodes['k:o1:org']!['c:out'];
    const update = (alias: string, name: string) => `${alias}: updateNode(input: { ref: "${ref}", name: "${name}" }) { id name }`;
    const { data, errors } = await ask(auth, `mutation {
      ${update('before', 'first')}
      removeOrgMember(orgRef: "${ids.o1}", userRef: "${users['o1-admin']}")
      ${update('after', 'second')}
    }`, {});
    expect(errors?.map((e) => e.path)).toEqual([['after']]);
    expect(data).toBeNull(); // the refused field is non-null
    expect((await db.node.findUniqueOrThrow({ where: { id: ref } })).name).toBe('first');
    expect((await db.orgMember.findFirst({ where: { userId: users['o1-admin']!, deletedAt: null } }))).toBeNull();
  });
});
