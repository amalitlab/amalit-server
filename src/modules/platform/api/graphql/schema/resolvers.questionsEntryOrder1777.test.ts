/**
 * #1777 D1777-entry — a Question door's outer transaction takes its COMPLETE advisory plan (the channel-host key C,
 * then the address keys P) before its first memory or node row lock.
 *
 * Proof shape, per door, on real callers and separate connections: a holder transaction H owns one key of the door's
 * plan. The door starts and must WAIT on that key. While it waits, a third connection asks for the memory row
 * (`FOR UPDATE`) and for the door's first node rows (`FOR UPDATE`) under a short `lock_timeout`. If the door already
 * holds the wrapper's memory row `FOR SHARE`, or a log/question row, the probe cannot get it: the door entered in
 * the old order (M, N, then C/P). If the door holds no row, both probes are granted at once. A wait alone is not
 * enough (findings:later-key-wait-does-not-prove-entry-order): the door always reaches its keys in the end, so the
 * pin looks at what it already HOLDS while it waits.
 *
 * Also: the allocator retry of askQuestion (a drifted candidate rolls back the whole attempt and retries from a fresh
 * transaction, a bounded number of times, then NODE_WRITE_CONFLICT; no code, counter or node escapes), the squatter
 * refusal that is never retried, and the deadlock-victim mapping of each outer owner (MEMORY_WRITE_CONFLICT).
 */
import { setImmediate } from 'node:timers/promises';
import { beforeEach, describe, expect, it } from 'vitest';
import { Prisma, type PrismaClient } from '../../../../../generated/prisma/index.js';
import { observeTransactionBackend, waitForAdvisoryWaiter, type AdvisoryWaiter } from '../../../../../shared/test/advisoryWaiter.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { lockMemoryStructures } from '../../../../core/lib/memoryStructureLock.js';
import { acquireLockSet } from '../../../../core/lib/nodeSubtreeLock.js';
import { questionCode } from '../../../lib/questions/codes.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let admin: { id: string };
let memory: { id: string };
let org: { id: string };
let dbOverride: Context['db'] | null = null;
const as = (extra: Partial<Context> = {}): Context => ({ db: dbOverride ?? db, userId: admin.id, roles: [], ...extra, workerCredential: null });

/** A client that counts the transactions it starts; set `dbOverride` to it just for the synchronous start of a door call. */
function transactionCounter() {
  const seen = { n: 0 };
  const client = new Proxy(db, {
    get(t, key) {
      const value = Reflect.get(t, key, t);
      if (key === '$transaction') return (...a: unknown[]) => { seen.n++; return (value as (...x: unknown[]) => unknown).apply(t, a); };
      return typeof value === 'function' ? value.bind(t) : value;
    },
  }) as Context['db'];
  return { seen, client };
}
const outcome = (p: Promise<unknown>) =>
  p.then(() => 'ok', (e) => `ERR:${(e as { extensions?: { code?: string } })?.extensions?.code ?? (e as { code?: string })?.code ?? ''}:${String((e as Error)?.message).slice(0, 160)}`);
const settle = async (ms: number) => { const t = Date.now(); while (Date.now() - t < ms) await setImmediate(); };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Entry Org', urn: 'entry1777.example' } });
  admin = await db.user.create({ data: { githubId: 177701, githubUsername: 'en-admin', handle: 'en-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'entry-shared' }, as());
});

/** A transaction that takes some keys, announces it, and holds them until released. `pid` is its backend, for {@link waitingOn}. */
function holder(take: (tx: Prisma.TransactionClient) => Promise<void>) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const self = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    self.pid = pid;
    await take(tx);
    held();
    await gate;
  }, { timeout: 60_000 });
  return { ready, release, done, self };
}

/** Waits until a backend is blocked on an advisory key BY the holder: an unrelated waiter in the database cannot satisfy it. */
async function waitingOn(holderPid: number, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted AND ${holderPid}::int = ANY(pg_blocking_pids(l.pid))`;
    if (rows.length) return true;
    await setImmediate();
  }
  return false;
}

/** Can a third connection lock these rows `FOR UPDATE` right now? 'blocked' when the door holds one of them. */
async function rowsFree(table: 'memories' | 'nodes', ids: string[]): Promise<'free' | 'blocked'> {
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`;
      if (table === 'memories') await tx.$queryRaw`SELECT id FROM memories WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM nodes WHERE id IN (${Prisma.join(ids)}) FOR UPDATE`;
    });
    return 'free';
  } catch {
    return 'blocked';
  }
}

