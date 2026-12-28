/**
 * amalit-server#9023 (item 1 of #8985; refs #8896, #8905, #8906): the context-reset checkpoint writer
 * (`registerContextResetRecovery`, `contextReset.ts`) writes `sheds:auto-<stamp>` in the worker's own working memory. It
 * took the per-worker lock and the availability row (the #2162 order) and no address key, so it joined a subtree a
 * recursive delete of `sheds` had already read: the delete holds the root's address key (`lockNodeForDelete`) from before
 * its scope read to its commit, and judges only the rows it read (#8896, #8905). The checkpoint committed while the delete
 * waited, and stayed live under the deleted root: a recovery node whose parent chain was gone.
 *
 * The writer now takes the address keys of its loc's strict ancestors (`acquireLockSet(ancestorLocs(loc))`, the same keys
 * `lockAncestorsForCreate` takes) before it writes, so it serializes with every door that holds one of them: a delete, a
 * move, a restore, a create under `sheds`.
 *
 * WHERE in the writer's order: after the per-worker lock and the worker row (which names the memory), and BEFORE the
 * memory row's FOR SHARE, the availability row and the reset row. Two doors take an address key and then the memory row
 * exclusively: the move (`moveNodeSubtree`: its keys, then `memories FOR NO KEY UPDATE`) and the recursive delete of a
 * memory's root page (its key, then the #5640 capture trigger's `UPDATE memories`). A writer that held the memory's
 * FOR SHARE while it waited for the key would close a cycle with either; the pins below stage both.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { db } from '../../shared/integrations/db/client.js';
import { backendPid, lockWaitersBehind, waitForLockWaitersBlockedBy } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { acquireLockSet } from '../../modules/core/lib/nodeSubtreeLock.js';
import { ctx, M, PROC, setUpResetFixture, type ResetFixture } from '../../modules/team/test/contextResetFixture.js';
import { createTestableMcpServer } from '../mcp/server.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let f: ResetFixture;
let observer: pg.Client;
beforeEach(async () => {
  f = await setUpResetFixture();
  observer = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await observer.connect();
});
afterEach(async () => { await observer.end().catch(() => undefined); });

type Reset = { resetId: string; taskId: string };
async function claimed(): Promise<Reset> {
  const s = await f.collectedReset();
  await f.step('claimContextReset', { resetId: s.resetId, epoch: 0, process: PROC });
  return s;
}
/** The checkpoint writer through its GraphQL door, with the host key. */
const writeCheckpoint = (s: Reset) => f.step('registerContextResetRecovery', {
  resetId: s.resetId, epoch: 1, sessionId: f.session.id, taskId: s.taskId, checkpoint: { title: 'Recovery', content: 'handoff' },
});

const memoryUrn = async () => (await db.memory.findUniqueOrThrow({ where: { id: f.kitMemory.id }, select: { urn: true } })).urn;
const node = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: f.kitMemory.id, loc, name: loc, content: loc }, select: { id: true } });
/** `sheds` and one descendant, the subtree a recursive delete of `sheds` reads. */
async function seedSheds(): Promise<Record<string, string>> {
  return { sheds: (await node('sheds')).id, 'sheds:x': (await node('sheds:x')).id };
}

