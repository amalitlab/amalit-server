/**
 * #1777 D1777-fence — a node writer takes the memory row BEFORE its first node row (A -> C -> P -> M -> N).
 *
 * Proof shape, per writer, on real callers and separate connections: a holder transaction owns the memory row
 * `FOR UPDATE`, which conflicts with the `FOR SHARE` / `FOR NO KEY UPDATE` every writer takes. The writer starts and
 * must WAIT on that row (a non-granted lock whose blocker is the holder's backend). While it waits, a third connection
 * asks for the writer's first node rows `FOR UPDATE` under a short `lock_timeout`. The writer in the new order holds
 * no node row yet, so the probe is granted at once; in the old order (N, then M) the writer already holds the node
 * row and the probe is refused. A wait alone is not enough: the writer always reaches its row in the end, so the pin
 * looks at what it already HOLDS while it waits. After the holder releases, the writer commits (final state checked).
 *
 * Also: the deadlock-victim mapping (a victim answers the retryable MEMORY_WRITE_CONFLICT, typed on MCP as
 * `[memory_write_conflict]`; the writers that already re-run the transaction re-run it once and succeed with one set
 * of effects).
 */
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../shared/test/lockWait.js';
import { generateId } from '../../shared/lib/id.js';
import { mergeMemoryGraph } from '../../modules/core/controller/operations/mergeMemories.js';
import { createSigningRequestInTransaction, declineSigningRequestInTransaction } from '../../modules/core/lib/signing/requests.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { countRateInMemory } from '../../modules/auth/test/rateMemoryCounting.js';

