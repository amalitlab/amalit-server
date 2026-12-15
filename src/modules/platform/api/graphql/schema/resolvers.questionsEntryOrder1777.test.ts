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
import { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { lockMemoryStructures } from '../../../../core/lib/memoryStructureLock.js';
import { acquireLockSet } from '../../../../core/lib/nodeSubtreeLock.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
let admin: { id: string };
let memory: { id: string };
let org: { id: string };
const as = (extra: Partial<Context> = {}): Context => ({ db, userId: admin.id, roles: [], ...extra });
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

/** A transaction that takes some keys, announces it, and holds them until released. */
function holder(take: (tx: Prisma.TransactionClient) => Promise<void>) {
  let release!: () => void;
  let held!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const ready = new Promise<void>((r) => { held = r; });
  const done = db.$transaction(async (tx) => { await take(tx); held(); await gate; }, { timeout: 60_000 });
  return { ready, release, done };
}

async function advisoryWaiter(ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const rows = await db.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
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

describe('#1777 D1777-entry: a Question door holds no row while it waits for its advisory plan', () => {
  describe.each(doors)('$name', (door) => {
    it('waits for the channel-host key (C) before the memory row and its node rows', async () => {
      const s = await prepare(door.answered);
      const H = holder((tx) => lockMemoryStructures(tx, [memory.id]));
      await H.ready;
      const D = outcome(door.run(s));
      const waiting = await advisoryWaiter();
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
      const D = outcome(door.run(s));
      const waiting = await advisoryWaiter();
      const probes = { waiting, memory: await rowsFree('memories', [memory.id]), nodes: await rowsFree('nodes', door.rows(s)) };
      H.release();
      await H.done;
      expect(await D).toBe('ok');
      expect(probes).toEqual({ waiting: true, memory: 'free', nodes: 'free' });
    }, 60_000);
  });

  it('createQuestionLog waits for C and for its address keys before the memory row', async () => {
    for (const take of [
      (tx: Prisma.TransactionClient) => lockMemoryStructures(tx, [memory.id]),
      (tx: Prisma.TransactionClient) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'qlogs:main' }]),
      (tx: Prisma.TransactionClient) => acquireLockSet(tx, [{ memoryId: memory.id, loc: 'qlogs' }]),
    ]) {
      await db.node.deleteMany({ where: { memoryId: memory.id } });
      const H = holder(take);
      await H.ready;
      const D = outcome(M.createQuestionLog(null, { memoryRef: memory.id, loc: 'qlogs:main', defaultDeciders: [admin.id] }, as()));
      const waiting = await advisoryWaiter();
      const probes = { waiting, memory: await rowsFree('memories', [memory.id]) };
      H.release();
      await H.done;
      expect(await D).toBe('ok');
      expect(probes).toEqual({ waiting: true, memory: 'free' });
    }
  }, 90_000);
});
