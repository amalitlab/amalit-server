/**
 * #7448 (the seeding of #6398): the read positions of an everyone entry are seeded by ONE statement for any number of workers, and the
 * channel locks are taken in one statement too (the ids bind as one array parameter). The locks are held to the end of the caller's
 * transaction, whatever the seeding costs. What is stored does not change: these rows read the table and do not pin the number of
 * statements. 1, 500 and 501 are the edges of the old batches; 5,000 is the size the issue measured. It stays in the default suite
 * only while it is under the 5 s bar of the slow list: the rule is in `slowTests.ts`, the list in `slowTestList.ts`, and a case that
 * crosses the bar belongs on that list.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, truncateRowsSql } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { ensureChannelWithRoot } from './channels.js';
import { initializeCastChannelHeads, initializeNewRegisterHeads } from './resolveRegister.js';
import { WORKER_SIGNATURE_DEFAULTS } from './workerSignature.js';

let appId: string;
let agentId: string;
let channelId: string;
let memoryId: string;

const everyone = (channel: string) => ({ appId, organizationId: null, channelId: channel, attendeeWorkerId: null, attendeeAgentId: null });

async function castWorkers(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => generateId());
  await db.worker.createMany({ data: ids.map((id, i) => ({ ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId, name: `W${i}`, slug: `w${i}` })) });
  return ids;
}

/**
 * #7837: cleanDb deletes the workers of the test before, and `workers_grant_holder_gone` plans two statements for each deleted row.
 * After the 5,000-worker case that is most of the delete, which passed the hook's 10 s limit on CI. No test here has a grant, so the
 * trigger has nothing to end: delete them with it off. The transaction turns it on again, also when it fails.
 *
 * #7942: the delete of the workers reaches their sessions through a cascade that `served_prompts_session_owner_fkey` refuses while a
 * served prompt still names one: the guard on `served_prompts` lets a row go only with its owner, and a delete that cascades from the
 * workers is not that. `cleanDb` deletes the sessions themselves (their served prompts go with them), but only after this delete, and
 * the files of a shard share one database per fork: a file that leaves a served prompt (servedRevisionPrune2047 does) made every
 * test here fail. The sessions go first, in the same transaction, as `cleanDb` deletes them.
 *
 * #7991: of the 29 foreign keys to `workers`, two refuse the delete: `agent_tasks_owner_worker_id_fkey` and
 * `agent_tasks_assignee_worker_id_fkey` (NO ACTION). A task another file of the shard left made every test here fail with
 * 23503, as the served prompt did. `cleanDb` truncates the tasks before its own delete of the workers, but only after this one,
 * so they go first here too, in the same transaction, with every table that references them (`cascade`: the blockers,
 * counters, stop holds and lapsed-host episodes). The sessions and `workers.reports_to_worker_id` are SET NULL, and every other
 * key cascades, with nothing below those cascades that refuses.
 */
async function deleteWorkers(): Promise<void> {
  await db.$transaction([
    db.$executeRaw`ALTER TABLE workers DISABLE TRIGGER workers_grant_holder_gone`,
    db.$executeRawUnsafe(truncateRowsSql(['agent_tasks'], { cascade: true })),
    db.$executeRaw`DELETE FROM sessions`,
    db.$executeRaw`DELETE FROM workers`,
    db.$executeRaw`ALTER TABLE workers ENABLE TRIGGER workers_grant_holder_gone`,
  ]);
}

