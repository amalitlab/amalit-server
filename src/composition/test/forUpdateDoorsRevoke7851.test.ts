/**
 * #7851 — every node write door that takes a row `FOR UPDATE` judges write access again after the lock wait.
 *
 * Twin of #7824 (createNode / upsert, in createNodeRevoke7824.test.ts). Each door below waits on a row another
 * connection holds `FOR UPDATE`. The caller's org membership is revoked during that wait; once the row is released the
 * write must be refused and the rows left unchanged. Before the fix the only access judgment ran before the wait, so
 * the write committed. A control per door shows that a caller who keeps access still commits.
 *
 * Doors (resolvers.mutation.node.ts): searchReplaceInNodes (node rows), mergeNodes (node rows), restoreNodeRevision
 * (node row, then revision row), clearNodeHistory and deleteNodeRevision (withNodeHistoryWrite, node row),
 * updateNodeRevision (revision row).
 */
import { setImmediate } from 'node:timers/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

let orgId: string;
let userId: string;
let memoryId: string;

// No platform role: the org membership is the caller's only write authority, so revoking it must refuse.
const gqlCtx = (): Context => ({ db, roles: [], userId, clientId: `user:${userId}` } as unknown as Context);

type Table = 'nodes' | 'node_revisions';
type Access = 'removed' | 'demoted' | 'kept';

