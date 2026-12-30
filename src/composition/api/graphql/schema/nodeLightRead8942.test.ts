/**
 * amalit-server#8942: `node(ref:)` loads only what the query selects, so the graph view's details-on-click read (`name`,
 * `abstract`, `nodeType`) reads no `content`, no `data` and no edge list. The gate's conditions, each pinned here:
 *
 * - the edge lists are read only for a selection that asks for one (as `selectsFieldBelow` does for a list, #7093);
 * - a selection of light fields only reads a narrow row: no `content` and no `data` column (pinned on the query events, as
 *   #8912 pins its route);
 * - a missing, an unreadable and a deleted node answer alike: `node(ref:)`'s not-found answer, `null`, through the same gate;
 * - a node with no abstract answers `null`, never its content;
 * - `nodeType` is the node's `node_type`;
 * - an encrypted memory read without its key answers as `node(ref:)` answers today (the gate's ruling (a));
 * - existing callers get the same answers: a light read and a full read agree on every field they share;
 * - the two paths that read THROUGH to a base (#9069, Lennon's LOCAL F1 on #9065) load the same narrow row: a node URN in an
 *   Agent's system memory whose loc the child does not hold (`inheritedUrnRead`), and the `memory:` + loc form (the
 *   `inheritedNodeAtLoc` branch of form 3a). Each is pinned on its own, so removing that path's `omit` fails its test.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey, parseDataKey } from '../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../modules/core/lib/sessionKeyCache.js';
import { encryptWithSecret } from '../../../../modules/platform/test/encryptMemoryWithSecret.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const logged = new PrismaClient({ log: [{ emit: 'event', level: 'query' }] });
const statements: string[] = [];
logged.$on('query', (event) => { statements.push(event.query); });
afterAll(async () => { await logged.$disconnect(); });

const LIGHT = 'id name nodeType abstract';
const FULL = 'id name nodeType abstract loc content data outgoingEdges { id } incomingEdges { id }';

let ownerId: string;
let otherId: string;
let memoryId: string;
let otherMemoryId: string;

const ctxOf = (userId: string, client: PrismaClient = db): Context =>
  ({ db: client, userId, roles: ['READER'], workerCredential: null }) as unknown as Context;

async function read(ref: string, fields: string, userId = ownerId, client: PrismaClient = db) {
  const res = await server.executeOperation({ query: `query($r: ID!) { node(ref: $r) { ${fields} } }`, variables: { r: ref } }, { contextValue: ctxOf(userId, client) });
  if (res.body.kind !== 'single') throw new Error('expected a single result');
  return res.body.singleResult as { data?: { node: Record<string, unknown> | null } | null; errors?: unknown[] };
}

/** The statements one read sends on the logged client. Prisma emits query events asynchronously: wait a turn for the last. */
async function statementsOf(run: () => Promise<unknown>): Promise<string[]> {
  statements.length = 0;
  await run();
  await new Promise((resolve) => setTimeout(resolve, 50));
  return [...statements];
}

const NODE_HEAVY = /"nodes"\."(content|data)"/;
const EDGES = /"public"\."edges"/;

async function makeNode(over: { memoryId?: string; loc?: string; abstract?: string | null; content?: string | null; deleted?: boolean } = {}) {
  return db.node.create({
    data: {
      memoryId: over.memoryId ?? memoryId,
      loc: over.loc ?? `n-${generateId().slice(-8)}`,
      name: 'Alpha',
      nodeType: 'insight',
      abstract: over.abstract === undefined ? 'the abstract' : over.abstract,
      content: over.content === undefined ? 'the content' : over.content,
      data: { secret: 'data-value' },
      ...(over.deleted ? { deletedAt: new Date() } : {}),
    },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'n8942', urn: 'n8942' } });
  ownerId = (await db.user.create({ data: { handle: 'n8942-owner', roles: ['READER'] } })).id;
  otherId = (await db.user.create({ data: { handle: 'n8942-other', roles: ['READER'] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: ownerId, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: otherId, role: 'CONTRIBUTOR' },
  ] });
  memoryId = (await db.memory.create({ data: { urn: 'n8942:mine', name: 'mine', class: 'private', organizationId: org.id, userId: ownerId } })).id;
  otherMemoryId = (await db.memory.create({ data: { urn: 'n8942:theirs', name: 'theirs', class: 'private', organizationId: org.id, userId: otherId } })).id;
});

