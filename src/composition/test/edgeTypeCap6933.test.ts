/**
 * hadron-server#6933 (cor:dmo:060:03, QOZ A): an edge's `type` has at most 64 characters. A longer one is refused
 * `BAD_USER_INPUT` at every door that takes one, and nothing is written or cut short. Every door is driven at 64
 * (accepted) and 65 (refused); the Git sync door is pinned in `syncGraphFromGithub.edgeTypeCap6933.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const M = resolvers.Mutation as any;
const AT_CAP = 't'.repeat(64);
const OVER_CAP = 't'.repeat(65);
const REFUSAL = 'Edge type must be at most 64 characters (got 65).';
const REFUSED = { message: REFUSAL, extensions: { code: 'BAD_USER_INPUT', field: 'type' } };

let userId: string, memoryId: string, a: any, b: any, c: any;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['ADMIN'] });
const mcp = () => createTestableMcpServer({ workerCredential: null, userId, roles: ['ADMIN'], clientId: `user:${userId}` });
const urn = (loc: string) => `hrn:node:edgecap6933.example:cap:${loc}`;
const edgesOf = async (sourceId: string) =>
  (await db.edge.findMany({ where: { sourceId }, orderBy: { loc: 'asc' } })).map((e) => [e.targetId, e.name, e.type]);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Edge cap', urn: 'edgecap6933.example' } });
  userId = (await db.user.create({ data: { handle: 'edgecap6933-admin', roles: ['ADMIN'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({ data: { name: 'Cap', urn: 'edgecap6933.example:cap', class: 'knowledge', organizationId: org.id } })).id;
  [a, b, c] = await Promise.all(['a', 'b', 'c'].map((loc) => M.createNode(null, { input: { memoryRef: memoryId, loc, name: loc } }, ctx())));
});

describe('#6933 GraphQL doors', () => {
  it('createEdge stores 64 characters whole and refuses 65, writing nothing', async () => {
    await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, type: AT_CAP }, ctx());
    await expect(M.createEdge(null, { sourceRef: a.id, targetRef: c.id, type: OVER_CAP }, ctx())).rejects.toMatchObject(REFUSED);
    expect(await edgesOf(a.id)).toEqual([[b.id, null, AT_CAP]]);
  });

  it('updateEdge stores 64 characters whole and refuses 65, changing no other field', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    await M.updateEdge(null, { edgeRef: e.id, type: AT_CAP }, ctx());
    await expect(M.updateEdge(null, { edgeRef: e.id, name: 'renamed', type: OVER_CAP }, ctx())).rejects.toMatchObject(REFUSED);
    expect(await edgesOf(a.id)).toEqual([[b.id, 'uses', AT_CAP]]);
  });

  it('an inline edge block on createNode takes 64 and refuses 65 with the whole node', async () => {
    const ok = await M.createNode(null, { input: { memoryRef: memoryId, loc: 'ok', name: 'ok', edges: [{ targetRef: b.id, type: AT_CAP }] } }, ctx());
    expect(await edgesOf(ok.id)).toEqual([[b.id, null, AT_CAP]]);
    await expect(M.createNode(null, { input: { memoryRef: memoryId, loc: 'long', name: 'long', edges: [{ targetRef: b.id, type: OVER_CAP }] } }, ctx()))
      .rejects.toMatchObject(REFUSED);
    expect(await db.node.count({ where: { memoryId, loc: 'long' } })).toBe(0);
  });

  it('an inline edge block on updateNode takes 64 and refuses 65, keeping the node and its edges', async () => {
    await M.updateNode(null, { input: { ref: a.id, edges: [{ targetRef: b.id, type: AT_CAP }] } }, ctx());
    await expect(M.updateNode(null, { input: { ref: a.id, name: 'renamed', edges: [{ targetRef: c.id }, { targetRef: b.id, type: OVER_CAP }] } }, ctx()))
      .rejects.toMatchObject(REFUSED);
    expect(await edgesOf(a.id)).toEqual([[b.id, null, AT_CAP]]);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).name).toBe('a');
  });
});

describe('#6933 MCP doors', () => {
  it('amalit_create_edge takes 64 and refuses 65, writing nothing', async () => {
    const client = mcp();
    expect(await client.callToolText('amalit_create_edge', { sourceUrn: a.id, targetUrn: b.id, type: AT_CAP })).toMatch(/^Edge /);
    expect(await client.callToolText('amalit_create_edge', { sourceUrn: a.id, targetUrn: c.id, type: OVER_CAP })).toContain(`[bad_user_input] ${REFUSAL}`);
    expect(await edgesOf(a.id)).toEqual([[b.id, null, AT_CAP]]);
  });

  it('amalit_update_edge takes 64 and refuses 65, changing nothing', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    const client = mcp();
    expect(await client.callToolText('amalit_update_edge', { edgeRef: e.id, type: AT_CAP })).toMatch(/^Edge updated: /);
    expect(await client.callToolText('amalit_update_edge', { edgeRef: e.id, name: 'renamed', type: OVER_CAP })).toContain(REFUSAL);
    expect(await edgesOf(a.id)).toEqual([[b.id, 'uses', AT_CAP]]);
  });

  it('amalit_create_node edges take 64 and refuse 65 with the whole node', async () => {
    const client = mcp();
    await client.callToolText('amalit_create_node', { urn: urn('ok'), name: 'ok', edges: [{ targetUrn: urn('b'), type: AT_CAP }] });
    const ok = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'ok' } });
    expect(await edgesOf(ok.id)).toEqual([[b.id, null, AT_CAP]]);
    expect(await client.callToolText('amalit_create_node', { urn: urn('long'), name: 'long', edges: [{ targetUrn: urn('b'), type: OVER_CAP }] })).toContain(REFUSAL);
    expect(await db.node.count({ where: { memoryId, loc: 'long' } })).toBe(0);
  });

  it.each(['edges', 'addEdges'])('amalit_update_node %s take 64 and refuse 65, keeping the node and its edges', async (arg) => {
    const client = mcp();
    await client.callToolText('amalit_update_node', { urn: urn('a'), [arg]: [{ targetUrn: urn('b'), type: AT_CAP }] });
    expect(await edgesOf(a.id)).toEqual([[b.id, null, AT_CAP]]);
    expect(await client.callToolText('amalit_update_node', { urn: urn('a'), name: 'renamed', [arg]: [{ targetUrn: urn('c'), type: OVER_CAP }] })).toContain(REFUSAL);
    expect(await edgesOf(a.id)).toEqual([[b.id, null, AT_CAP]]);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).name).toBe('a');
  });
});

describe('#6933 what is counted', () => {
  it('the cap is on the type as stored: surrounding spaces are trimmed first', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses', type: `  ${AT_CAP}  ` }, ctx());
    expect((await db.edge.findUniqueOrThrow({ where: { id: e.id } })).type).toBe(AT_CAP);
  });

  it('an edge already stored with a longer type still takes an update that does not send a type', async () => {
    const e = await M.createEdge(null, { sourceRef: a.id, targetRef: b.id, name: 'uses' }, ctx());
    await db.edge.update({ where: { id: e.id }, data: { type: OVER_CAP } });
    await M.updateEdge(null, { edgeRef: e.id, description: 'd' }, ctx());
    expect(await db.edge.findUniqueOrThrow({ where: { id: e.id } })).toMatchObject({ type: OVER_CAP, description: 'd' });
  });
});
