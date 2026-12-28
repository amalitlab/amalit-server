/**
 * #4312 / cor:dmo:050:11: what the cast itself writes about a worker is the casting's own bookkeeping, not use of it,
 * so a freshly cast, released, never-bound worker still repairs (`deleteWorker` admitted, name reusable). Two rows were
 * counted as references: the channel position the cast seeds (`channel_read_states`, #4312 comment 2026-12-16) and the
 * `worker.reports-to` event the cast records for its reporting choice (`setBy: 'cast'`).
 * Controls: a position the worker checked through its own session, and a `worker.reports-to` set by anyone else, still
 * refuse (the census is not relaxed for real references); the edited-ticker, other-worker-subscription and encrypted-history
 * controls stay pinned in `resolvers.workerMiscast1162` / `...EditedTicker2429`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { advanceReadState } from '../../../lib/channelReadState.js';
import { addInstallWorker } from '../../../test/installWorker.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let context: Context;
let userId: string;
let appId: string;
let agentId: string;
let channelId: string;

beforeEach(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: 'cast-bookkeeping-admin' } });
  userId = user.id;
  const org = await db.organization.create({ data: { name: 'Cast bookkeeping', urn: 'cast-bookkeeping4312.test' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  appId = app.id;
  context = { workerCredential: null, db, userId: user.id, roles: ['READER'] };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Role', personaRole: 'server-engineer' }, context);
  agentId = agent.id;
  await db.appAgent.create({ data: { appId, agentId } });
  // #8876: the install's own Worker, so retiring/deleting the cast one is not retiring the Agent's last (WORKER_LAST_OF_INSTALL)
  await addInstallWorker(db, appId, agentId);
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:team-shared`, name: 'shared', class: 'app', appId } });
  channelId = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: user.id, asDefaultOfAppId: appId })).channel.id;
});

const cast = (extra: Record<string, unknown> = {}) => M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'Miscast', ...extra }, context);
/** A `worker.reports-to` team event about `subject`, as `appendReportsToEvent` writes it (ids and a setter word). */
const reportsToEvent = (subject: string, payload: { from: string | null; to: string | null; setBy: string }) =>
  db.agentTeamEvent.create({ data: { appId, type: 'worker.reports-to', actorUserId: userId, subjectWorkerId: subject, payload } });
const release = (id: string) => M.releaseWorker({}, { workerRef: id }, context);
const remove = (id: string) => M.deleteWorker({}, { workerRef: id, confirmNoExternalAttribution: true }, context);

describe('#4312 a cast worker with nothing of its own repairs', () => {
  it('a plain cast in an App with a team channel: the seeded channel position does not block the delete', async () => {
    const worker = await cast();
    await release(worker.id);
    // The exemption is exercised: the cast really did write the row.
    const rows = await db.channelReadState.findMany({ where: { workerId: worker.id } });
    expect(rows.map((r) => r.channelId)).toEqual([channelId]);
    expect(rows[0].lastCheckedAt).toBeNull();
    await expect(remove(worker.id)).resolves.toBe(true);
    expect(await db.worker.findUnique({ where: { id: worker.id } })).toBeNull();
    expect((await cast()).name).toBe('Miscast'); // the name is free again
  });

  it('a cast that records "reports to nobody": its own worker.reports-to event does not block the delete', async () => {
    const worker = await cast({ noTeam: true });
    await release(worker.id);
    const events = await db.agentTeamEvent.findMany({ where: { appId, subjectWorkerId: worker.id, type: 'worker.reports-to' } });
    expect(events.map((e) => (e.payload as any).setBy)).toEqual(['cast']);
    await expect(remove(worker.id)).resolves.toBe(true);
  });

  it('a cast with a reporting choice, then retired: the retirement\'s own reports-to event does not block the delete either', async () => {
    const head = await cast({ name: 'Head', noTeam: true });
    for (const choice of [{ noTeam: true }, { reportsTo: head.id }]) {
      const worker = await cast({ name: `Retired${Object.keys(choice)[0]}`, ...choice });
      await M.retireWorker({}, { workerRef: worker.id }, context);
      const setters = (await db.agentTeamEvent.findMany({ where: { appId, subjectWorkerId: worker.id, type: 'worker.reports-to' } })).map((e) => (e.payload as any).setBy).sort();
      expect(setters).toEqual(['cast', 'retirement']); // the exemption is exercised: both events exist
      await expect(remove(worker.id)).resolves.toBe(true);
    }
  });

  it('the preview agrees with the delete', async () => {
    const worker = await cast({ noTeam: true });
    await release(worker.id);
    const preview = await Q.deleteWorkerPreview({}, { workerRef: worker.id }, context);
    expect(preview.attestationRequired).toBe(true);
    await expect(remove(worker.id)).resolves.toBe(true);
  });
});

