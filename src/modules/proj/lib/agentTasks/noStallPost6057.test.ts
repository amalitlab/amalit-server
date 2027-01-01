/**
 * #6057 (Holger, 2026-12-07: "sweep summaries stop and the stalled-worker probe are also to be deleted") — the #5915 liveness
 * probe is gone: the App property `stallProbe` does nothing, and no stall puts a line in the team chat. What remains is the
 * stall alarm, which wakes the task's owner and climbs the chain (cor:agt:050:18 to :20), and the clear on the worker's own
 * next Amalit call (cor:agt:060:11).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../../../platform/lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { taskStallTick } from '../../jobs/taskStallEvaluator.js';
import { pendingTaskWakes } from './taskWakes.js';
import { umbrellaProjectOf } from '../../../../shared/test/umbrellaProject.js';

const M = resolvers.Mutation as any;
const MIN = 60_000;
const ago = (min: number, base = Date.now()) => new Date(base - min * MIN);

type Side = { app: { id: string }; channel: { id: string }; anne: { id: string }; rook: { id: string }; ada: { id: string } };
let admin: { id: string };
let A: Side;
let agentId: string;

async function makeSide(label: string, properties: unknown): Promise<Side> {
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: `Probe ${label}`, urn: `probe5915-${label}-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgRef: org.id, name: `Team Agent ${label}` }, { db, userId: admin.id, roles: ['READER'] } as Context);
  agentId = agent.id;
  const app = await db.app.create({
    data: { organizationId: org.id, name: `Team ${label}`, urn: `${org.urn}:team`, ...(properties === undefined ? {} : { properties: properties as never }) },
    select: { id: true },
  });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId: app.id, sharedMemoryOfAgentId: agent.id },
  });
  const channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: admin.id, asDefaultOfAppId: app.id })).channel;
  const w = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase() }, select: { id: true } });
  return { app, channel, anne: await w('Anne'), rook: await w('Rook'), ada: await w('Ada') };
}

/**
 * #9119: this file's hook and tests have 30 s, not vitest's 10 s and 5 s. It runs `cleanDb` before each of its three tests, which
 * takes about 0.1 s on an idle host and, on a CI runner shared by the shard's parallel workers, the same tests take 5 to 8 times as long
 * as here; on amalit-server#9114's c2eba295 (job 161445638321, shard 11) one `cleanDb` ran past 10 s with no statement over 2 s, no lock
 * wait and no quiescence warning in the Postgres log of that window (a stalled runner, not a slow statement; the cause is in the PR).
 * The file makes no large fixture, so there is no fixture to roll back (findings:large-node-fixture-delete-lands-on-next-hook).
 */
const LOADED_RUNNER_MS = 30_000;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  admin = await db.user.create({ data: { githubId: 600_000 + n, githubUsername: `pr-admin-${n}`, roles: ['READER'] }, select: { id: true } });
  A = await makeSide('a', { stallProbe: true });
}, LOADED_RUNNER_MS);

/** A started ordinary task (under an umbrella project) of `w`, started `startedAgo` minutes ago, its worker last active then. */
async function stalledWork(side: Side, w: { id: string }, startedAgo: number, base = Date.now()) {
  const parent = await umbrellaProjectOf(db, side.app.id, side.ada.id, ago(startedAgo + 60, base));
  const t = await db.agentTask.create({
    data: { appId: side.app.id, title: 'Work', createdAt: ago(startedAgo + 10, base), ownerWorkerId: side.ada.id, assigneeWorkerId: w.id, assignedAt: ago(startedAgo + 5, base), status: 'started', startedAt: ago(startedAgo, base), parentTaskId: parent },
    select: { id: true },
  });
  return t;
}
const driven = (side: Side, w: { id: string }, at: Date) =>
  db.session.create({ data: { id: generateId(), appId: side.app.id, workerId: w.id, agentId, startedAt: at, updatedAt: at } });
const platformPosts = (side: Side) => db.node.findMany({ where: { messageChannelId: side.channel.id, nodeType: 'chat-message', data: { path: ['authorSystem'], equals: true } } });
const stalledRow = (w: { id: string }) => db.workerAvailability.findUnique({ where: { workerId: w.id } });

describe('#6057 a stalled worker is announced nowhere in the team chat', () => {
  it.each([[{ stallProbe: true }], [{}]])('App properties %j: the worker is marked and its task owner is woken by the alarm; nothing is posted', async (props) => {
    await db.app.update({ where: { id: A.app.id }, data: { properties: props as never } });
    const t = await stalledWork(A, A.anne, 200);
    await driven(A, A.anne, ago(200));
    const now = new Date();
    await taskStallTick(db, now);
    await taskStallTick(db, new Date(now.getTime() + MIN));
    expect(await stalledRow(A.anne)).toMatchObject({ state: 'unavailable', reason: 'stalled' });
    expect(await platformPosts(A)).toEqual([]);
    // What is woken instead: the task's owner (Ada), by the no-progress alarm. The stalled worker itself gets no wake.
    const wakes = await pendingTaskWakes(db, [A.ada.id, A.anne.id], now);
    expect((wakes.get(A.ada.id) ?? []).filter((w) => w.taskId === t.id)).toMatchObject([{ event: 'ALARM', chainIndex: 0 }]);
    expect((wakes.get(A.anne.id) ?? []).filter((w) => w.event === 'ALARM')).toEqual([]);
  }, LOADED_RUNNER_MS);

  it('any Amalit call by the worker still clears its mark, and nobody else\'s (cor:agt:060:11)', async () => {
    for (const w of [A.anne, A.rook]) {
      await stalledWork(A, w, 200);
      await driven(A, w, ago(200));
    }
    await taskStallTick(db, new Date());
    await driven(A, A.anne, new Date(Date.now() + 1));
    await taskStallTick(db, new Date(Date.now() + 2 * MIN));
    expect(await stalledRow(A.anne)).toMatchObject({ state: 'available', reason: null });
    expect(await stalledRow(A.rook)).toMatchObject({ state: 'unavailable', reason: 'stalled' });
    expect(await platformPosts(A)).toEqual([]);
  }, LOADED_RUNNER_MS);
});