countRateInMemory(); // #9614: the write's rate charge takes no transaction, as on a running server

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let userId: string;
let orgId: string;
let mem: { id: string };
let other: { id: string };
const ORG = 'fence1777.example';
const mcp = () => createTestableMcpServer({ userId, roles: ['CONTRIBUTOR'], clientId: `user:${userId}` } as AuthContext);
const gql = (): Context => ({ db, userId, roles: ['ADMIN'] } as unknown as Context);
const urn = (loc: string, slug = 'mem') => `hrn:node:${ORG}:${slug}:${loc}`;
const node = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: `c ${loc}`, nodeType: 'note', ...extra } as never });
const mkMemory = (slug: string) =>
  db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG}:${slug}`, name: slug, class: 'knowledge' } });
const settle = async (ms: number) => { const t = Date.now(); while (Date.now() < t + ms) await setImmediate(); };

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'fence1777', urn: ORG } });
  orgId = org.id;
  userId = (await db.user.create({ data: { handle: 'fence1777', email: 'fence1777@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  mem = await mkMemory('mem');
  other = await mkMemory('other');
});
afterEach(() => { vi.restoreAllMocks(); });

/** A transaction that locks a memory row `FOR UPDATE` and holds it until released. */
function holdMemoryRow(memoryIds: string[]) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const self = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    self.pid = pid;
    for (const id of [...memoryIds].sort()) await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
    held();
    await gate;
  }, { timeout: 60_000 });
  return { ready, release, done, self };
}

/** Waits until some backend is blocked BY the holder's backend on a row lock (the memory row). */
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

/** Can a third connection lock these node rows `FOR UPDATE` right now? 'blocked' when the writer already holds one. */
async function nodesFree(ids: string[]): Promise<'free' | 'blocked'> {
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`;
      await tx.$queryRaw`SELECT id FROM nodes WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
    });
    return 'free';
  } catch {
    return 'blocked';
  }
}

const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e) => `ERR:${(e as { extensions?: { code?: string } })?.extensions?.code ?? ''}:${String((e as Error)?.message).slice(0, 160)}`);

/**
 * Runs `start` while a holder owns the memory rows, asserts the writer waits on the holder and holds none of `rowIds`,
 * releases, and returns what the writer answered.
 */
async function pinMemoryBeforeNodes(memoryIds: string[], rowIds: () => Promise<string[]> | string[], start: () => Promise<unknown>) {
  const h = holdMemoryRow(memoryIds);
  await h.ready;
  const writer = outcome(start());
  try {
    const waiting = await waitingOnHolder(h.self.pid);
    if (!waiting) console.log('NOT WAITING:', await Promise.race([writer, settle(500).then(() => 'still running')]));
    expect(waiting).toBe(true);
    expect(await nodesFree(await rowIds())).toBe('free');
  } finally {
    h.release();
    await h.done;
  }
  return writer;
}

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });
describe('memory row before node rows (#1777 D1777-fence)', () => {
  it('amalit_update_node (no removeEdges)', async () => {
    const a = await node(mem.id, 'a');
    const answer = await pinMemoryBeforeNodes([mem.id], () => [a.id], () => mcp().callToolText('amalit_update_node', { urn: urn('a'), content: 'changed', reason: 'fence' }));
    expect(answer).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('changed');
  });

  it('amalit_create_node over a tombstone', async () => {
    const t = await node(mem.id, 'tomb', { deletedAt: new Date() });
    const answer = await pinMemoryBeforeNodes([mem.id], () => [t.id], () => mcp().callToolText('amalit_create_node', { urn: urn('tomb'), name: 'tomb', content: 'revived' }));
    expect(answer).toBe('ok');
    expect(await db.node.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ content: 'revived', deletedAt: null });
  });

  it('amalit_create_parent_node (an existing section)', async () => {
    const s = await node(mem.id, 'sec');
    const answer = await pinMemoryBeforeNodes([mem.id], () => [s.id], () => mcp().callToolText('amalit_create_parent_node', { urn: urn('sec'), name: 'Section', description: 'again' }));
    expect(answer).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: s.id } })).description).toBe('again');
  });

  it('amalit_move_node, same-slot rename', async () => {
    const a = await node(mem.id, 'a', { name: 'old name' });
    const answer = await pinMemoryBeforeNodes([mem.id], () => [a.id], () => mcp().callToolText('amalit_move_node', { urn: urn('a'), targetUrn: urn('a'), renameToLeaf: true }));
    expect(answer).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).name).toBe('a');
  });

  it('amalit_move_node, subtree move across memories (both memory rows, then the subtree)', async () => {
    const a = await node(mem.id, 'a');
    const b = await node(mem.id, 'a:b');
    const answer = await pinMemoryBeforeNodes([mem.id, other.id], () => [a.id, b.id], () => mcp().callToolText('amalit_move_node', { urn: urn('a'), targetUrn: urn('moved', 'other') }));
    expect(answer).toBe('ok');
    expect(await db.node.findMany({ where: { id: { in: [a.id, b.id] } }, select: { memoryId: true } })).toEqual([{ memoryId: other.id }, { memoryId: other.id }]);
  });

  it('mergeMemories, relocate batch (no target counterpart)', async () => {
    const a = await node(mem.id, 'only-in-source');
    const answer = await pinMemoryBeforeNodes([mem.id, other.id], () => [a.id], () => M.mergeMemories(null, { input: { source: mem.id, target: other.id } }, gql()));
    expect(answer).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).memoryId).toBe(other.id);
  });

  it('mergeMemories, fold batch (a colliding loc)', async () => {
    const s = await node(mem.id, 'same', { content: 'from source' });
    const t = await node(other.id, 'same', { content: 'in target' });
    const answer = await pinMemoryBeforeNodes([mem.id, other.id], () => [s.id, t.id], () => M.mergeMemories(null, { input: { source: mem.id, target: other.id } }, gql()));
    expect(answer).toBe('ok');
    expect(await db.node.count({ where: { memoryId: other.id, loc: 'same', deletedAt: null } })).toBe(1);
  });

  it('extractParentNodeToMemory, move: true', async () => {
    const p = await node(mem.id, 'p');
    const c = await node(mem.id, 'p:c');
    await node(mem.id, 'stays');
    const answer = await pinMemoryBeforeNodes([mem.id], () => [p.id, c.id], () => M.extractParentNodeToMemory({}, { parentRef: p.id, targetUrn: `hrn:mem:${ORG}:extracted-move`, move: true }, gql()));
    expect(answer).toBe('ok');
    expect(await db.node.count({ where: { id: { in: [p.id, c.id] }, deletedAt: null, memoryId: mem.id } })).toBe(0);
  });

  it('extractParentNodeToMemory, move: false with a stamped source takes the source memory row first', async () => {
    const p = await node(mem.id, 'p', { authorshipKind: 'HUMAN', authoredByHuman: userId, authoredAt: new Date() });
    const answer = await pinMemoryBeforeNodes([mem.id], () => [p.id], () => M.extractParentNodeToMemory({}, { parentRef: p.id, targetUrn: `hrn:mem:${ORG}:copied-stamped`, move: false }, gql()));
    expect(answer).toBe('ok');
    expect(await db.node.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ memoryId: mem.id, deletedAt: null });
  });

  it('extractParentNodeToMemory, move: false with no stamped source takes no memory row (control)', async () => {
    const p = await node(mem.id, 'p');
    const h = holdMemoryRow([mem.id]);
    await h.ready;
    let answer: string;
    try {
      answer = await outcome(M.extractParentNodeToMemory({}, { parentRef: p.id, targetUrn: `hrn:mem:${ORG}:plain-copy`, move: false }, gql()));
    } finally {
      h.release();
      await h.done;
    }
    expect(answer).toBe('ok'); // finished while the holder still owned the source row
  });

  it('control: with no holder, the writer is not slowed', async () => {
    const a = await node(mem.id, 'a');
    expect(await outcome(mcp().callToolText('amalit_update_node', { urn: urn('a'), content: 'free', reason: 'fence' }))).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('free');
  });
});

/** A 40P01 as Prisma reports a raw statement's deadlock. */
const deadlock = () => new Prisma.PrismaClientKnownRequestError('deadlock detected', { code: 'P2010', clientVersion: 'test', meta: { code: '40P01' } });
/**
 * Fails the next `n` interactive transactions with a deadlock (or all of them when `n` is Infinity), then passes through. The
 * body RUNS first and the transaction then aborts, so a failed attempt's effects are real and the rollback is what the pin sees.
 */
function victim(n: number) {
  const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
  let left = n;
  vi.spyOn(db, '$transaction').mockImplementation(((...a: unknown[]) => {
    if (typeof a[0] === 'function' && left > 0) {
      left--;
      const body = a[0] as (tx: Prisma.TransactionClient) => Promise<unknown>;
      return real(async (tx: Prisma.TransactionClient) => { await body(tx); throw deadlock(); }, a[1]);
    }
    return real(...a);
  }) as never);
  return { failed: () => n - left };
}

describe('deadlock victim (#1777 D1777-fence)', () => {
  it('amalit_create_node: one deadlock is re-run and succeeds with one set of effects', async () => {
    const v = victim(1);
    const text = await mcp().callToolText('amalit_create_node', { urn: urn('fresh'), name: 'fresh', content: 'x' });
    expect(v.failed()).toBe(1);
    expect(text).not.toMatch(/memory_write_conflict/);
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'fresh', deletedAt: null } })).toBe(1);
  });

  it('amalit_create_node: a victim on every attempt answers the typed retryable refusal', async () => {
    victim(Infinity);
    const text = await mcp().callToolText('amalit_create_node', { urn: urn('fresh'), name: 'fresh', content: 'x' });
    expect(text).toMatch(/^\[memory_write_conflict\]/);
    expect(await db.node.count({ where: { memoryId: mem.id, loc: 'fresh' } })).toBe(0);
  });

  it('amalit_update_node answers [memory_write_conflict], not an internal error; a stale revision still answers node_write_conflict', async () => {
    const a = await node(mem.id, 'a');
    victim(Infinity);
    expect(await mcp().callToolText('amalit_update_node', { urn: urn('a'), content: 'x', reason: 'r' })).toMatch(/^\[memory_write_conflict\]/);
    vi.restoreAllMocks();
    const stale = await mcp().callToolText('amalit_update_node', { urn: urn('a'), content: 'y', reason: 'r', expectedRevision: 2_000_000 });
    expect(stale).toMatch(/node_write_conflict/);
    expect(stale).not.toMatch(/memory_write_conflict/);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('c a');
  });

  it('amalit_create_parent_node answers [memory_write_conflict]', async () => {
    victim(Infinity);
    expect(await mcp().callToolText('amalit_create_parent_node', { urn: urn('sec'), name: 'S' })).toMatch(/^\[memory_write_conflict\]/);
  });

  it('amalit_move_node: one deadlock is re-run and succeeds; every attempt answers the typed refusal', async () => {
    const a = await node(mem.id, 'a');
    const once = victim(1);
    const text = await mcp().callToolText('amalit_move_node', { urn: urn('a'), targetUrn: urn('b') });
    expect(once.failed()).toBe(1);
    expect(text).not.toMatch(/memory_write_conflict/);
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).loc).toBe('b');
    vi.restoreAllMocks();
    victim(Infinity);
    expect(await mcp().callToolText('amalit_move_node', { urn: urn('b'), targetUrn: urn('c') })).toMatch(/^\[memory_write_conflict\]/);
  });

  it('mergeMemories and extractParentNodeToMemory answer MEMORY_WRITE_CONFLICT', async () => {
    const p = await node(mem.id, 'p');
    await node(mem.id, 'stays');
    victim(Infinity);
    await expect(M.mergeMemories(null, { input: { source: mem.id, target: other.id } }, gql())).rejects.toMatchObject({ extensions: { code: 'MEMORY_WRITE_CONFLICT' } });
    await expect(M.extractParentNodeToMemory({}, { parentRef: p.id, targetUrn: `hrn:mem:${ORG}:extract-victim`, move: true }, gql())).rejects.toMatchObject({ extensions: { code: 'MEMORY_WRITE_CONFLICT' } });
  });
});

describe('amalit_update_node with removeEdges: structure lock before the memory row (#1777 D1777-fence)', () => {
  const edge = async (sourceId: string, targetId: string, name: string) =>
    db.edge.create({ data: { id: generateId(), memoryId: mem.id, sourceId, targetId, name, loc: `${name}:${sourceId.slice(-4)}` } });

  it('waits on the structure lock holding NO memory row: a subtree move holding C can take the row FOR NO KEY UPDATE', async () => {
    const a = await node(mem.id, 'a');
    const b = await node(mem.id, 'b');
    const c = await node(mem.id, 'c');
    const old = await edge(a.id, b.id, 'old');
    let release!: () => void;
    let held!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ready = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'channel-host:' + mem.id}))`;
      held();
      await gate;
    }, { timeout: 60_000 });
    await ready;
    const writer = outcome(mcp().callToolText('amalit_update_node', { urn: urn('a'), removeEdges: [old.id], addEdges: [{ targetUrn: urn('c'), name: 'fresh' }], reason: 'fence' }));
    try {
      // The writer waits on C. It holds no row of the memory: the move's row lock (FOR NO KEY UPDATE) is granted at once.
      await settle(600);
      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`;
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${mem.id} FOR NO KEY UPDATE`;
      });
    } finally {
      release();
      await holder;
    }
    expect(await writer).toBe('ok');
    expect(await db.edge.count({ where: { id: old.id } })).toBe(0);
    expect(await db.edge.count({ where: { sourceId: a.id, targetId: c.id } })).toBe(1);
  });

  it('removeEdges without edges to add still takes the memory row before the node row', async () => {
    const a = await node(mem.id, 'a');
    const b = await node(mem.id, 'b');
    const old = await edge(a.id, b.id, 'old');
    const answer = await pinMemoryBeforeNodes([mem.id], () => [a.id], () => mcp().callToolText('amalit_update_node', { urn: urn('a'), removeEdges: [old.id], reason: 'fence' }));
    expect(answer).toBe('ok');
    expect(await db.edge.count({ where: { id: old.id } })).toBe(0);
  });

  // Build condition 5: which refusal wins is as before this change. Both an edge refusal (an unknown edge) and an
  // encryption refusal (an encrypted memory, no session key) hold; the answer is the one main gave, recorded here.
  it('an encrypted memory and an unknown edge: the refusal answered before the transaction is unchanged (a preflight pin: no lock order can change it)', async () => {
    const a = await node(mem.id, 'a');
    await db.memory.update({ where: { id: mem.id }, data: { isEncrypted: true } });
    const text = await mcp().callToolText('amalit_update_node', { urn: urn('a'), removeEdges: [generateId()], reason: 'fence' });
    expect(text).toBe('Edge not found'); // recorded on main before this change
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('c a');
  });
});

