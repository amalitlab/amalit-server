/**
 * #8882 (#6382 W8): a Worker of the App's main Agent works in the App's shared memory.
 *
 * The issue's acceptance, red first: deleting a main-Agent Worker leaves the shared memory; a bind of one creates no
 * memory; a main-Agent Worker that already has its own working memory keeps it (plan Q9). Vera's amendment: each such
 * Worker keeps its own state note at `workers:<worker-id>:state` in the shared memory, read by every App participant and
 * by no one else (QAHJ = A). The builder's questions (issuecomment-8112182250): handoffs and shed checkpoints take the
 * same prefix, `Worker.stateNoteUrn` names the note, and a missing shared memory is find-or-created at bind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addInstallWorker } from '../../platform/test/installWorker.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { emitEntityUrnV2, emitNodeUrnV2 } from '../../../shared/lib/urnEmit.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../../platform/test/servedBootPrompt.js';
import { liveSharedMemoryOf, usesSharedWorkspace } from '../../platform/lib/workerWorkspace.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { ensureWorkerMemoryForBind, ensureWorkerWorkspace, serveBindInTransaction, workerPlatformValues, WORKER_MEMORY_UNSET } from '../../platform/api/graphql/schema/resolvers.worker.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const W = (resolvers as any).Worker;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] }) as Context;

let adminId: string;
let memberId: string;
let strangerId: string;
let orgId: string;
let orgUrn: string;
let appId: string;
let mainAgentId: string;
let otherAgentId: string;
let sharedId: string;
let sharedUrn: string;

async function user(tag: string): Promise<string> {
  const n = Math.floor(Math.random() * 1_000_000_000);
  return (await db.user.create({ data: { id: generateId(), githubId: n, githubUsername: `w8-${tag}-${n}`, roles: ['READER'] } })).id;
}

// Spies are restored here, not inline in a test: a failed assertion must not leave one on the shared client for the next test.
afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'w8-org', urn: `w8-org-${suffix}.com` } });
  orgId = org.id;
  orgUrn = org.urn;
  adminId = await user('admin');
  memberId = await user('member');
  strangerId = await user('stranger');
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  mainAgentId = (await M.createAgent({}, { orgRef: orgId, name: 'Main Agent', personaRole: 'engineer' }, ctx(adminId))).id;
  otherAgentId = (await M.createAgent({}, { orgRef: orgId, name: 'Other Agent', personaRole: 'engineer' }, ctx(adminId))).id;
  for (const a of [mainAgentId, otherAgentId]) await serveAgentBootPrompt(db, a, 'Write to {{worker.memory}}. You are {{worker.name}}.');
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'W8 App', urn: `${orgUrn}:team` } })).id;
  // W2's trigger: the first installed Agent becomes the main Agent.
  await db.appAgent.create({ data: { appId, agentId: mainAgentId } });
  await db.appAgent.create({ data: { appId, agentId: otherAgentId } });
  // #8876: each install's own Worker, so deleting a cast one is not deleting the Agent's last (WORKER_LAST_OF_INSTALL).
  for (const a of [mainAgentId, otherAgentId]) await addInstallWorker(db, appId, a);
  expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).mainAgentId).toBe(mainAgentId);
  await db.appMember.create({ data: { appId, userId: memberId, role: 'member' } });
  sharedUrn = `${orgUrn}:w8-shared`;
  sharedId = (await db.memory.create({
    data: { id: generateId(), organizationId: orgId, urn: sharedUrn, name: 'W8 shared', class: 'app', visibility: null, appId, userId: null, sharedMemoryOfAgentId: mainAgentId },
  })).id;
});

const cast = (name: string, agentRef = mainAgentId) => M.castWorker({}, { appRef: appId, agentRef, name }, ctx(adminId));
const start = (workerId: string) => M.startSession({}, { input: { id: generateId(), tool: 'vitest', workerRef: workerId, appRef: appId } }, ctx(adminId));
const end = (sessionId: string, handoff: string) => M.endSession({}, { id: sessionId, handoff }, ctx(adminId));
const row = (id: string) => db.worker.findUniqueOrThrow({ where: { id } });
const memoryCount = () => db.memory.count({ where: { deletedAt: null } });
const recorded = async (sessionId: string) =>
  ((await db.servedPrompt.findFirstOrThrow({ where: { sessionId }, orderBy: { ordinal: 'desc' } })).variables as Record<string, string>)['worker.memory'];
const del = (workerId: string) => M.deleteWorker({}, { workerRef: workerId, confirmNoExternalAttribution: true }, ctx(adminId));

describe('#8882 the main Agent\'s Workers use the App\'s shared memory', () => {
  it('1. a cast of a main-Agent Worker creates no memory; a cast of another Agent\'s Worker still does', async () => {
    const before = await memoryCount();
    const ada = await cast('Ada');
    expect((await row(ada.id)).memoryId).toBeNull();
    expect(await memoryCount()).toBe(before);
    const bob = await cast('Bob', otherAgentId);
    expect((await row(bob.id)).memoryId).not.toBeNull();
    expect(await memoryCount()).toBe(before + 1);
  });

  it('2. a bind of a main-Agent Worker creates no memory and serves the shared memory as {{worker.memory}}', async () => {
    const ada = await cast('Ada');
    const before = await memoryCount();
    const s = await start(ada.id);
    expect(await memoryCount()).toBe(before);
    expect((await row(ada.id)).memoryId).toBeNull();
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', sharedUrn));
  });

  it('3. Worker.memoryId resolves to the shared memory; stateNoteUrn names workers:<id>:state there', async () => {
    const ada = await cast('Ada');
    const r = await row(ada.id);
    expect(await W.memoryId(r, {}, ctx(adminId))).toBe(sharedId);
    expect(await W.stateNoteUrn(r, {}, ctx(adminId))).toBe(emitNodeUrnV2(sharedUrn, `workers:${ada.id}:state`));
  });

  // Green on main too (the Worker had its own memory there); kept as the issue's acceptance line. Pin 5 is the red guard.
  it('4. deleting a main-Agent Worker leaves the shared memory, and its notes there', async () => {
    const ada = await cast('Ada');
    const note = await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: `workers:${ada.id}:state`, name: 'state', content: 'ada state' } });
    await del(ada.id);
    expect(await db.worker.findUnique({ where: { id: ada.id } })).toBeNull();
    expect((await db.memory.findUniqueOrThrow({ where: { id: sharedId } })).deletedAt).toBeNull();
    // The notes are the App's record in its own memory, kept as a departed participant's nodes are (#8962 blind P2-4).
    expect((await db.node.findUniqueOrThrow({ where: { id: note.id } })).deletedAt).toBeNull();
  });

  it('5. deleteWorker never deletes a shared memory, even one a row names by hand in workers.memory_id', async () => {
    const bob = await cast('Bob', otherAgentId);
    const own = (await row(bob.id)).memoryId!;
    await db.worker.update({ where: { id: bob.id }, data: { memoryId: sharedId } });
    await db.memory.delete({ where: { id: own } });
    await del(bob.id);
    expect(await db.worker.findUnique({ where: { id: bob.id } })).toBeNull();
    expect(await db.memory.findUnique({ where: { id: sharedId } })).not.toBeNull();
  });

  it('6. Q9: a main-Agent Worker that already has its own working memory keeps it, at bind and on every read', async () => {
    const ada = await cast('Ada');
    const own = await db.memory.create({
      data: { id: generateId(), organizationId: orgId, urn: `${orgUrn}:w8-ada-own`, name: 'ada own', class: 'app', visibility: null, appId, userId: null },
    });
    await db.worker.update({ where: { id: ada.id }, data: { memoryId: own.id } });
    const s = await start(ada.id);
    expect((await row(ada.id)).memoryId).toBe(own.id);
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', own.urn));
    expect(await W.stateNoteUrn(await row(ada.id), {}, ctx(adminId))).toBe(emitNodeUrnV2(own.urn, 'state'));
  });

  it('7. two main-Agent Workers keep separate state notes and handoffs; neither is handed the other\'s', async () => {
    const ada = await cast('Ada');
    const bea = await cast('Bea');
    const adaNote = await W.stateNoteUrn(await row(ada.id), {}, ctx(adminId));
    const beaNote = await W.stateNoteUrn(await row(bea.id), {}, ctx(adminId));
    expect(adaNote).not.toBe(beaNote);
    const sa = await start(ada.id);
    await end(sa.id, 'ada: ## Standing directions\nonly for Ada');
    const sb = await start(bea.id);
    const beaContinuity = await W.continuity(await row(bea.id), {}, ctx(adminId));
    expect(beaContinuity.status).toBe('FIRST_STINT');
    expect(beaContinuity.handoff).toBeNull();
    await end(sb.id, 'bea: hers');
    const adaContinuity = await W.continuity(await row(ada.id), {}, ctx(adminId));
    expect(adaContinuity.status).toBe('CURRENT');
    expect(adaContinuity.handoff.content).toContain('only for Ada');
    expect(adaContinuity.handoff.loc.startsWith(`workers:${ada.id}:handoffs:`)).toBe(true);
    expect((await W.continuity(await row(bea.id), {}, ctx(adminId))).handoff.content).toContain('bea: hers');
    // Nothing landed at the shared memory's root handoffs.
    expect(await db.node.count({ where: { memoryId: sharedId, loc: { startsWith: 'handoffs' } } })).toBe(0);
  });

  it('8. a checkpoint is registered only from the Worker\'s own prefix of the shared memory', async () => {
    const ada = await cast('Ada');
    const bea = await cast('Bea');
    const s = await start(ada.id);
    const node = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: sharedId, loc, name: loc, content: 'cp' } });
    const mine = await node(`workers:${ada.id}:sheds:one`);
    const hers = await node(`workers:${bea.id}:sheds:one`);
    const root = await node('sheds:root');
    for (const n of [hers, root]) {
      await expect(M.registerSessionCheckpoint({}, { sessionId: s.id, checkpointNodeId: n.id }, ctx(adminId)))
        .rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
    expect(await M.registerSessionCheckpoint({}, { sessionId: s.id, checkpointNodeId: mine.id }, ctx(adminId))).toBe(true);
    expect(await M.takeSessionCheckpoint({}, { sessionId: s.id }, ctx(adminId))).toBe(emitNodeUrnV2(sharedUrn, `workers:${ada.id}:sheds:one`));
  });

  it('8b. a registered checkpoint moved out of the Worker\'s prefix before the take is not handed over', async () => {
    const ada = await cast('Ada');
    const bea = await cast('Bea');
    const s = await start(ada.id);
    const mine = await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: `workers:${ada.id}:sheds:one`, name: 'cp', content: 'cp' } });
    expect(await M.registerSessionCheckpoint({}, { sessionId: s.id, checkpointNodeId: mine.id }, ctx(adminId))).toBe(true);
    // Renamed under another Worker's prefix after registration: the take judges the node again, as it stands.
    await db.node.update({ where: { id: mine.id }, data: { loc: `workers:${bea.id}:sheds:one` } });
    expect(await M.takeSessionCheckpoint({}, { sessionId: s.id }, ctx(adminId))).toBeNull();
  });

  it('9. QAHJ = A: an App participant reads a main-Agent Worker\'s note; a non-participant reads neither it nor its address', async () => {
    const ada = await cast('Ada');
    await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: `workers:${ada.id}:state`, name: 'state', content: 'ada state' } });
    const urn = emitNodeUrnV2(sharedUrn, `workers:${ada.id}:state`);
    expect((await Q.node({}, { ref: urn }, ctx(memberId)))?.content).toBe('ada state');
    expect(await Q.node({}, { ref: urn }, ctx(strangerId)).catch(() => null)).toBeNull();
    expect(await W.stateNoteUrn(await row(ada.id), {}, ctx(strangerId))).toBeNull();
  });

  it('10. an App with no shared memory gets it at the main-Agent Worker\'s bind, and no per-Worker memory', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    expect(await W.memoryId(await row(ada.id), {}, ctx(adminId))).toBeNull();
    await start(ada.id);
    expect((await row(ada.id)).memoryId).toBeNull();
    const shared = await db.memory.findUniqueOrThrow({ where: { appId_sharedMemoryOfAgentId: { appId, sharedMemoryOfAgentId: mainAgentId } } });
    expect(await W.memoryId(await row(ada.id), {}, ctx(adminId))).toBe(shared.id);
  });

  it('11. the bind step for a Worker that no longer exists returns, as on main, and leaves the refusal to the bind', async () => {
    const before = await memoryCount();
    await expect(ensureWorkerMemoryForBind(ctx(adminId), generateId())).resolves.toBeUndefined();
    expect(await memoryCount()).toBe(before);
  });

  it('12. when the main Agent moves, a former main-Agent Worker gets its own memory at its next bind; its old notes stay', async () => {
    const ada = await cast('Ada');
    const note = await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: `workers:${ada.id}:state`, name: 'state', content: 'ada state' } });
    await db.app.update({ where: { id: appId }, data: { mainAgentId: otherAgentId } });
    const s = await start(ada.id);
    const own = (await row(ada.id)).memoryId;
    expect(own).not.toBeNull();
    expect(own).not.toBe(sharedId);
    const ownUrn = (await db.memory.findUniqueOrThrow({ where: { id: own! } })).urn;
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', ownUrn));
    expect(await W.stateNoteUrn(await row(ada.id), {}, ctx(adminId))).toBe(emitNodeUrnV2(ownUrn, 'state'));
    expect((await db.node.findUniqueOrThrow({ where: { id: note.id } })).deletedAt).toBeNull();
  });

  // Re-gate (issuecomment-8125191678) item 3: find-or-create at bind and handoff only, never on a read.
  it('13. reading memoryId, stateNoteUrn, continuity or {{worker.memory}} creates nothing and answers null or the unfilled token', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    const before = await memoryCount();
    const r = await row(ada.id);
    expect(await W.memoryId(r, {}, ctx(adminId))).toBeNull();
    expect(await W.stateNoteUrn(r, {}, ctx(adminId))).toBeNull();
    expect((await W.continuity(r, {}, ctx(adminId))).handoff).toBeNull();
    expect((await workerPlatformValues(ctx(adminId), r, null, 'engineer', null))['worker.memory']).toBe(WORKER_MEMORY_UNSET);
    expect(await memoryCount()).toBe(before);
  });

  it('14. two main-Agent Workers binding at once into an App with no shared memory leave exactly one, and no memory of their own', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    const bea = await cast('Bea');
    const before = await memoryCount();
    const [sa, sb] = await Promise.all([start(ada.id), start(bea.id)]);
    expect(await memoryCount()).toBe(before + 1);
    const shared = await db.memory.findUniqueOrThrow({ where: { appId_sharedMemoryOfAgentId: { appId, sharedMemoryOfAgentId: mainAgentId } } });
    for (const [w, s] of [[ada, sa], [bea, sb]] as const) {
      expect((await row(w.id)).memoryId).toBeNull();
      expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', shared.urn));
    }
  });

  // Re-gate item 2(b): the old CLI reads `state` at the memory's root; the server must never write one there.
  it('15. the server writes no main-Agent Worker a root `state` in the shared memory', async () => {
    const ada = await cast('Ada');
    // Seeded nodes of the App's own (and of another Worker) are not the server's writes and must not move the counts.
    await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: 'notes:seeded', name: 'seed', content: 'seed' } });
    const outside = () => db.node.count({ where: { memoryId: sharedId, deletedAt: null, NOT: { loc: { startsWith: `workers:${ada.id}:` } } } });
    const outsideBefore = await outside();
    const s = await start(ada.id);
    await end(s.id, 'ada handoff');
    expect(await db.node.count({ where: { memoryId: sharedId, loc: 'state' } })).toBe(0);
    // The positive write: the handoff landed, under the Worker's own prefix.
    expect(await db.node.count({ where: { memoryId: sharedId, loc: { startsWith: `workers:${ada.id}:handoffs:` } } })).toBeGreaterThan(0);
    expect(await outside()).toBe(outsideBefore);
  });

  it('16. a main-Agent Worker of an uninstalled App is refused APP_UNINSTALLED at bind, and nothing is created', async () => {
    const ada = await cast('Ada');
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    const before = await memoryCount();
    await expect(start(ada.id)).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
    expect(await memoryCount()).toBe(before);
    expect((await row(ada.id)).memoryId).toBeNull();
  });

  // SECURITY N1: the tenant check is the one guard that keeps another owner's `class = 'app'` row from becoming a workspace.
  it('17. a shared-memory row moved under another organization is no Worker\'s workspace', async () => {
    const ada = await cast('Ada');
    const other = await db.organization.create({ data: { id: generateId(), name: 'w8-other', urn: `w8-other-${Date.now()}-${Math.floor(Math.random() * 100_000)}.com` } });
    await db.memory.update({ where: { id: sharedId }, data: { organizationId: other.id } });
    const r = await row(ada.id);
    expect(await W.memoryId(r, {}, ctx(adminId))).toBeNull();
    expect(await W.stateNoteUrn(r, {}, ctx(adminId))).toBeNull();
  });

  // #9080 pins (the deferred P3s of #8962).
  it('18. an App-key bind (no user) of a main-Agent Worker with no shared memory makes it, and no memory of its own', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    const appKey = { workerCredential: null, db, appId, roles: ['READER'] } as unknown as Context;
    const s = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', workerRef: ada.id } }, appKey);
    const shared = await db.memory.findUniqueOrThrow({ where: { appId_sharedMemoryOfAgentId: { appId, sharedMemoryOfAgentId: mainAgentId } } });
    expect((await row(ada.id)).memoryId).toBeNull();
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', shared.urn));
  });

  it('19. the bind step for a main-Agent Worker of an uninstalled App returns and makes nothing', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    const before = await memoryCount();
    await expect(ensureWorkerMemoryForBind(ctx(adminId), ada.id)).resolves.toBeUndefined();
    expect(await memoryCount()).toBe(before);
  });

  it('20. a Worker with a memory of its own never uses the shared workspace, whatever its Agent', async () => {
    const ada = await cast('Ada');
    const r = await row(ada.id);
    expect(await usesSharedWorkspace(db, r)).toBe(true);
    expect(await usesSharedWorkspace(db, { ...r, memoryId: sharedId })).toBe(false);
  });

  it('17b. a bind never writes into another tenant\'s shared row: it gets no node and no Worker is pointed at it', async () => {
    const ada = await cast('Ada');
    const other = await db.organization.create({ data: { id: generateId(), name: 'w8-other-b', urn: `w8-other-b-${Date.now()}-${Math.floor(Math.random() * 100_000)}.com` } });
    // The admin is a member there. Without the tenant check the bind would start, and the access layer's write gate (Forbidden) would then
    // refuse the handoff: two guards, so this pin holds the outcome. The check itself is held by pins 17, 17b and 21e (each goes red without it).
    await db.orgMember.create({ data: { id: generateId(), organizationId: other.id, userId: adminId, role: 'ADMIN' } });
    await db.memory.update({ where: { id: sharedId }, data: { organizationId: other.id } });
    const nodes = () => db.node.count({ where: { memoryId: sharedId } });
    const before = await nodes();
    // The bind is refused, so no session starts and nothing is written into the foreign row.
    await expect(start(ada.id)).rejects.toMatchObject({ extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' } });
    expect(await nodes()).toBe(before);
    expect((await row(ada.id)).memoryId).toBeNull();
    expect((await db.memory.findUniqueOrThrow({ where: { id: sharedId } })).organizationId).toBe(other.id);
  });

  it('12b. an App whose mainAgentId is null leaves a former main-Agent Worker with its own memory at its next bind', async () => {
    const ada = await cast('Ada');
    await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
    expect(await W.memoryId(await row(ada.id), {}, ctx(adminId))).toBeNull();
    const s = await start(ada.id);
    const own = (await row(ada.id)).memoryId;
    expect(own).not.toBeNull();
    expect(own).not.toBe(sharedId);
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', (await db.memory.findUniqueOrThrow({ where: { id: own! } })).urn));
  });

  it('21. a soft-deleted shared row is no workspace to read; a bind restores that same row and uses it', async () => {
    const ada = await cast('Ada');
    await db.memory.update({ where: { id: sharedId }, data: { deletedAt: new Date() } });
    expect(await W.memoryId(await row(ada.id), {}, ctx(adminId))).toBeNull();
    // find-or-create restores the tombstoned pairing (the unique key spans soft-deleted rows): no second row, no own memory.
    const before = await db.memory.count({ where: { appId, sharedMemoryOfAgentId: mainAgentId } });
    const s = await start(ada.id);
    expect(await db.memory.count({ where: { appId, sharedMemoryOfAgentId: mainAgentId } })).toBe(before);
    expect((await db.memory.findUniqueOrThrow({ where: { id: sharedId } })).deletedAt).toBeNull();
    expect((await row(ada.id)).memoryId).toBeNull();
    expect(await recorded(s.id)).toBe(emitEntityUrnV2('memory', sharedUrn));
  });

  it('21c. a main-Agent Worker whose shared memory cannot be made is refused with the shared-memory wording', async () => {
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    await db.app.update({ where: { id: appId }, data: { uninstalledAt: new Date() } });
    await expect(ensureWorkerWorkspace(ctx(adminId), ada.id)).rejects.toMatchObject({
      message: expect.stringContaining('shared memory'),
      extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' },
    });
  });

  it('21b. a Worker of another Agent whose memory cannot be made is refused with the plain wording, not the shared one', async () => {
    const bob = await cast('Bob', otherAgentId);
    await db.worker.update({ where: { id: bob.id }, data: { memoryId: null } });
    vi.spyOn(db, '$transaction').mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refused = await start(bob.id).then(() => null, (e: any) => e);
    expect(refused?.extensions?.code).toBe('WORKER_MEMORY_UNAVAILABLE');
    expect(refused.message).not.toContain('shared memory');
    expect(refused.message).toContain('no working memory');
  });

  it('21d. ensureWorkerWorkspace for a Worker that does not exist is refused with the plain wording', async () => {
    await expect(ensureWorkerWorkspace(ctx(adminId), generateId())).rejects.toMatchObject({
      message: expect.stringContaining('no working memory'),
      extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' },
    });
    await expect(ensureWorkerWorkspace(ctx(adminId), generateId())).rejects.toMatchObject({ message: expect.not.stringContaining('shared memory') });
  });

  it('21e. a main-Agent Worker whose shared row belongs to another tenant is refused with the shared-memory wording', async () => {
    const ada = await cast('Ada');
    const other = await db.organization.create({ data: { id: generateId(), name: 'w8-other-e', urn: `w8-other-e-${Date.now()}-${Math.floor(Math.random() * 100_000)}.com` } });
    await db.memory.update({ where: { id: sharedId }, data: { organizationId: other.id } });
    await expect(ensureWorkerWorkspace(ctx(adminId), ada.id)).rejects.toMatchObject({
      message: expect.stringContaining('shared memory'),
      extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' },
    });
  });

  it('21f. serveBindInTransaction, called directly in a transaction with the memory missing, names the shared memory only for a main-Agent Worker', async () => {
    const serve = (w: { id: string; agentId: string }) => db.$transaction((tx) =>
      serveBindInTransaction(tx, ctx(adminId), { sessionId: generateId(), workerId: w.id, appId, agentId: w.agentId, llmModel: null }));
    await db.memory.delete({ where: { id: sharedId } });
    const ada = await cast('Ada');
    await expect(serve({ id: ada.id, agentId: mainAgentId })).rejects.toMatchObject({
      message: expect.stringContaining('shared memory'),
      extensions: { code: 'WORKER_MEMORY_UNAVAILABLE' },
    });
    const bob = await cast('Bob', otherAgentId);
    await db.worker.update({ where: { id: bob.id }, data: { memoryId: null } });
    const refused = await serve({ id: bob.id, agentId: otherAgentId }).then(() => null, (e: any) => e);
    expect(refused?.extensions?.code).toBe('WORKER_MEMORY_UNAVAILABLE');
    expect(refused.message).toContain('no working memory');
    expect(refused.message).not.toContain('shared memory');
  });

  it('23. liveSharedMemoryOf: a shared row owned by another person than the App\'s owner is no workspace (a person-owned App)', async () => {
    const [ownerA, ownerB] = [await user('own-a'), await user('own-b')];
    const personApp = await db.app.create({ data: { id: generateId(), name: 'w8 person app', urn: `w8-person-${generateId().toLowerCase()}:app`, ownerUserId: ownerA } });
    const agent = await db.agent.create({ data: { id: generateId(), ownerUserId: ownerA, name: 'Mine', urn: `w8own${generateId().toLowerCase()}:agent`, visibility: 'ORGANIZATION' } as never });
    const mem = (ownerUserId: string) => db.memory.create({
      data: { id: generateId(), ownerUserId, urn: `w8own-${generateId().toLowerCase()}:shared`, name: 'shared', class: 'app', visibility: null, appId: personApp.id, userId: null, sharedMemoryOfAgentId: agent.id },
    });
    const foreign = await mem(ownerB);
    expect(await liveSharedMemoryOf(db, personApp.id, agent.id)).toBeNull();
    // Control: the same row owned by the App's owner is the workspace.
    await db.memory.update({ where: { id: foreign.id }, data: { ownerUserId: ownerA } });
    expect(await liveSharedMemoryOf(db, personApp.id, agent.id)).toBe(foreign.id);
  });

  it('22. a Worker id with `_` reads only its own notes: the prefix is literal, never a pattern', async () => {
    const mk = (id: string, name: string) => db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId, agentId: mainAgentId, name, slug: name.toLowerCase(), runBy: 'PLATFORM' },
    });
    const odd = await mk('w_a', 'Odd');
    const lookalike = await mk('wxa', 'Lookalike');
    // The lookalike's note is the newer one, so a pattern prefix that reached it would be the one `continuity` picks.
    for (const [w, n] of [[odd, 1], [lookalike, 9]] as const) {
      await db.node.create({ data: { id: generateId(), memoryId: sharedId, loc: `workers:${w.id}:handoffs:${n}`, name: 'h', content: `note of ${w.id}` } });
    }
    const c = await W.continuity(await row(odd.id), {}, ctx(adminId));
    expect(c.handoff?.content).toBe('note of w_a');
    expect(await W.stateNoteUrn(await row(odd.id), {}, ctx(adminId))).toBe(emitNodeUrnV2(sharedUrn, 'workers:w_a:state'));
  });
});