describe('#8942: node(ref:) reads only what the query selects', () => {
  it('a light selection reads no content, no data and no edge list', async () => {
    const a = await makeNode();
    const b = await makeNode();
    await db.edge.create({ data: { memoryId, sourceId: a.id, targetId: b.id, type: 'relates-to', loc: `e-${generateId().slice(-8)}` } });
    let answer: Awaited<ReturnType<typeof read>> | undefined;
    const sent = await statementsOf(async () => { answer = await read(a.id, LIGHT, ownerId, logged); });
    expect(answer?.errors).toBeUndefined();
    expect(answer?.data?.node).toEqual({ id: a.id, name: 'Alpha', nodeType: 'insight', abstract: 'the abstract' });
    const nodeReads = sent.filter((sql) => sql.includes('"public"."nodes"'));
    expect(nodeReads.length).toBeGreaterThan(0);
    for (const sql of nodeReads) expect(sql).not.toMatch(NODE_HEAVY);
    expect(sent.filter((sql) => EDGES.test(sql))).toEqual([]);
  });

  it('every address form reads no content and no data for a light selection: URN, memory:loc, bare loc, unprefixed URN', async () => {
    const a = await makeNode({ loc: 'alpha' });
    const reads: [string, () => Promise<Awaited<ReturnType<typeof read>>>][] = [
      ['hrn:node URN', () => read('hrn:node:n8942:mine:alpha', LIGHT, ownerId, logged)],
      ['unprefixed URN', () => read('n8942:mine:alpha', LIGHT, ownerId, logged)],
      ['bare loc', () => read('alpha', LIGHT, ownerId, logged)],
      ['memory:loc', async () => {
        const res = await server.executeOperation({ query: `query($r: ID!, $m: ID) { node(ref: $r, memoryRef: $m) { ${LIGHT} } }`, variables: { r: 'alpha', m: memoryId } }, { contextValue: ctxOf(ownerId, logged) });
        if (res.body.kind !== 'single') throw new Error('expected a single result');
        return res.body.singleResult as Awaited<ReturnType<typeof read>>;
      }],
    ];
    for (const [form, run] of reads) {
      let answer: Awaited<ReturnType<typeof read>> | undefined;
      const sent = await statementsOf(async () => { answer = await run(); });
      expect(answer?.data?.node, form).toEqual({ id: a.id, name: 'Alpha', nodeType: 'insight', abstract: 'the abstract' });
      const nodeReads = sent.filter((sql) => sql.includes('"public"."nodes"'));
      expect(nodeReads.length, form).toBeGreaterThan(0);
      for (const sql of nodeReads) expect(sql, form).not.toMatch(NODE_HEAVY);
    }
  });

  it('content outside the light set: a selection of name and content answers the content', async () => {
    const a = await makeNode();
    expect((await read(a.id, 'name content')).data?.node).toEqual({ name: 'Alpha', content: 'the content' });
  });

  it('the pin can fail: a selection with content reads the content column', async () => {
    const a = await makeNode();
    const sent = await statementsOf(() => read(a.id, `${LIGHT} content`, ownerId, logged));
    expect(sent.some((sql) => NODE_HEAVY.test(sql))).toBe(true);
  });

  it('an edge list is read only when the selection asks for it', async () => {
    const a = await makeNode();
    const b = await makeNode();
    await db.edge.create({ data: { memoryId, sourceId: a.id, targetId: b.id, type: 'relates-to', loc: `e-${generateId().slice(-8)}` } });
    const without = await statementsOf(() => read(a.id, `${LIGHT} content`, ownerId, logged));
    expect(without.filter((sql) => EDGES.test(sql))).toEqual([]);
    let answer: Awaited<ReturnType<typeof read>> | undefined;
    const withEdges = await statementsOf(async () => { answer = await read(a.id, `${LIGHT} outgoingEdges { target { id } }`, ownerId, logged); });
    expect(withEdges.some((sql) => EDGES.test(sql))).toBe(true);
    expect(answer?.data?.node?.outgoingEdges).toEqual([{ target: { id: b.id } }]);
  });
});

