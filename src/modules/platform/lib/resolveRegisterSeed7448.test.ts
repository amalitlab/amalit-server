/**
 * #7448 (the seeding of #6398): the read positions of an everyone entry are seeded by ONE statement for any number of workers, and the
 * channel locks are taken in one statement too (the ids bind as one array parameter). The locks are held to the end of the caller's
 * transaction, whatever the seeding costs. What is stored does not change: these rows read the table and do not pin the number of
 * statements. 1, 500 and 501 are the edges of the old batches; 5,000 is the size the issue measured. It stays in the default suite
 * only while it is under the 5 s bar of the slow list: the rule is in `slowTests.ts`, the list in `slowTestList.ts`, and a case that
 * crosses the bar belongs on that list.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, truncateRowsSql } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { ensureChannelWithRoot } from './channels.js';
import { initializeNewRegisterHeads, seedWorkerChannelHeads } from './resolveRegister.js';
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
 * #7837: `workers_grant_holder_gone` plans two statements for each deleted worker and no test here has a grant, so the workers go
 * with the trigger off (the transaction turns it on again, also when it fails). #7942: the sessions go first, as `cleanDb` deletes
 * them, because a served prompt another file of the shard left refuses the cascade from the workers (`served_prompts_session_owner_fkey`).
 * #7991: the only foreign keys to `workers` that refuse this delete are `agent_tasks_owner_worker_id_fkey` and
 * `agent_tasks_assignee_worker_id_fkey` (NO ACTION); every other key to `workers` cascades or sets null, and nothing below those
 * cascades refuses (the full list, read from the catalog, is on the PR). A task another file of the shard left assigned to a worker
 * failed every case here in shard 4 with 23503 on the assignee key (CI runs 51067160250, 51071648046, 51094223609, 51126449848 and
 * 51127212198). So the tasks go first too, as `cleanDb` truncates them, with every table that references them (`cascade`: the
 * blockers, counters, stop holds and lapsed-host episodes). That is the same helper and the same ACCESS EXCLUSIVE locks `cleanDb`
 * takes on these tables a statement later, on this fork's own database, so a lock wait here is one `cleanDb` would meet anyway.
 * The SQL is built from constant table names only (`truncateRowsSql` refuses anything that is not a plain table name), which is
 * why `$executeRawUnsafe` is safe here; never pass it input.
 * Scope: this fixes the victim only. The file whose last test leaves the task is not fixed here: any file that cleans in its
 * `beforeEach` leaves its last test's rows for the next file of the fork. The other symptoms in #7991's first report are not this:
 * keep-organizations on pg16 is #7984 (fixed by #7986), and the myChatsChoice3464C timeout is #2727.
 */
async function deleteTasksSessionsAndWorkers(): Promise<void> {
  await db.$transaction([
    db.$executeRawUnsafe(truncateRowsSql(['agent_tasks'], { cascade: true })),
    db.$executeRaw`DELETE FROM sessions`,
    db.$executeRaw`ALTER TABLE workers DISABLE TRIGGER workers_grant_holder_gone`,
    db.$executeRaw`DELETE FROM workers`,
    db.$executeRaw`ALTER TABLE workers ENABLE TRIGGER workers_grant_holder_gone`,
  ]);
}

beforeEach(async () => {
  await deleteTasksSessionsAndWorkers();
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
      channels.push({ id: made.id, lastSeq: h.lastSeq, incarnation: h.incarnation });
    }
    await db.$transaction(async (tx) => {
      // #8887: a cast no longer seeds every channel a rule names (it joins the default Channel only), so the one-statement seeding is driven directly.
      await seedWorkerChannelHeads(tx, channels.map((c) => ({ workerId: workerId!, channelId: c.id })));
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

  it('a served prompt of a worker session, left by another file, does not refuse the delete of the workers', async () => {
    // The files of a shard share one database per fork, so a served prompt another file left stands when this file's
    // beforeEach runs (no leaver was reproduced, #7959): this test builds that state by hand and runs the hook's own delete.
    // `cleanDb` runs after that delete, so without the sessions going first the delete is the one refused.
    const [workerId] = await castWorkers(1);
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId, agentId, workerId, type: 'DEVELOPER' } satisfies Prisma.SessionUncheckedCreateInput });
    const node = await db.node.create({ data: { id: generateId(), memoryId, loc: 'seed:prompt', name: 'p', content: 'c' } });
    await db.servedPrompt.create({
      data: {
        id: generateId(), kind: 'BIND', sessionId, workerId, appId, agentId, compiledNodeId: node.id, servedRevSeq: 1,
        pointerLevel: 'AGENT', provenanceRevSeq: 1, compiledContentHash: 'h',
      } satisfies Prisma.ServedPromptUncheckedCreateInput,
    });
    await deleteTasksSessionsAndWorkers();
    expect(await db.worker.count()).toBe(0);
    expect(await db.session.count()).toBe(0);
    expect(await db.servedPrompt.count()).toBe(0);
  });

  it('a task owned by and assigned to a worker, with a child task, left by another file, does not refuse the delete of the workers', async () => {
    // #7991: the agent_tasks owner and assignee keys are NO ACTION, so such a row refused this hook's delete with 23503 on every
    // case of the file in shard 4; this builds that state by hand and runs the hook's own delete.
    const [workerId] = await castWorkers(1);
    const parent = await db.agentTask.create({
      data: { id: generateId(), appId, title: 'left', ownerWorkerId: workerId, assigneeWorkerId: workerId, assignedAt: new Date() } satisfies Prisma.AgentTaskUncheckedCreateInput,
    });
    const child = await db.agentTask.create({
      data: { id: generateId(), appId, title: 'child', ownerWorkerId: workerId, parentTaskId: parent.id } satisfies Prisma.AgentTaskUncheckedCreateInput,
    });
    await db.agentTaskBlocker.create({ data: { taskId: child.id, blockerTaskId: parent.id } });
    await deleteTasksSessionsAndWorkers();
    expect(await db.worker.count()).toBe(0);
    expect(await db.agentTask.count()).toBe(0);
    expect(await db.agentTaskBlocker.count()).toBe(0);
  });
});