describe('#4312 controls: a real reference still refuses WORKER_IN_USE', () => {
  const refused = async (id: string) => {
    await expect(remove(id)).rejects.toMatchObject({ extensions: { code: 'WORKER_IN_USE' } });
    expect(await db.worker.findUnique({ where: { id } })).not.toBeNull();
  };

  it('a channel position the worker checked through its own session', async () => {
    const worker = await cast();
    await release(worker.id);
    await db.channelReadState.updateMany({ where: { workerId: worker.id }, data: { lastCheckedAt: new Date() } });
    await refused(worker.id);
  });

  it('a channel position raised later without a check stamp (advanceReadState) is not the cast\'s seed', async () => {
    const worker = await cast();
    await release(worker.id);
    const w = await db.worker.findUniqueOrThrow({ where: { id: worker.id } });
    await db.$executeRaw`UPDATE channel_read_states SET updated_at = ${new Date(w.createdAt.getTime() + 30_000)} WHERE worker_id = ${worker.id}`;
    await refused(worker.id);
  });

  it('a position the real advanceReadState raised after the casting counts (no check stamp is written by it)', async () => {
    const worker = await cast();
    await release(worker.id);
    await db.worker.update({ where: { id: worker.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }); // the casting is an hour old
    await advanceReadState(db as never, { workerId: worker.id }, channelId, 3);
    const row = await db.channelReadState.findFirstOrThrow({ where: { workerId: worker.id } });
    expect(row.lastCheckedAt).toBeNull(); // the advance did not stamp a check: that is the gap this closes
    await refused(worker.id);
  });

  it('a worker.reports-to event with NO setBy counts (a NULL must not drop the row from the census)', async () => {
    const worker = await cast(); // no reporting choice, so the cast wrote no reports-to event of its own
    await release(worker.id);
    await db.agentTeamEvent.create({ data: { appId, type: 'worker.reports-to', actorUserId: userId, subjectWorkerId: worker.id, payload: { from: null, to: null } } });
    await db.channelReadState.deleteMany({ where: { workerId: worker.id } }); // leave the event as the only reference
    await db.channelMember.deleteMany({ where: { workerId: worker.id } }); // #8886: the mark's other home goes too
    await refused(worker.id);
  });

  it('a checked position beside the cast\'s own reports-to event still counts', async () => {
    const worker = await cast({ noTeam: true });
    await release(worker.id);
    await db.channelReadState.updateMany({ where: { workerId: worker.id }, data: { lastCheckedAt: new Date() } });
    await refused(worker.id);
  });

  it('a worker.reports-to event set by someone else (a holder or manager), not by the cast', async () => {
    const worker = await cast({ noTeam: true });
    await release(worker.id);
    await reportsToEvent(worker.id, { from: null, to: null, setBy: 'holder' });
    await refused(worker.id);
  });

  it('a worker.reports-to cast event about ANOTHER worker that names this one does not count as this worker\'s own', async () => {
    const other = await cast({ name: 'Other', noTeam: true });
    const worker = await cast({ name: 'Target' });
    await release(worker.id);
    // `other` reports to `worker`: the event is about `other`, and it names `worker` in its payload.
    await reportsToEvent(other.id, { from: null, to: worker.id, setBy: 'cast' });
    await refused(worker.id);
  });
});