describe('#8942: the answers', () => {
  it('a light read and a full read agree on every field they share, by id, by URN and by loc', async () => {
    const a = await makeNode({ loc: 'alpha' });
    const b = await makeNode();
    await db.edge.create({ data: { memoryId, sourceId: a.id, targetId: b.id, type: 'relates-to', loc: `e-${generateId().slice(-8)}` } });
    for (const ref of [a.id, 'n8942:mine:alpha', 'hrn:node:n8942:mine:alpha']) {
      const light = (await read(ref, LIGHT)).data?.node;
      const full = (await read(ref, FULL)).data?.node;
      expect(light).toEqual({ id: a.id, name: 'Alpha', nodeType: 'insight', abstract: 'the abstract' });
      expect(full).toMatchObject(light!);
      expect(full).toMatchObject({ content: 'the content', data: { secret: 'data-value' } });
    }
  });

  it('nodeType is the stored node_type', async () => {
    const a = await makeNode();
    const [row] = await db.$queryRaw<{ node_type: string }[]>`SELECT node_type FROM nodes WHERE id = ${a.id}`;
    expect((await read(a.id, LIGHT)).data?.node?.nodeType).toBe(row!.node_type);
  });

  it('a node with no abstract answers null, never its content', async () => {
    const a = await makeNode({ abstract: null, content: 'only the content' });
    expect((await read(a.id, LIGHT)).data?.node).toEqual({ id: a.id, name: 'Alpha', nodeType: 'insight', abstract: null });
  });

  it('a missing, an unreadable and a deleted node answer alike, light or full', async () => {
    const theirs = await makeNode({ memoryId: otherMemoryId });
    const gone = await makeNode({ deleted: true });
    for (const fields of [LIGHT, FULL]) {
      const answers = [
        await read(generateId(), fields),
        await read(theirs.id, fields),
        await read(gone.id, fields),
      ];
      for (const answer of answers) expect(answer).toEqual({ data: { node: null } });
    }
    // The control: the node that the other caller cannot read is there for its owner.
    expect((await read(theirs.id, LIGHT, otherId)).data?.node?.id).toBe(theirs.id);
  });

  it('an encrypted memory read with its key: a light read opens the abstract as the full read does', async () => {
    const a = await makeNode({ loc: 'sealed-open' });
    const key = generateDataKey();
    await encryptWithSecret(null, { memoryRef: memoryId, dataKey: key.raw.toString('base64') }, ctxOf(ownerId));
    // The key held, as an open session holds it.
    sessionKeyCache.set(generateId(), memoryId, parseDataKey(key.raw.toString('base64')), { memoryClass: 'private' });
    const [stored] = await db.$queryRaw<{ abstract: string }[]>`SELECT abstract FROM nodes WHERE id = ${a.id}`;
    expect(stored!.abstract).not.toBe('the abstract');
    const light = (await read(a.id, LIGHT)).data?.node;
    expect(light).toEqual({ id: a.id, name: 'Alpha', nodeType: 'insight', abstract: 'the abstract' });
    expect((await read(a.id, FULL)).data?.node).toMatchObject({ ...light, content: 'the content' });
  });

  it('an encrypted memory read without its key: an abstract-only read answers as the full read does today', async () => {
    // Ruling (a) on the gate (issue comment 8127846489): the answer without the key stays today's; what it should be is its own issue.
    const a = await makeNode({ loc: 'sealed' });
    await encryptWithSecret(null, { memoryRef: memoryId, dataKey: generateDataKey().raw.toString('base64') }, ctxOf(ownerId));
    sessionKeyCache.clear();
    const [stored] = await db.$queryRaw<{ abstract: string }[]>`SELECT abstract FROM nodes WHERE id = ${a.id}`;
    const abstractOnly = (await read(a.id, 'abstract')).data?.node;
    const light = (await read(a.id, LIGHT)).data?.node;
    const full = (await read(a.id, FULL)).data?.node;
    expect(abstractOnly).toEqual({ abstract: stored!.abstract });
    expect(light).toMatchObject(abstractOnly!);
    expect(full).toMatchObject(light!);
  });
});

/**
 * #9069: the inherited reads. An Agent's system memory reads through to the nearest base that passes a node down; the reader is a
 * participant of an App that installs only the child, so the base's node reaches them through the child alone (as the #1885 fixture).
 */