/** A transaction that locks rows `FOR UPDATE` and holds them until released. */
function holdRows(table: Table, ids: string[]) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const self = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    self.pid = pid;
    for (const id of [...ids].sort()) {
      if (table === 'nodes') await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM node_revisions WHERE id = ${id} FOR UPDATE`;
    }
    held();
    await gate;
  }, { timeout: 60_000 });
  return { ready, release, done, self };
}

/** Waits until some backend is blocked by the holder's backend on a row lock. */
async function waitingOnHolder(holderPid: number, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    // #8117: behind the holder directly or queued behind another waiter (the waits-for closure), on a row lock.
    const behind = [...(await lockWaitersBehind(db, holderPid)).values()];
    if (behind.some((w) => w.waitEvent === 'transactionid' || w.waitEvent === 'tuple')) return true;
    await setImmediate();
  }
  return false;
}

const outcome = (p: Promise<unknown>) => p.then(
  () => 'ok',
  (e) => `ERR:${(e as { extensions?: { code?: string } })?.extensions?.code ?? ''}:${String((e as Error)?.message).slice(0, 160)}`,
);

const node = (loc: string, content: string) => db.node.create({
  data: { id: generateId(), memoryId, loc, name: loc, content, nodeType: 'note' } as never,
});

/** A node with two revisions: the first (older) is the one the restore, label and delete doors act on. */
async function nodeWithHistory(loc: string) {
  const n = await node(loc, 'v1');
  await resolvers.Mutation.updateNode(null, { input: { ref: n.id, content: 'v2' } } as never, gqlCtx());
  await resolvers.Mutation.updateNode(null, { input: { ref: n.id, content: 'v3' } } as never, gqlCtx());
  const revisions = await db.nodeRevision.findMany({ where: { nodeId: n.id }, orderBy: { revNo: 'asc' } });
  expect(revisions.length).toBeGreaterThanOrEqual(2);
  return { n, first: revisions[0]! };
}

/** Runs `start` while `held` rows are locked, revokes (or not) once it waits, releases and answers. */
async function runWaiting(table: Table, held: string[], how: Access, start: () => Promise<unknown>) {
  const h = holdRows(table, held);
  await h.ready;
  const writer = outcome(start());
  try {
    expect(await waitingOnHolder(h.self.pid)).toBe(true);
    // 'removed': the membership is gone (the memory is no longer readable). 'demoted': a reader, who still reads but may not write.
    if (how === 'removed') await db.orgMember.updateMany({ where: { organizationId: orgId, userId }, data: { deletedAt: new Date() } });
    if (how === 'demoted') await db.orgMember.updateMany({ where: { organizationId: orgId, userId }, data: { role: 'READER' } });
  } finally {
    h.release();
    await h.done;
  }
  return writer;
}

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'revoke-7851', urn: 'revoke7851.example' } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'revoke7851', email: 'revoke7851@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: 'revoke7851.example:mem', name: 'mem', class: 'knowledge' },
  })).id;
});

describe.each(['removed', 'demoted', 'kept'] as const)('write doors that wait on a row lock, access during the wait: %s (#7851)', (how) => {
  const revoke = how !== 'kept';
  const expectRefused = (answer: string) => (revoke ? expect(answer).toMatch(/^ERR:/) : expect(answer).toBe('ok'));

  it('searchReplaceInNodes', async () => {
    const n = await node('sr', 'needle');
    const answer = await runWaiting('nodes', [n.id], how, () => resolvers.Mutation.searchReplaceInNodes(
      {}, { input: { oldText: 'needle', newText: 'changed', nodeRefs: [n.id], fields: ['content'] } } as never, gqlCtx()));
    expectRefused(answer);
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).content).toBe(revoke ? 'needle' : 'changed');
  });

  it('mergeNodes', async () => {
    const source = await node('mg-src', 'source text');
    const target = await node('mg-tgt', 'target text');
    const answer = await runWaiting('nodes', [source.id, target.id], how, () => resolvers.Mutation.mergeNodes(
      {}, { input: { source: source.id, target: target.id, deleteSource: true } } as never, gqlCtx()));
    expectRefused(answer);
    const rows = await db.node.findMany({ where: { id: { in: [source.id, target.id] } } });
    if (revoke) {
      expect(rows).toHaveLength(2);
      expect(rows.every((r) => r.deletedAt === null)).toBe(true);
      expect(rows.find((r) => r.id === target.id)?.content).toBe('target text');
    }
  });

  it('restoreNodeRevision, waiting on the node row', async () => {
    const { n, first } = await nodeWithHistory('rs-node');
    const answer = await runWaiting('nodes', [n.id], how, () => resolvers.Mutation.restoreNodeRevision(
      null, { nodeRevRef: first.id } as never, gqlCtx()));
    expectRefused(answer);
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).content).toBe(revoke ? 'v3' : 'v1');
  });

  it('restoreNodeRevision, waiting on the revision row', async () => {
    const { n, first } = await nodeWithHistory('rs-rev');
    const answer = await runWaiting('node_revisions', [first.id], how, () => resolvers.Mutation.restoreNodeRevision(
      null, { nodeRevRef: first.id } as never, gqlCtx()));
    expectRefused(answer);
    expect((await db.node.findUniqueOrThrow({ where: { id: n.id } })).content).toBe(revoke ? 'v3' : 'v1');
  });

  it('clearNodeHistory, waiting on the node row', async () => {
    const { n } = await nodeWithHistory('ch');
    const before = await db.nodeRevision.count({ where: { nodeId: n.id } });
    const answer = await runWaiting('nodes', [n.id], how, () => resolvers.Mutation.clearNodeHistory(
      null, { nodeRef: n.id } as never, gqlCtx()));
    expectRefused(answer);
    expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(revoke ? before : 0);
  });

  it('deleteNodeRevision, waiting on the node row', async () => {
    const { n, first } = await nodeWithHistory('dr');
    const answer = await runWaiting('nodes', [n.id], how, () => resolvers.Mutation.deleteNodeRevision(
      null, { nodeRevRef: first.id } as never, gqlCtx()));
    expectRefused(answer);
    expect(await db.nodeRevision.count({ where: { id: first.id } })).toBe(revoke ? 1 : 0);
  });

  it('updateNodeRevision (label), waiting on the revision row', async () => {
    const { first } = await nodeWithHistory('ul');
    const answer = await runWaiting('node_revisions', [first.id], how, () => resolvers.Mutation.updateNodeRevision(
      null, { nodeRevRef: first.id, revLabel: 'late' } as never, gqlCtx()));
    expectRefused(answer);
    expect((await db.nodeRevision.findUniqueOrThrow({ where: { id: first.id } })).revLabel).toBe(revoke ? null : 'late');
  });
});
