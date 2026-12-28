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
 * - existing callers get the same answers: a light read and a full read agree on every field they share.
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
    sessionKeyCache.set(generateId(), memoryId, parseDataKey(key.raw.toString('base64')));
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
