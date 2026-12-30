import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { assertMoveWithinSizeLimit } from '../../modules/core/lib/moveSizeLimit.js';
import { archiveTombstone, discoverArchivePlan } from '../../modules/core/lib/tombstoneArchive.js';
import { nextSiblingSeq } from '../../modules/core/lib/nodeSeq.js';
import { questionFamilyUnder } from '../../modules/platform/lib/questions/index.js';
import { findHeldEdgeLocs } from '../../modules/core/lib/nodeSubtreeMove.js';
import { extractParentNodeGraph } from '../../modules/core/controller/operations/extractParentNode.js';

// Subtree selections take the address as written (hadron-internal#158).
const M = resolvers.Mutation as any;
let memoryId: string;
let ctx: Context;

async function seed(): Promise<void> {
  for (const loc of ['a_b', 'a_b:one', 'aXb', 'aXb:two']) await createDbNode(db, { memoryId, loc });
}
const locs = async () => (await db.node.findMany({ where: { memoryId, deletedAt: null }, select: { loc: true }, orderBy: { loc: 'asc' } })).map((n) => n.loc);

beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { githubId: 7158, githubUsername: 'literal-prefix' } });
  const own = await createDbOrgAndGraph(db, { orgName: 'lit-own', graphName: 'mem', visibility: 'ORGANIZATION' });
  await db.orgMember.create({ data: { organizationId: own.org.id, userId: user.id, role: 'ADMIN' } });
  memoryId = own.graph.id;
  ctx = { workerCredential: null, db, userId: user.id, roles: [] };
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('node address prefix selection', () => {
  it('moveNode moves only the named subtree', async () => {
    await seed();
    const source = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'a_b' } });
    await M.moveNode(null, { sourceRef: source.id, targetUrn: 'hrn:node:lit-own:mem:moved' }, ctx);
    expect(await locs()).toEqual(['aXb', 'aXb:two', 'moved', 'moved:one']);
  });

  it('the move size limit counts only the named subtree', async () => {
    await seed();
    vi.stubEnv('MOVE_NODE_MAX_NODES', '2');
    const source = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'a_b' } });
    await expect(assertMoveWithinSizeLimit(db, source)).resolves.toBeUndefined();
  });

  it("the archive plan lists only the node's own descendants", async () => {
    await seed();
    const plan = await discoverArchivePlan(db, memoryId, 'a_b');
    expect(plan.descendantLocs).toEqual(['a_b:one']);
  });

  it("the next sibling seq reads only its own parent's children", async () => {
    for (const loc of ['p_q', 'p_q:first', 'pXq', 'pXq:other']) await createDbNode(db, { memoryId, loc });
    await db.node.updateMany({ where: { memoryId, loc: 'pXq:other' }, data: { seq: 9 } });
    await db.node.updateMany({ where: { memoryId, loc: 'p_q:first' }, data: { seq: 1 } });
    expect(await nextSiblingSeq(db, memoryId, 'p_q:second')).toBe(2);
  });
  it('replaceText by prefix rewrites only the named subtree', async () => {
    for (const loc of ['a_b', 'a_b:one', 'aXb', 'aXb:two']) await createDbNode(db, { memoryId, loc, content: 'old' });
    const result = await M.searchReplaceInNodes(null, { input: { oldText: 'old', newText: 'new', memoryRefs: [memoryId], prefix: 'a_b', fields: ['content'] } }, ctx);
    expect(result.nodesChanged).toBe(2);
    const rows = await db.node.findMany({ where: { memoryId }, select: { loc: true, content: true }, orderBy: { loc: 'asc' } });
    expect(rows.map((r) => `${r.loc}=${r.content}`).sort()).toEqual(['aXb:two=old', 'aXb=old', 'a_b:one=new', 'a_b=new']);
  });

  it('extracting a parent node copies only its own subtree', async () => {
    await seed();
    const source = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const result = await extractParentNodeGraph(db, {
      ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: memoryId, parentLoc: 'a_b', name: 'extracted', rootLoc: 'extracted',
      newUrn: 'lit-own:extracted', targetOrganizationId: source.organizationId!, newClass: 'knowledge',
      visibility: null, ownerUserId: null, groupOwnerUserId: null, vectorIndexEnabled: false, move: true, actorId: ctx.userId!,
      copierReadableMemoryIds: null,
    });
    const copied = await db.node.findMany({ where: { memoryId: result.memoryId }, select: { loc: true }, orderBy: { loc: 'asc' } });
    expect(copied.map((n) => n.loc)).toEqual(['extracted', 'extracted:one']);
    expect(await locs()).toEqual(['aXb', 'aXb:two']);
  });

  it("held edge addresses under a base are the base's own", async () => {
    await seed();
    const [a, b] = await Promise.all(['a_b', 'aXb'].map((loc) => db.node.findFirstOrThrow({ where: { memoryId, loc } })));
    for (const loc of ['a_b:x', 'aXb:y']) await db.edge.create({ data: { memoryId, sourceId: a.id, targetId: b.id, name: loc, loc } as never });
    expect([...(await findHeldEdgeLocs(db, memoryId, ['a_b']))]).toEqual(['a_b:x']);
  });
  it('question lookups under an address read only that subtree', async () => {
    for (const loc of ['a_b', 'a_b:q', 'aXb', 'aXb:q']) await createDbNode(db, { memoryId, loc });
    await db.node.updateMany({ where: { memoryId, loc: { endsWith: ':q' } }, data: { role: 'question' } });
    expect((await questionFamilyUnder(db, memoryId, ['a_b'])).map((n) => n.loc)).toEqual(['a_b:q']);
  });

  it('extracting a subtree counts survivors outside the named subtree', async () => {
    for (const loc of ['a_b', 'a_b:one', 'aXb:two']) await createDbNode(db, { memoryId, loc });
    const parent = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'a_b' } });
    await M.extractParentNodeToMemory(null, { parentRef: parent.id, targetUrn: 'hrn:mem:lit-own:extracted2', move: true }, ctx);
    expect(await locs()).toEqual(['aXb:two']);
  });

  it('archiving a tombstone re-stamps only its own deleted descendants', async () => {
    for (const loc of ['a_b', 'a_b:one', 'aXb', 'aXb:two']) await createDbNode(db, { memoryId, loc });
    await db.node.updateMany({ where: { memoryId }, data: { deletedAt: new Date() } });
    const root = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'a_b' } });
    const plan = await discoverArchivePlan(db, memoryId, 'a_b');
    const archived = await db.$transaction((tx) => archiveTombstone(tx, { id: root.id, loc: 'a_b', memoryId }, plan));
    const all = (await db.node.findMany({ where: { memoryId }, select: { loc: true } })).map((n) => n.loc).sort();
    expect(archived).not.toBe('a_b');
    expect(all).toEqual(['aXb', 'aXb:two', `${archived}:one`, archived].sort());
  });

  it('the transfer preview counts only active runs under the memory\'s own address', async () => {
    const user = await db.user.findFirstOrThrow({ where: { githubId: 7158 } });
    const mem = await db.memory.create({ data: { ownerUserId: user.id, userId: user.id, urn: 'lit-owner:a_b', name: 'Own', class: 'private' } });
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'lit-own' } });
    const agent = await db.agent.create({ data: { organizationId: org.id, urn: 'lit-own:agent', name: 'agent' } });
    const app = await db.app.create({ data: { organizationId: org.id, urn: 'lit-own:app', name: 'app' } });
    await db.appRun.create({ data: {
      id: generateId(),
      ownerUserId: user.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', status: 'RUNNING',
      entryNodeUrn: 'lit-owner:aXb:flow',
    } });
    const activeRuns = async () => (await M.transferMemoryOwnership(null, { memoryRef: mem.id, orgRef: org.id, targetClass: 'knowledge', dryRun: true }, ctx))
      .dependents.find((d: { kind: string }) => d.kind === 'Active runs');
    expect(await activeRuns()).toMatchObject({ count: 0 });
    // Positive control: a run under the memory's own address is counted, so the fixture form is the one the preview reads.
    await db.appRun.create({ data: {
      id: generateId(), ownerUserId: user.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', status: 'RUNNING',
      entryNodeUrn: 'lit-owner:a_b:flow',
    } });
    expect(await activeRuns()).toMatchObject({ count: 1 });
  });

  it('the transfer preview counts only runs currently at the memory\'s own address', async () => {
    const user = await db.user.findFirstOrThrow({ where: { githubId: 7158 } });
    const mem = await db.memory.create({ data: { ownerUserId: user.id, userId: user.id, urn: 'lit-owner:a_b', name: 'Own', class: 'private' } });
    const org = await db.organization.findFirstOrThrow({ where: { urn: 'lit-own' } });
    const agent = await db.agent.create({ data: { organizationId: org.id, urn: 'lit-own:agent', name: 'agent' } });
    const app = await db.app.create({ data: { organizationId: org.id, urn: 'lit-own:app', name: 'app' } });
    const run = (curNodeUrn: string) => db.appRun.create({ data: {
      id: generateId(), ownerUserId: user.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', status: 'RUNNING',
      entryNodeUrn: 'elsewhere:start', curNodeUrn,
    } });
    const activeRuns = async () => (await M.transferMemoryOwnership(null, { memoryRef: mem.id, orgRef: org.id, targetClass: 'knowledge', dryRun: true }, ctx))
      .dependents.find((d: { kind: string }) => d.kind === 'Active runs');
    await run('lit-owner:aXb:flow');
    expect(await activeRuns()).toMatchObject({ count: 0 });
    await run('lit-owner:a_b:flow');
    expect(await activeRuns()).toMatchObject({ count: 1 });
  });
});