beforeEach(async () => {
  await deleteWorkers();
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'seed', urn: `seed-${t}` } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 744800, githubUsername: `seed-${t}` } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  appId = app.id;
  const agent = await db.agent.create({
    data: { id: generateId(), organizationId: org.id, name: 'agent', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION', personaRole: 'engineer' },
  });
  agentId = agent.id;
  await db.appAgent.create({ data: { appId, agentId } });
  const mem = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:shared`, name: 'shared', class: 'app', appId, sharedMemoryOfAgentId: agentId },
  });
  memoryId = mem.id;
  channelId = (await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: user.id })).channel.id;
  await db.channel.update({ where: { id: channelId }, data: { lastSeq: 7 } });
});

describe('#7448 seeding the positions of every worker', () => {
  it.each([1, 500, 501, 5000])('%i workers: one row each, at the head, with the channel incarnation, nothing twice', async (n) => {
    const workers = await castWorkers(n);
    const channel = await db.channel.findUniqueOrThrow({ where: { id: channelId } });
    await db.$transaction(tx => initializeNewRegisterHeads(tx, everyone(channelId)), { timeout: 60_000 });
    const rows = await db.channelReadState.findMany({ where: { channelId } });
    expect(rows.map(r => r.workerId).sort()).toEqual([...workers].sort());
    expect(new Set(rows.map(r => r.id)).size).toBe(n);
    for (const r of rows) {
      expect(r.lastSeenSeq).toBe(7);
      expect(r.channelIncarnation).toBe(channel.incarnation);
      expect(r.id).toHaveLength(generateId().length);
      expect(r.id).toMatch(/^[0-9a-f]+$/); // ids are hex
    }
  }, 120_000);

  it('a position a worker already has keeps its place; a re-run seeds nothing new', async () => {
    const workers = await castWorkers(501);
    await db.channel.update({ where: { id: channelId }, data: { incarnation: 3 } });
    await db.channelReadState.create({ data: { id: generateId(), workerId: workers[0], channelId, lastSeenSeq: 2, channelIncarnation: 1 } });
    await db.$transaction(tx => initializeNewRegisterHeads(tx, everyone(channelId)), { timeout: 60_000 });
    expect(await db.channelReadState.count({ where: { channelId } })).toBe(501);
    const kept = await db.channelReadState.findFirstOrThrow({ where: { workerId: workers[0], channelId } });
    expect([kept.lastSeenSeq, kept.channelIncarnation]).toEqual([2, 1]);
    expect((await db.channelReadState.findFirstOrThrow({ where: { workerId: workers[500], channelId } })).lastSeenSeq).toBe(7);
    const before = (await db.channelReadState.findMany({ where: { channelId }, orderBy: { id: 'asc' } })).map(r => [r.id, r.lastSeenSeq]);
    await db.channel.update({ where: { id: channelId }, data: { lastSeq: 9 } });
    await db.$transaction(tx => initializeNewRegisterHeads(tx, everyone(channelId)), { timeout: 60_000 });
    expect((await db.channelReadState.findMany({ where: { channelId }, orderBy: { id: 'asc' } })).map(r => [r.id, r.lastSeenSeq])).toEqual(before);
    const rerun = await db.channelReadState.findFirstOrThrow({ where: { workerId: workers[0], channelId } });
    expect([rerun.lastSeenSeq, rerun.channelIncarnation]).toEqual([2, 1]);
  }, 120_000);

  it('several channels in one call: each worker position takes its own channel head, and every channel is locked to the end of the transaction', async () => {
    const [workerId] = await castWorkers(2);
    const user = await db.user.findFirstOrThrow();
    const heads = [{ loc: 'chats:b', lastSeq: 11, incarnation: 2 }, { loc: 'chats:a', lastSeq: 4, incarnation: 1 }, { loc: 'chats:c', lastSeq: 30, incarnation: 5 }];
    const channels: Array<{ id: string; lastSeq: number; incarnation: number }> = [];
    for (const h of heads) {
      const made = (await ensureChannelWithRoot(db, { memoryId, loc: h.loc, name: h.loc, createdBy: user.id })).channel;
      await db.channel.update({ where: { id: made.id }, data: { lastSeq: h.lastSeq, incarnation: h.incarnation } });
      await db.registerEntry.create({ data: { id: generateId(), appId, channelId: made.id, role: 'BOTH' } });
      channels.push({ id: made.id, lastSeq: h.lastSeq, incarnation: h.incarnation });
    }
    await db.$transaction(async (tx) => {
      await initializeCastChannelHeads(tx, workerId!);
      // The seeding is not committed: another connection that asks for any of the three rows without waiting is refused. (NO KEY UPDATE: the
      // inserted rows' foreign keys hold a KEY SHARE on each channel, which a plain FOR UPDATE probe would hit with no lock of the seeding's own.)
      for (const c of channels) {
        await expect(db.$queryRaw`SELECT id FROM channels WHERE id = ${c.id} FOR NO KEY UPDATE NOWAIT`, `channel ${c.id} is locked`).rejects.toThrow(/lock/i);
      }
    }, { timeout: 60_000 });
    for (const c of channels) {
      const rows = await db.channelReadState.findMany({ where: { workerId, channelId: c.id } });
      expect(rows.map(r => [r.lastSeenSeq, r.channelIncarnation])).toEqual([[c.lastSeq, c.incarnation]]);
    }
    expect(await db.channelReadState.count({ where: { workerId } })).toBe(3);
  }, 120_000);

  it('a soft-deleted channel gets no position, however many workers', async () => {
    await castWorkers(501);
    await db.channel.update({ where: { id: channelId }, data: { deletedAt: new Date() } });
    await db.$transaction(tx => initializeNewRegisterHeads(tx, everyone(channelId)), { timeout: 60_000 });
    expect(await db.channelReadState.count({ where: { channelId } })).toBe(0);
  }, 120_000);
});

describe('#7942 the cleanup of this file meets what an earlier file of the shard left behind', () => {
  it('a served prompt of a worker session, left by another file, does not refuse the delete of the workers', async () => {
    // servedRevisionPrune2047 leaves such a row after its last test; the files of a shard share one database per fork.
    const [workerId] = await castWorkers(1);
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId, agentId, workerId, type: 'DEVELOPER' } as never });
    const node = await db.node.create({ data: { id: generateId(), memoryId, loc: 'seed:prompt', name: 'p', content: 'c' } });
    await db.servedPrompt.create({
      data: {
        id: generateId(), kind: 'BIND', sessionId, workerId, appId, agentId, compiledNodeId: node.id, servedRevSeq: 1,
        pointerLevel: 'AGENT', provenanceRevSeq: 1, compiledContentHash: 'h',
      } as never,
    });
    await deleteWorkers();
    expect(await db.worker.count()).toBe(0);
    expect(await db.servedPrompt.count()).toBe(0);
  });
});

describe('#7991 the cleanup of this file meets agent tasks an earlier file of the shard left behind', () => {
  it('a task owned by and assigned to a worker, with a child task, does not refuse the delete of the workers', async () => {
    // agent_tasks_owner_worker_id_fkey and agent_tasks_assignee_worker_id_fkey are NO ACTION: a task left by another file of
    // the shard (the files of a shard share one database per fork) refused deleteWorkers with 23503 before cleanDb ran.
    const [workerId] = await castWorkers(1);
    const parent = await db.agentTask.create({ data: { id: generateId(), appId, title: 'left', ownerWorkerId: workerId, assigneeWorkerId: workerId, assignedAt: new Date() } });
    await db.agentTask.create({ data: { id: generateId(), appId, title: 'child', ownerWorkerId: workerId, parentTaskId: parent.id } });
    await deleteWorkers();
    expect(await db.worker.count()).toBe(0);
    expect(await db.agentTask.count()).toBe(0);
  });
});