/**
 * Starts a door on an observed backend (its own real transaction, its own pid) and waits until THAT backend waits on exactly `key`: the
 * pid and the advisory key are both matched, so no other transaction in the database can satisfy it (#1739's exact barrier).
 */
async function startAndWait(start: () => Promise<unknown>, key: AdvisoryWaiter['key'], base: Context['db'] = db as Context['db']) {
  const observed = observeTransactionBackend(base as unknown as PrismaClient);
  dbOverride = observed.db as unknown as Context['db'];
  const raw = start();
  dbOverride = null;
  const D = outcome(raw);
  const pid = await observed.backendFor(raw);
  let waiting = true;
  try { await waitForAdvisoryWaiter(db as unknown as PrismaClient, { pid, key }, 8000); } catch { waiting = false; }
  return { D, waiting, pid };
}
const channelKey = (): AdvisoryWaiter['key'] => ({ form: 'hashed-bigint', value: `channel-host:${memory.id}` });
const addressKey = (loc: string): AdvisoryWaiter['key'] => ({ form: 'int-pair', first: memory.id, second: loc });

type State = { logId: string; logLoc: string; logRev: number; questionId: string; questionLoc: string; questionRev: number };
type Door = {
  name: string;
  /** A question already answered first (the take-back needs a standing answer). */
  answered?: boolean;
  /** The node rows the door locks first, by role. */
  rows: (s: State) => string[];
  /** The loc key of the door's address plan (P) that the holder takes. */
  heldLoc: (s: State) => string;
  run: (s: State) => Promise<unknown>;
};