type Door = 'graphql' | 'mcp';
const deleteSheds = async (door: Door, hard: boolean, id: string): Promise<string> => {
  try {
    if (door === 'graphql') {
      await M.deleteNode({}, { nodeRef: id, recursive: true, hard }, ctx(f.manager.id));
      return 'deleted';
    }
    const text = await createTestableMcpServer({ workerCredential: null, userId: f.manager.id, roles: ['READER'], clientId: `user:${f.manager.id}` })
      .callToolText('amalit_delete_node', { urn: emitNodeUrnV2(await memoryUrn(), 'sheds'), recursive: true, hard });
    return /^(Soft|Hard)-deleted /.test(text) ? 'deleted' : `refused: ${text}`;
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};

/** A row's state: gone, deleted (a tombstone) or live. */
const state = async (id: string) => {
  const row = await db.node.findUnique({ where: { id }, select: { deletedAt: true } });
  return !row ? 'gone' : row.deletedAt ? 'deleted' : 'live';
};
const checkpointRows = () => db.node.findMany({ where: { memoryId: f.kitMemory.id, loc: { startsWith: 'sheds:auto-' } }, select: { id: true, deletedAt: true } });

const deadlocks = async () => {
  await observer.query('SELECT pg_stat_clear_snapshot()');
  return Number((await observer.query('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()')).rows[0].deadlocks);
};

/** A transaction on its own connection that takes `lock`, reports its backend, and holds until released. */
function holder(lock: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: (pid: number) => void;
  const pid = new Promise<number>((r) => { held = r; });
  const done = db.$transaction(async (tx) => {
    await lock(tx);
    held(await backendPid(tx));
    await gate;
  }, { timeout: 60_000 });
  return { pid, release, done };
}

/** Which comes first: `p` committing or failing (named), or a backend waiting behind `blockerPid`. */
async function settlesOrWaitsBehind(p: Promise<unknown>, blockerPid: number): Promise<string> {
  let stop = false;
  const settled = p.then(() => 'committed', (e) => `failed: ${(e as Error).message}`);
  const waiting = (async () => {
    for (;;) {
      if (stop) return 'settled';
      if ((await lockWaitersBehind(db, blockerPid)).size >= 1) return 'waiting' as const;
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  try { return await Promise.race([settled, waiting]); } finally { stop = true; }
}

describe('#9023: the checkpoint writer waits for a recursive delete of `sheds` that has read its scope', () => {
  for (const door of ['graphql', 'mcp'] as const) {
    for (const hard of [false, true]) {
      it(`${door} ${hard ? 'hard' : 'soft'}: the writer does not commit while the delete holds the root's key, and writes after it`, async () => {
        const s = await claimed();
        const ids = await seedSheds();
        // B holds a descendant's row: the delete takes its keys, reads the subtree, and waits here (E004's step 1-2).
        const b = holder((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids['sheds:x']} FOR UPDATE`);
        const bPid = await b.pid;
        const a = deleteSheds(door, hard, ids.sheds);
        let w: Promise<any> | undefined;
        try {
          await waitForLockWaitersBlockedBy(db, bPid);
          const [aPid] = [...(await lockWaitersBehind(db, bPid)).keys()];
          // Step 3: the writer runs now. On main it found the address free and committed; it must wait behind A instead.
          w = writeCheckpoint(s);
          expect(await settlesOrWaitsBehind(w, aPid!)).toBe('waiting');
          b.release();
          await b.done;
          expect(await a).toBe('deleted');
          const out = await w;
          expect(out).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
          for (const id of Object.values(ids)) expect(await state(id)).toBe(hard ? 'gone' : 'deleted');
          // The checkpoint is a new row written after the delete (the tolerated create-after-delete), not one it read.
          expect(await state(out.reset.recoveryRef.checkpointNodeId)).toBe('live');
        } finally {
          b.release();
          await b.done.catch(() => undefined);
          await a.catch(() => undefined);
          await w?.catch(() => undefined);
        }
      });
    }
  }

  it('the delete that runs after a writer holding the key judges the checkpoint with the rest of the subtree', async () => {
    const s = await claimed();
    const ids = await seedSheds();
    // Park the writer after its address key: hold the reset row, which it takes last before the write.
    const c = holder((tx) => tx.$queryRaw`SELECT id FROM context_resets WHERE id = ${s.resetId} FOR UPDATE`);
    const cPid = await c.pid;
    const w = writeCheckpoint(s);
    let a: Promise<string> | undefined;
    try {
      await waitForLockWaitersBlockedBy(db, cPid);
      const [wPid] = [...(await lockWaitersBehind(db, cPid)).keys()];
      a = deleteSheds('graphql', true, ids.sheds);
      expect(await settlesOrWaitsBehind(a, wPid!)).toBe('waiting');
      c.release();
      await c.done;
      expect(await w).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
      const answer = await a;
      const [cp] = await checkpointRows();
      // One winner, and no live checkpoint under a root the delete removed: either it removed the checkpoint with the
      // subtree it read, or it refused and left all of it.
      if (answer === 'deleted') {
        expect(cp).toBeUndefined();
        for (const id of Object.values(ids)) expect(await state(id)).toBe('gone');
      } else {
        expect(cp?.deletedAt).toBeNull();
        for (const id of Object.values(ids)) expect(await state(id)).toBe('live');
      }
    } finally {
      c.release();
      await c.done.catch(() => undefined);
      await w.catch(() => undefined);
      await a?.catch(() => undefined);
    }
  });
});

describe('#9023: the writer\'s lock order', () => {
  it('takes the per-worker lock and the worker row, then the address key, then the memory, availability and reset rows', async () => {
    const s = await claimed();
    const urnKey = { memoryId: f.kitMemory.id, loc: 'sheds' };
    const k = holder((tx) => acquireLockSet(tx, [urnKey]));
    const kPid = await k.pid;
    const w = writeCheckpoint(s);
    try {
      expect(await settlesOrWaitsBehind(w, kPid)).toBe('waiting');
      // Probe each lock from a third connection without waiting: 55P03 / false means the writer holds it already.
      const probe = async (sql: string): Promise<'held' | 'free'> => {
        const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await c.connect();
        try {
          await c.query('BEGIN');
          const r = await c.query(sql);
          const v = r.rows[0] ? Object.values(r.rows[0])[0] : undefined;
          return v === false ? 'held' : 'free';
        } catch (e) {
          if ((e as { code?: string }).code === '55P03') return 'held';
          throw e;
        } finally {
          await c.query('ROLLBACK').catch(() => undefined);
          await c.end();
        }
      };
      expect(await probe(`SELECT pg_try_advisory_xact_lock(hashtext('agent-task-matcher:worker'), hashtext('${f.kit.id}'))`)).toBe('held');
      expect(await probe(`SELECT id FROM workers WHERE id = '${f.kit.id}' FOR UPDATE NOWAIT`)).toBe('held');
      expect(await probe(`SELECT id FROM memories WHERE id = '${f.kitMemory.id}' FOR UPDATE NOWAIT`)).toBe('free');
      expect(await probe(`SELECT worker_id FROM worker_availability WHERE worker_id = '${f.kit.id}' FOR UPDATE NOWAIT`)).toBe('free');
      expect(await probe(`SELECT id FROM context_resets WHERE id = '${s.resetId}' FOR UPDATE NOWAIT`)).toBe('free');
    } finally {
      k.release();
      await k.done.catch(() => undefined);
    }
    expect(await w).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
  });

  it('a move that holds the key and waits for the memory row finishes with a writer waiting for that key', async () => {
    const s = await claimed();
    const mover = await node('elsewhere');
    const before = await deadlocks();
    // Hold the memory row shared: the move takes its address keys, then waits here for FOR NO KEY UPDATE.
    const m = holder((tx) => tx.$queryRaw`SELECT id FROM memories WHERE id = ${f.kitMemory.id} FOR SHARE`);
    const mPid = await m.pid;
    const move = M.moveNode({}, { sourceRef: mover.id, targetUrn: emitNodeUrnV2(await memoryUrn(), 'sheds:moved') }, ctx(f.manager.id));
    let w: Promise<any> | undefined;
    try {
      await waitForLockWaitersBlockedBy(db, mPid);
      const [movePid] = [...(await lockWaitersBehind(db, mPid)).keys()];
      w = writeCheckpoint(s);
      expect(await settlesOrWaitsBehind(w, movePid!)).toBe('waiting');
      m.release();
      await m.done;
      await expect(move).resolves.toMatchObject({ loc: 'sheds:moved' });
      expect(await w).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
      expect(await deadlocks()).toBe(before);
    } finally {
      m.release();
      await m.done.catch(() => undefined);
      await move.catch(() => undefined);
      await w?.catch(() => undefined);
    }
  });

  it('a recursive delete of the memory\'s root page at `sheds` (its trigger updates the memory row) finishes with the writer', async () => {
    // The #5640 capture trigger runs when the memory's root page (its slug loc) is deleted: name the memory `…:sheds`.
    const org = await db.organization.findUniqueOrThrow({ where: { id: f.orgId }, select: { urn: true } });
    await db.memory.update({ where: { id: f.kitMemory.id }, data: { urn: `${org.urn}:sheds` } });
    const s = await claimed();
    const ids = await seedSheds();
    const before = await deadlocks();
    const b = holder((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids['sheds:x']} FOR UPDATE`);
    const bPid = await b.pid;
    const a = deleteSheds('graphql', false, ids.sheds);
    let w: Promise<any> | undefined;
    try {
      await waitForLockWaitersBlockedBy(db, bPid);
      const [aPid] = [...(await lockWaitersBehind(db, bPid)).keys()];
      w = writeCheckpoint(s);
      expect(await settlesOrWaitsBehind(w, aPid!)).toBe('waiting');
      b.release();
      await b.done;
      expect(await a).toBe('deleted');
      expect(await w).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
      expect((await db.memory.findUniqueOrThrow({ where: { id: f.kitMemory.id } })).rootPageRemovedAt).not.toBeNull();
      expect(await deadlocks()).toBe(before);
    } finally {
      b.release();
      await b.done.catch(() => undefined);
      await a.catch(() => undefined);
      await w?.catch(() => undefined);
    }
  });
});

describe('#9023: deadlock probe, 16 rounds each way (as #8920)', () => {
  for (const first of ['delete', 'writer'] as const) {
    it(`${first}-first: both finish, no deadlock, one winner`, async () => {
      const before = await deadlocks();
      for (let round = 0; round < 16; round++) {
        // A fresh reset and subtree each round; the last round's rows go first.
        await db.node.deleteMany({ where: { memoryId: f.kitMemory.id, loc: { startsWith: 'sheds' } } });
        await db.contextReset.updateMany({ where: { workerId: f.kit.id, endedAt: null }, data: { phase: 'failed', reason: 'CANCELLED_BY_CLEAR', endedAt: new Date() } });
        await db.workerAvailability.deleteMany({ where: { workerId: f.kit.id } });
        const s = await claimed();
        const ids = await seedSheds();
        const door: Door = round % 2 ? 'mcp' : 'graphql';
        const [answer, out] = first === 'delete'
          ? await (async () => { const a = deleteSheds(door, true, ids.sheds); const w = writeCheckpoint(s); return Promise.all([a, w]); })()
          : await (async () => { const w = writeCheckpoint(s); const a = deleteSheds(door, true, ids.sheds); return Promise.all([a, w]); })();
        expect(out, `round ${round}`).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
        const cp = await state(out.reset.recoveryRef.checkpointNodeId);
        if (answer === 'deleted') {
          // Either the delete read the checkpoint and removed it, or the checkpoint was written after the delete.
          for (const id of Object.values(ids)) expect(await state(id), `round ${round}`).toBe('gone');
          expect(['gone', 'live'], `round ${round}`).toContain(cp);
        } else {
          expect(answer, `round ${round}`).toMatch(/refused/);
          expect(cp, `round ${round}`).toBe('live');
        }
      }
      expect(await deadlocks()).toBe(before);
    }, 120_000);
  }
});


/**
 * #8882 met #9023 (Ruth's merge-order note on #9045): a main-Agent Worker with no memory of its own writes its checkpoint
 * under `workers:<id>:sheds` in the App's shared memory, so the writer's keys are that loc's ancestors IN the shared
 * memory. Keys taken on the bare `sheds`, or in another memory, would let it join a delete of the Worker's `sheds` again.
 */
describe('#9023 with #8882: a main-Agent Worker\'s checkpoint takes its keys in the App\'s shared memory', () => {
  let sharedId: string;
  let shedsLoc: string;
  beforeEach(async () => {
    // As checkpointMainAgent8882.test.ts: the installed Agent becomes the App's main Agent and Kit loses its own memory.
    await db.appAgent.create({ data: { appId: f.app.id, agentId: f.agentId } });
    const org = await db.organization.findUniqueOrThrow({ where: { id: f.orgId } });
    sharedId = (await db.memory.create({
      data: { id: generateId(), organizationId: f.orgId, appId: f.app.id, urn: `${org.urn}:team-shared-9023`, name: 'shared', class: 'app', sharedMemoryOfAgentId: f.agentId },
    })).id;
    await db.worker.update({ where: { id: f.kit.id }, data: { memoryId: null } });
    shedsLoc = `workers:${f.kit.id}:sheds`;
  });
  const sharedNode = (loc: string) => db.node.create({ data: { id: generateId(), memoryId: sharedId, loc, name: loc, content: loc }, select: { id: true } });

  it('waits behind a holder of `workers:<id>:sheds` in the shared memory, with the shared memory row still free', async () => {
    const s = await claimed();
    const k = holder((tx) => acquireLockSet(tx, [{ memoryId: sharedId, loc: shedsLoc }]));
    const kPid = await k.pid;
    const w = writeCheckpoint(s);
    try {
      expect(await settlesOrWaitsBehind(w, kPid)).toBe('waiting');
      const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT id FROM memories WHERE id = '${sharedId}' FOR UPDATE NOWAIT`);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    } finally {
      k.release();
      await k.done.catch(() => undefined);
    }
    const out = await w;
    expect(out).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
    const row = await db.node.findUniqueOrThrow({ where: { id: out.reset.recoveryRef.checkpointNodeId }, select: { memoryId: true, loc: true } });
    expect(row.memoryId).toBe(sharedId);
    expect(row.loc.startsWith(`${shedsLoc}:auto-`)).toBe(true);
  });

  for (const hard of [false, true]) {
    it(`graphql ${hard ? 'hard' : 'soft'}: the writer waits for a recursive delete of the Worker's sheds that has read its scope`, async () => {
      const s = await claimed();
      const ids = { sheds: (await sharedNode(shedsLoc)).id, x: (await sharedNode(`${shedsLoc}:x`)).id };
      const b = holder((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${ids.x} FOR UPDATE`);
      const bPid = await b.pid;
      const a = deleteSheds('graphql', hard, ids.sheds);
      let w: Promise<any> | undefined;
      try {
        await waitForLockWaitersBlockedBy(db, bPid);
        const [aPid] = [...(await lockWaitersBehind(db, bPid)).keys()];
        w = writeCheckpoint(s);
        expect(await settlesOrWaitsBehind(w, aPid!)).toBe('waiting');
        b.release();
        await b.done;
        expect(await a).toBe('deleted');
        const out = await w;
        expect(out).toMatchObject({ refused: null, reset: { phase: 'checkpointed' } });
        for (const id of Object.values(ids)) expect(await state(id)).toBe(hard ? 'gone' : 'deleted');
        expect(await state(out.reset.recoveryRef.checkpointNodeId)).toBe('live');
      } finally {
        b.release();
        await b.done.catch(() => undefined);
        await a.catch(() => undefined);
        await w?.catch(() => undefined);
      }
    });
  }
});