describe('#9069: node(ref:) on the inherited paths reads only what the query selects', () => {
  let reader: string;
  let base: { mem: string; memUrn: string };
  let child: { mem: string; memUrn: string };
  let inherited: { id: string };

  async function agentWithSystemMemory(orgId: string, slug: string, extendsAgentId?: string) {
    const memUrn = `n8942:${slug}-system`;
    const mem = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: `${slug} system`, urn: memUrn } });
    const agent = await db.agent.create({
      data: { organizationId: orgId, name: slug, urn: `n8942:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: extendsAgentId ?? null },
    });
    return { agentId: agent.id, mem: mem.id, memUrn };
  }

  beforeEach(async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'n8942' } });
    reader = (await db.user.create({ data: { handle: 'n8942-reader', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    const parent = await agentWithSystemMemory(org.id, 'engineer');
    const kid = await agentWithSystemMemory(org.id, 'backend-engineer', parent.agentId);
    base = parent;
    child = kid;
    const app = await db.app.create({ data: { name: 'App', urn: 'n8942:app', organizationId: org.id } });
    await db.appAgent.create({ data: { appId: app.id, agentId: kid.agentId } });
    await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
    // The base's node, which the child does not hold at that loc: it reaches the reader through the child only.
    inherited = await db.node.create({
      data: { memoryId: base.mem, loc: 'processes:release', name: 'Release', nodeType: 'insight', abstract: 'the release abstract', content: 'the release content', data: { secret: 'base-data' } },
    });
  });

  const viaMemory = async (loc: string, fields: string, client: PrismaClient) => {
    const res = await server.executeOperation(
      { query: `query($r: ID!, $m: ID) { node(ref: $r, memoryRef: $m) { ${fields} } }`, variables: { r: loc, m: child.mem } },
      { contextValue: ctxOf(reader, client) },
    );
    if (res.body.kind !== 'single') throw new Error('expected a single result');
    return res.body.singleResult as Awaited<ReturnType<typeof read>>;
  };
  const LIGHT_ANSWER = { id: expect.any(String), name: 'Release', nodeType: 'insight', abstract: 'the release abstract' };

  it('the hrn:node URN of a node the child inherits (inheritedUrnRead): a light read loads no content and no data', async () => {
    const urn = `hrn:node:${child.memUrn}:processes:release`;
    let answer: Awaited<ReturnType<typeof read>> | undefined;
    const sent = await statementsOf(async () => { answer = await read(urn, LIGHT, reader, logged); });
    expect(answer?.errors).toBeUndefined();
    // It is the base's node, reached through the child: the answer is the inherited node itself.
    expect(answer?.data?.node).toEqual({ ...LIGHT_ANSWER, id: inherited.id });
    const nodeReads = sent.filter((sql) => sql.includes('"public"."nodes"'));
    expect(nodeReads.length).toBeGreaterThan(0);
    for (const sql of nodeReads) expect(sql).not.toMatch(NODE_HEAVY);
  });

  it('memory: + loc of a node the child inherits (the inheritedNodeAtLoc branch of form 3a): a light read loads no content and no data', async () => {
    let answer: Awaited<ReturnType<typeof read>> | undefined;
    const sent = await statementsOf(async () => { answer = await viaMemory('processes:release', LIGHT, logged); });
    expect(answer?.errors).toBeUndefined();
    expect(answer?.data?.node).toEqual({ ...LIGHT_ANSWER, id: inherited.id });
    const nodeReads = sent.filter((sql) => sql.includes('"public"."nodes"'));
    expect(nodeReads.length).toBeGreaterThan(0);
    for (const sql of nodeReads) expect(sql).not.toMatch(NODE_HEAVY);
  });

  it('the pins can fail on both paths: a selection with content reads the content column and answers the base node\'s content', async () => {
    const urn = `hrn:node:${child.memUrn}:processes:release`;
    let byUrn: Awaited<ReturnType<typeof read>> | undefined;
    const sentUrn = await statementsOf(async () => { byUrn = await read(urn, `${LIGHT} content`, reader, logged); });
    expect(sentUrn.some((sql) => NODE_HEAVY.test(sql))).toBe(true);
    expect(byUrn?.data?.node).toEqual({ ...LIGHT_ANSWER, id: inherited.id, content: 'the release content' });
    let byLoc: Awaited<ReturnType<typeof read>> | undefined;
    const sentLoc = await statementsOf(async () => { byLoc = await viaMemory('processes:release', `${LIGHT} content`, logged); });
    expect(sentLoc.some((sql) => NODE_HEAVY.test(sql))).toBe(true);
    expect(byLoc?.data?.node).toEqual({ ...LIGHT_ANSWER, id: inherited.id, content: 'the release content' });
  });

  it('a light read and a full read of the inherited node agree on every field they share, on both paths', async () => {
    const urn = `hrn:node:${child.memUrn}:processes:release`;
    const lightUrn = (await read(urn, LIGHT, reader)).data?.node;
    const fullUrn = (await read(urn, FULL, reader)).data?.node;
    expect(fullUrn).toMatchObject(lightUrn!);
    expect(fullUrn).toMatchObject({ content: 'the release content', data: { secret: 'base-data' } });
    const lightLoc = (await viaMemory('processes:release', LIGHT, db)).data?.node;
    const fullLoc = (await viaMemory('processes:release', FULL, db)).data?.node;
    expect(lightLoc).toEqual(lightUrn);
    expect(fullLoc).toMatchObject(lightLoc!);
  });
});