const doors: Door[] = [
  {
    name: 'setQuestionLogDeciders',
    rows: (s) => [s.logId],
    heldLoc: (s) => s.logLoc,
    run: (s) => M.setQuestionLogDeciders(null, { logRef: s.logId, defaultDeciders: [admin.id], expectedRevision: s.logRev, reason: 'entry pin' }, as()),
  },
  {
    name: 'askQuestion',
    rows: (s) => [s.logId],
    heldLoc: (s) => s.logLoc,
    run: (s) => M.askQuestion(null, { logRef: s.logId, input: { title: 'Next?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } }, as()),
  },
  {
    name: 'amendQuestion',
    rows: (s) => [s.logId, s.questionId],
    heldLoc: (s) => s.questionLoc,
    run: (s) => M.amendQuestion(null, { ref: s.questionId, input: { title: 'Amended?' }, expectedRevision: s.questionRev, reason: 'entry pin' }, as()),
  },
  {
    name: 'withdrawQuestion',
    rows: (s) => [s.logId, s.questionId],
    heldLoc: (s) => s.questionLoc,
    run: (s) => M.withdrawQuestion(null, { ref: s.questionId, reason: 'entry pin', expectedRevision: s.questionRev }, as()),
  },
  {
    name: 'answerQuestion',
    rows: (s) => [s.logId, s.questionId],
    heldLoc: (s) => s.questionLoc,
    run: (s) => M.answerQuestion(null, { ref: s.questionId, input: { optionKey: 'yes' }, expectedRevision: s.questionRev }, as()),
  },
  {
    name: 'retractQuestionAnswer',
    answered: true,
    rows: (s) => [s.logId, s.questionId],
    heldLoc: (s) => s.questionLoc,
    run: (s) => M.retractQuestionAnswer(null, { ref: s.questionId, expectedRevision: s.questionRev }, as()),
  },
  {
    name: 'purgeUnansweredQuestion',
    rows: (s) => [s.logId, s.questionId],
    heldLoc: (s) => s.logLoc,
    run: (s) => M.purgeUnansweredQuestion(null, { ref: s.questionId, reason: 'entry pin' }, as({ roles: ['ADMIN'] })),
  },
];

async function prepare(answered = false): Promise<State> {
  const log = await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', defaultDeciders: [admin.id] }, as());
  let asked = await M.askQuestion(null, { logRef: log.row.id, input: { title: 'First?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } }, as());
  if (answered) {
    asked = await M.answerQuestion(null, { ref: asked.row.id, input: { optionKey: 'yes' }, expectedRevision: asked.row.revSeq }, as());
  }
  const logRow = await db.node.findUniqueOrThrow({ where: { id: log.row.id } });
  const q = await db.node.findUniqueOrThrow({ where: { id: asked.row.id } });
  return { logId: logRow.id, logLoc: logRow.loc, logRev: logRow.revSeq, questionId: q.id, questionLoc: q.loc, questionRev: q.revSeq };
}

describe('#1777 the wait detector is bound to its holder', () => {
  it('an unrelated advisory waiter does not satisfy waitingOn(holder)', async () => {
    const mine = holder((tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'control:mine' }]));
    const other = holder((tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'control:other' }]));
    await Promise.all([mine.ready, other.ready]);
    // A waiter blocked by `other`, started with no Question door at all.
    const stranger = db.$transaction(async (tx) => { await acquireLockSet(tx, [{ memoryId: memory.id, loc: 'control:other' }]); }, { timeout: 30_000 });
    expect(await waitingOn(other.self.pid)).toBe(true);
    expect(await waitingOn(mine.self.pid, 1200)).toBe(false);
    other.release();
    await other.done;
    await stranger;
    mine.release();
    await mine.done;
  }, 60_000);
});

describe('#1777 D1777-entry: a Question door holds no row while it waits for its advisory plan', () => {
  describe.each(doors)('$name', (door) => {
    it('waits for the channel-host key (C) before the memory row and its node rows', async () => {
      const s = await prepare(door.answered);
      const H = holder((tx) => lockMemoryStructures(tx, [memory.id]));
      await H.ready;
      const { D, waiting } = await startAndWait(() => door.run(s), channelKey());
      const probes = { waiting, memory: await rowsFree('memories', [memory.id]), nodes: await rowsFree('nodes', door.rows(s)) };
      H.release();
      await H.done;
      expect(await D).toBe('ok');
      expect(probes).toEqual({ waiting: true, memory: 'free', nodes: 'free' });
    }, 60_000);

    it('waits for its address key (P) before the memory row and its node rows', async () => {
      const s = await prepare(door.answered);
      const H = holder((tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: door.heldLoc(s) }]));
      await H.ready;
      const { D, waiting } = await startAndWait(() => door.run(s), addressKey(door.heldLoc(s)));
      const probes = { waiting, memory: await rowsFree('memories', [memory.id]), nodes: await rowsFree('nodes', door.rows(s)) };
      H.release();
      await H.done;
      expect(await D).toBe('ok');
      expect(probes).toEqual({ waiting: true, memory: 'free', nodes: 'free' });
    }, 60_000);
  });

  it('createQuestionLog waits for C and for its address keys before the memory row', async () => {
    const takes: Array<[(tx: Prisma.TransactionClient) => Promise<void>, () => AdvisoryWaiter['key']]> = [
      [(tx) => lockMemoryStructures(tx, [memory.id]), channelKey],
      [(tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'qlogs:main' }]), () => addressKey('qlogs:main')],
      [(tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'qlogs' }]), () => addressKey('qlogs')],
    ];
    for (const [take, key] of takes) {
      await db.node.deleteMany({ where: { memoryId: memory.id } });
      const H = holder(take);
      await H.ready;
      const { D, waiting } = await startAndWait(() => M.createQuestionLog(null, { memoryRef: memory.id, loc: 'qlogs:main', defaultDeciders: [admin.id] }, as()), key());
      const probes = { waiting, memory: await rowsFree('memories', [memory.id]) };
      H.release();
      await H.done;
      expect(await D).toBe('ok');
      expect(probes).toEqual({ waiting: true, memory: 'free' });
    }
  }, 90_000);
});

describe('#1777 D1777-entry: a log that moves while the door waits is replanned, not refused as missing', () => {
  const movers = doors; // every door that plans from a loc: set deciders, ask, amend, withdraw, answer, take back, purge
  it.each(movers)('$name', async (door) => {
    // Baseline: the same door on an unmoved log in its own memory, to count the transactions one attempt takes.
    const real = memory;
    memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'entry-baseline' }, as());
    const s0 = await prepare(door.answered);
    const base = transactionCounter();
    dbOverride = base.client;
    const baselineRun = door.run(s0);
    dbOverride = null;
    await baselineRun;
    memory = real;

    const s = await prepare(door.answered);
    const H = holder((tx) => acquireLockSet(tx, [{ memoryId: memory.id, loc: door.heldLoc(s) }]));
    await H.ready;
    const counted = transactionCounter();
    const { D, waiting } = await startAndWait(() => door.run(s), addressKey(door.heldLoc(s)), counted.client);
    // The whole log, with its questions, moves while the door waits: the planned loc no longer holds a log.
    await db.$executeRaw`UPDATE nodes SET loc = 'moved' || substr(loc, length('questions') + 1)
      WHERE memory_id = ${memory.id} AND (loc = 'questions' OR loc LIKE 'questions:%')`;
    H.release();
    await H.done;
    expect(waiting).toBe(true);
    expect(await D).toBe('ok');
    // One extra attempt, from a fresh transaction: the drift check fired (a door without it would finish in the baseline's count).
    expect(counted.seen.n - base.seen.n).toBe(1);
  }, 60_000);
});