/** A transaction that locks node rows `FOR UPDATE` and holds them until released. */
function holdNodeRows(ids: string[]) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const self = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    self.pid = pid;
    for (const id of [...ids].sort()) await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${id} FOR UPDATE`;
    held();
    await gate;
  }, { timeout: 60_000 });
  return { ready, release, done, self };
}

describe('access revoked while a writer waits on its node row still refuses (#1777 D1777-fence, LOCAL F1)', () => {
  // No platform role: the org membership is the caller's only write authority, so revoking it must refuse.
  const mcp = () => createTestableMcpServer({ workerCredential: null, userId, roles: [], clientId: `user:${userId}` } as AuthContext);
  /** Another connection holds the node row, the writer waits on it, the caller's membership is revoked, the row is released. */
  async function revokedDuringNodeWait(rowIds: string[], start: () => Promise<unknown>) {
    const h = holdNodeRows(rowIds);
    await h.ready;
    const writer = outcome(start());
    try {
      expect(await waitingOnHolder(h.self.pid)).toBe(true);
      await db.orgMember.updateMany({ where: { organizationId: orgId, userId }, data: { deletedAt: new Date() } });
    } finally {
      h.release();
      await h.done;
    }
    return writer;
  }

  it('amalit_update_node', async () => {
    const a = await node(mem.id, 'a');
    const answer = await revokedDuringNodeWait([a.id], () => mcp().callToolText('amalit_update_node', { urn: urn('a'), content: 'late', reason: 'r' }));
    void answer; // a tool refusal is a returned text, so the committed state is the proof
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).content).toBe('c a');
  });

  it('amalit_create_node over a tombstone', async () => {
    const t = await node(mem.id, 'tomb', { deletedAt: new Date() });
    const answer = await revokedDuringNodeWait([t.id], () => mcp().callToolText('amalit_create_node', { urn: urn('tomb'), name: 'tomb', content: 'late' }));
    void answer;
    expect(await db.node.findUniqueOrThrow({ where: { id: t.id } })).toMatchObject({ deletedAt: expect.any(Date) });
  });

  it('amalit_move_node (the subtree move)', async () => {
    const a = await node(mem.id, 'a');
    const answer = await revokedDuringNodeWait([a.id], () => mcp().callToolText('amalit_move_node', { urn: urn('a'), targetUrn: urn('b') }));
    void answer;
    expect((await db.node.findUniqueOrThrow({ where: { id: a.id } })).loc).toBe('a');
  });
});

describe('amalit_move_node overwrite takes the memory rows before the occupant (#1777 D1777-fence, LOCAL F2)', () => {
  it.each([['a live occupant', false], ['a tombstoned occupant', true]] as const)('%s', async (_name, tombstoned) => {
    const mover = await node(mem.id, 'mover');
    const occupant = await node(mem.id, 'target', tombstoned ? { deletedAt: new Date() } : {});
    const answer = await pinMemoryBeforeNodes([mem.id], () => [occupant.id, mover.id], () => mcp().callToolText('amalit_move_node', { urn: urn('mover'), targetUrn: urn('target'), overwrite: true }));
    expect(answer).toBe('ok');
    expect((await db.node.findUniqueOrThrow({ where: { id: mover.id } })).loc).toBe('target');
  });
});

describe('deadlock-victim answer of a merge with committed batches (#1777 D1777-fence, LOCAL F3)', () => {
  it('a merge whose later batch is the victim after an earlier batch committed keeps partialMerge', async () => {
    await node(mem.id, 'x1');
    await node(mem.id, 'x2');
    const real = db.$transaction.bind(db) as (...a: unknown[]) => Promise<unknown>;
    let batches = 0;
    vi.spyOn(db, '$transaction').mockImplementation(((...a: unknown[]) => {
      if (typeof a[0] === 'function' && ++batches >= 2) return Promise.reject(deadlock());
      return real(...a);
    }) as never);
    const err = await mergeMemoryGraph(db, {
      ownerLimitCaller: null, authorizeSource: null, sourceMemoryId: mem.id, targetMemoryId: other.id, fields: new Set(['CONTENT', 'EDGES']),
      deleteSourceMem: false, editor: { userId }, batchSize: 1, classifyPageSize: 1,
    }).then(() => null, (e) => e);
    expect(err?.extensions?.code).toBe('MEMORY_WRITE_CONFLICT');
    expect(err?.extensions?.partialMerge).toMatchObject({ applied: true });
  });

  // LOCAL F1 (Booker): requireSigner locked the node, then took the memory row FOR SHARE (lockedEncrypted), the reverse of
  // every other writer. Decline and complete both go through it.
  it('a signing decline takes the memory row before the request node', async () => {
    const n = await node(mem.id, 'signed');
    const signerId = (await db.user.create({ data: { handle: 'signer1777', email: 'signer1777@example.test' } })).id;
    const req = await db.$transaction((tx) => createSigningRequestInTransaction(tx, n.id, {
      memoryId: mem.id, requester: { userId, appId: null, workerId: null, sessionId: null }, mayWrite: async () => true,
    }));
    const answer = await pinMemoryBeforeNodes([mem.id], () => [n.id], () => db.$transaction((tx) => declineSigningRequestInTransaction(tx, req.id, {
      memoryId: mem.id, signerId, mayWrite: async () => true,
    })));
    expect(answer).toBe('ok');
    expect((await db.signingRequest.findUniqueOrThrow({ where: { id: req.id } })).state).toBe('declined');
  });
});