describe('#1777 D1777-entry: a question that moves between the plan check and its row lock is replanned', () => {
  const doorsOnAQuestion = doors.filter((d) => ['amendQuestion', 'withdrawQuestion', 'answerQuestion', 'retractQuestionAnswer'].includes(d.name));
  it.each(doorsOnAQuestion)('$name', async (door) => {
    const real = memory;
    memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'entry-baseline' }, as());
    const s0 = await prepare(door.answered);
    const base = transactionCounter();
    dbOverride = base.client;
    const baselineRun = door.run(s0);
    dbOverride = null;
    await baselineRun;
    memory = real;

    const s = await prepare(door.answered);
    // A mover holds the question row; the door passes its plan check and the log's share lock, then waits for the question row.
    const moverPid = { pid: 0 };
    let moverReady!: () => void;
    const moverHolds = new Promise<void>((r) => { moverReady = r; });
    let rename!: () => void;
    const renameGate = new Promise<void>((r) => { rename = r; });
    const mover = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      moverPid.pid = pid;
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${s.questionId} FOR UPDATE`;
      moverReady();
      await renameGate;
      // The mover renames the question (its log stays) and commits.
      await tx.$executeRaw`UPDATE nodes SET loc = 'questions:QZ' WHERE id = ${s.questionId}`;
    }, { timeout: 60_000 });
    await moverHolds;
    const counted = transactionCounter();
    dbOverride = counted.client;
    const D = outcome(door.run(s));
    dbOverride = null;
    const waiting = await (async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const rows = await db.$queryRaw<Array<{ pid: number }>>`SELECT pid FROM pg_stat_activity WHERE ${moverPid.pid}::int = ANY(pg_blocking_pids(pid))`;
        if (rows.length) return true;
        await setImmediate();
      }
      return false;
    })();
    rename();
    await mover;
    expect(waiting).toBe(true);
    expect(await D).toBe('ok');
    expect(counted.seen.n - base.seen.n).toBe(1);
  }, 60_000);
});

describe('#1777 D1777-entry: a whole-log move between the plan check and the log row lock is replanned', () => {
  // A move of the whole log takes the log's key and its ancestors', never a descendant's, so a door holding only the question's own key
  // does not exclude it: the log then refuses as missing at the planned loc, and that refusal is judged again (lockPlannedLogShared).
  const doorsOnAQuestion = doors.filter((d) => ['amendQuestion', 'withdrawQuestion', 'answerQuestion', 'retractQuestionAnswer'].includes(d.name));
  it.each(doorsOnAQuestion)('$name', async (door) => {
    const real = memory;
    memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'entry-baseline' }, as());
    const s0 = await prepare(door.answered);
    const base = transactionCounter();
    dbOverride = base.client;
    const baselineRun = door.run(s0);
    dbOverride = null;
    await baselineRun;
    memory = real;

    const s = await prepare(door.answered);
    const moverPid = { pid: 0 };
    let moverReady!: () => void;
    const moverHolds = new Promise<void>((r) => { moverReady = r; });
    let move!: () => void;
    const moveGate = new Promise<void>((r) => { move = r; });
    const mover = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      moverPid.pid = pid;
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${s.logId} FOR UPDATE`;
      moverReady();
      await moveGate;
      await tx.$executeRaw`UPDATE nodes SET loc = 'moved' || substr(loc, length('questions') + 1)
        WHERE memory_id = ${memory.id} AND (loc = 'questions' OR loc LIKE 'questions:%')`;
    }, { timeout: 60_000 });
    await moverHolds;
    const counted = transactionCounter();
    const observed = observeTransactionBackend(counted.client as unknown as PrismaClient);
    dbOverride = observed.db as unknown as Context['db'];
    const raw = door.run(s);
    dbOverride = null;
    const D = outcome(raw);
    // The door's OWN backend has passed its plan check and is blocked by the mover on the log row.
    const doorPid = await observed.backendFor(raw);
    let blocked = false;
    for (const deadline = Date.now() + 8000; Date.now() < deadline && !blocked;) {
      const [{ hit }] = await db.$queryRaw<Array<{ hit: boolean }>>`SELECT ${moverPid.pid}::int = ANY(pg_blocking_pids(${doorPid}::int)) AS hit`;
      blocked = hit;
      if (!blocked) await new Promise((r) => setTimeout(r, 20));
    }
    move();
    await mover;
    expect(blocked).toBe(true);
    expect(await D).toBe('ok');
    expect(counted.seen.n - base.seen.n).toBe(1);
  }, 60_000);
});

describe('#1777 D1777-entry: a deadlock raised inside an owner transaction is the existing MEMORY_WRITE_CONFLICT (deterministic)', () => {
  it.each(doors.map((d) => ({ name: d.name, answered: d.answered, run: d.run })).concat([
    { name: 'createQuestionLog', answered: undefined, run: () => M.createQuestionLog(null, { memoryRef: memory.id, loc: 'qlogs:inject', defaultDeciders: [admin.id] }, as()) } as never,
  ]))('$name', async (door) => {
    const s = await prepare((door as { answered?: boolean }).answered);
    const failing = new Proxy(db, {
      get(t, key) {
        if (key === '$transaction') return () => Promise.reject(new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock. Please retry your transaction', { code: 'P2034', clientVersion: 'test' }));
        const value = Reflect.get(t, key, t);
        return typeof value === 'function' ? value.bind(t) : value;
      },
    }) as Context['db'];
    dbOverride = failing;
    const started = (door as { run: (s: State) => Promise<unknown> }).run(s);
    dbOverride = null;
    expect(await outcome(started)).toMatch(/^ERR:MEMORY_WRITE_CONFLICT:/);
  }, 60_000);
});

// ─── The allocator retry of askQuestion ──────────────────────────────────────

/** The documented bound on attempts (the design's own finite number, not the wrapper's ownership loop of three). */
const MAX_ATTEMPTS = 4;

/**
 * A request context whose pooled client counts its transactions and answers the allocator's non-reserving candidate
 * read from stale state: `planSeq` replaces the highest question number under the log (the stale read a concurrent asker
 * leaves behind), `planLoc` replaces the log's loc in the plan's read of the log row (a log moved after the plan). Each
 * returns null to let the real read through. `planReads` counts the plan's reads of the highest number.
 */
function observed(planSeq: () => number | null, planLoc: () => string | null = () => null) {
  const seen = { transactions: 0, planReads: 0 };
  const wrap = <T extends object>(target: T, patch: (key: string | symbol, value: unknown) => unknown): T =>
    new Proxy(target, {
      get(t, key) {
        const value = Reflect.get(t, key, t);
        const patched = patch(key, value);
        if (patched !== undefined) return patched;
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  const node = wrap(db.node, (key, value) => {
    if (key === 'findUnique') {
      return async (args: { select?: { data?: boolean } }) => {
        const row = await (value as (a: unknown) => Promise<{ loc?: string; role?: string } | null>).call(db.node, args);
        // Only the plan's read of the log (it selects the payload); the door's own earlier resolve reads the role alone.
        const moved = args?.select?.data ? planLoc() : null;
        return row && row.role === 'question.log' && moved !== null ? { ...row, loc: moved } : row;
      };
    }
    if (key !== 'findFirst') return undefined;
    return async (args: { where?: { role?: string } }) => {
      if (args?.where?.role === 'question') {
        seen.planReads++;
        const stale = planSeq();
        if (stale !== null) return { seq: stale };
      }
      return (value as (a: unknown) => Promise<unknown>).call(db.node, args);
    };
  });
  const client = wrap(db, (key, value) => {
    if (key === 'node') return node;
    if (key === '$transaction') {
      return (...a: unknown[]) => { seen.transactions++; return (value as (...x: unknown[]) => unknown).apply(db, a); };
    }
    return undefined;
  });
  return { seen, ctx: { ...as(), db: client } as Context };
}

describe('#1777 D1777-entry: the askQuestion allocator retry', () => {
  const ask = (ctx: Context, logId: string) => M.askQuestion(null, { logRef: logId, input: { title: 'Next?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } }, ctx);

  it('a log that moved after the plan rolls the whole attempt back and retries from a fresh transaction', async () => {
    const s = await prepare();
    const control = observed(() => null);
    await ask(control.ctx, s.logId);
    expect(control.seen.planReads).toBe(1);
    // The first plan saw the log elsewhere, so the address keys it declared do not cover the locked allocation.
    let first = true;
    const drifted = observed(() => null, () => (first ? ((first = false), 'elsewhere:questions') : null));
    const view = await ask(drifted.ctx, s.logId);
    expect(drifted.seen.planReads).toBe(2);
    expect(drifted.seen.transactions - control.seen.transactions).toBe(1);
    expect(view.row.loc).toBe(`${s.logLoc}:${questionCode('Q', 3)}`);
    const log = await db.node.findUniqueOrThrow({ where: { id: s.logId } });
    expect((log.data as { lastCode: number }).lastCode).toBe(3);
  }, 60_000);

  it('a plan whose keys are a SUPERSET of the locked allocation still restarts: equal keys proceed, a subset or superset does not', async () => {
    const s = await prepare();
    const control = observed(() => null);
    await ask(control.ctx, s.logId);
    // Planned as if the log sat one level deeper: its keys ('questions', 'questions:sub') include the real one but are not equal to it.
    let first = true;
    const deeper = observed(() => null, () => (first ? ((first = false), `${s.logLoc}:sub`) : null));
    const view = await ask(deeper.ctx, s.logId);
    expect(deeper.seen.planReads).toBe(2);
    expect(deeper.seen.transactions - control.seen.transactions).toBe(1);
    expect(view.row.loc).toBe(`${s.logLoc}:${questionCode('Q', 3)}`);
  }, 60_000);

  it('a counter that only moved after the plan is absorbed under the held keys: one attempt, the next code', async () => {
    const s = await prepare();
    const control = observed(() => null);
    await ask(control.ctx, s.logId);
    // Planned from a stale number (the counter looked like 7): the plan named another code, but its address keys are the log's.
    const stale = observed(() => 7);
    const view = await ask(stale.ctx, s.logId);
    expect(stale.seen.planReads).toBe(1);
    expect(stale.seen.transactions).toBe(control.seen.transactions);
    expect(view.row.loc).toBe(`${s.logLoc}:${questionCode('Q', 3)}`);
  }, 60_000);

  it('an address that never settles ends in NODE_WRITE_CONFLICT after the bound, and nothing escapes the failed attempts', async () => {
    const s = await prepare();
    const control = observed(() => null);
    await ask(control.ctx, s.logId);
    const base = { nodes: await db.node.count({ where: { memoryId: memory.id } }), revisions: await db.nodeRevision.count(), log: await db.node.findUniqueOrThrow({ where: { id: s.logId } }) };
    const stuck = observed(() => null, () => 'elsewhere:questions'); // always planned for another address
    const result = await outcome(ask(stuck.ctx, s.logId));
    expect(result).toMatch(/^ERR:NODE_WRITE_CONFLICT:/);
    expect(stuck.seen.planReads).toBe(MAX_ATTEMPTS);
    expect(stuck.seen.transactions - control.seen.transactions).toBe(MAX_ATTEMPTS - 1);
    const after = { nodes: await db.node.count({ where: { memoryId: memory.id } }), revisions: await db.nodeRevision.count(), log: await db.node.findUniqueOrThrow({ where: { id: s.logId } }) };
    // Property, not convenience (cor:dmo:140:02): no code was issued, no counter or revision moved.
    expect(after.nodes).toBe(base.nodes);
    expect(after.revisions).toBe(base.revisions);
    expect((after.log.data as { lastCode: number }).lastCode).toBe((base.log.data as { lastCode: number }).lastCode);
    expect(after.log.revSeq).toBe(base.log.revSeq);
  }, 60_000);

  it('an occupied next code is the existing QUESTION_CONTAINED refusal and is not retried', async () => {
    const s = await prepare();
    const code = questionCode('Q', 2);
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `${s.logLoc}:${code}`, name: 'squatter', nodeType: 'record' } });
    const o = observed(() => null);
    const result = await outcome(ask(o.ctx, s.logId));
    expect(result).toMatch(/^ERR:QUESTION_CONTAINED:/);
    expect(o.seen.planReads).toBe(1);
    expect(o.seen.transactions).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('two askers at once each get their own code, with no failed attempt left behind', async () => {
    const s = await prepare();
    const results = await Promise.all([ask(as(), s.logId), ask(as(), s.logId), ask(as(), s.logId)]);
    const codes = results.map((r) => r.shown?.code ?? r.row.loc.split(':').pop()).sort();
    expect(codes).toEqual([questionCode('Q', 2), questionCode('Q', 3), questionCode('Q', 4)]);
    const log = await db.node.findUniqueOrThrow({ where: { id: s.logId } });
    expect((log.data as { lastCode: number }).lastCode).toBe(4);
    expect(await db.node.count({ where: { memoryId: memory.id, role: 'question' } })).toBe(4);
  }, 60_000);
});

// ─── Deadlock victim: the existing retryable refusal ─────────────────────────

describe('#1777 D1777-entry: an outer owner chosen as the deadlock victim answers MEMORY_WRITE_CONFLICT', () => {
  /** Waits until some backend is blocked by `holderPid`. */
  async function blockedBy(holderPid: number, ms = 8000): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const rows = await db.$queryRaw<Array<{ pid: number }>>`SELECT pid FROM pg_stat_activity WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
      if (rows.length) return true;
      await setImmediate();
    }
    return false;
  }

  const victims: Array<{ name: string; answered?: boolean; run: (s: State) => Promise<unknown> }> = [
    { name: 'createQuestionLog', run: () => M.createQuestionLog(null, { memoryRef: memory.id, loc: 'qlogs:victim', defaultDeciders: [admin.id] }, as()) },
    ...doors.map((d) => ({ name: d.name, answered: d.answered, run: d.run })),
  ];

  it.each(victims)('$name', async (door) => {
    // PostgreSQL aborts the backend whose deadlock check fires first: normally the door, which waited longer. A scheduling slip can
    // make it the holder instead (the door then succeeds and the cycle says nothing about the mapping), so that run is repeated.
    let last = '';
    for (let run = 0; run < 3; run++) {
      const s = await prepare(door.answered);
      let hPid = 0;
      let goKey!: () => void;
      const keyGate = new Promise<void>((r) => { goKey = r; });
      let finish!: () => void;
      const endGate = new Promise<void>((r) => { finish = r; });
      let held!: () => void;
      const ready = new Promise<void>((r) => { held = r; });
      // H takes the memory row first (the wrong order for this door); the door takes its plan and then waits for the row; then H asks
      // for the channel-host key the door holds: a cycle the database breaks on one of them.
      const H = outcome(db.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        hPid = pid;
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${memory.id} FOR UPDATE`;
        held();
        await keyGate;
        await lockMemoryStructures(tx, [memory.id]);
        await endGate;
      }, { timeout: 60_000 }));
      await ready;
      const D = outcome(door.run(s));
      const blocked = await blockedBy(hPid);
      goKey();
      const early = await Promise.race([D, settle(6000).then(() => 'still waiting')]);
      finish();
      const h = await H;
      const d = await D;
      expect(blocked).toBe(true);
      last = d;
      if (d.startsWith('ERR:MEMORY_WRITE_CONFLICT:')) {
        expect(early).toMatch(/^ERR:MEMORY_WRITE_CONFLICT:/);
        expect(h).toBe('ok');
        return;
      }
      // Only the swapped outcome repeats: the HOLDER reports a PostgreSQL deadlock and the door succeeded. Any other failure ends the test.
      expect({ holderDeadlock: /40P01|deadlock detected/i.test(h) /* PostgreSQL's own SQLSTATE or message; the generic Prisma P2034 text ("write conflict or a deadlock") does not match */, door: d }).toEqual({ holderDeadlock: true, door: 'ok' });
      await cleanDb(db);
      org = await db.organization.create({ data: { id: generateId(), name: 'Entry Org', urn: `entry1777.${run}.example` } });
      admin = await db.user.create({ data: { githubId: 177710 + run, githubUsername: `en-admin-${run}`, handle: `en-admin-${run}`, roles: ['ADMIN'] } });
      await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
      memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'entry-shared' }, as());
    }
    expect(last).toMatch(/^ERR:MEMORY_WRITE_CONFLICT:/);
  }, 120_000);
});
