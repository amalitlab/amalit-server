/**
 * amalit-server#10152: two administrators' mutual sign-in removal requests deadlocked two replicas. Each path (the request,
 * the stop and the takes-effect job) held the administrator's row FOR SHARE and then asked for the account's row FOR UPDATE,
 * so X acting on Y while Y acted on X was a cycle, and Postgres aborted one with 40P01. The fix (the gate's option b): the
 * administrator is judged by a plain read, and judged again, by a plain read, once the account row is held; no path locks
 * the administrator's row.
 *
 * Xenophon's gate (issue comment), acceptance: (1)(2) a two-connection test per path that deadlocks on `main` and does not
 * after the fix, 20 runs in a row; (3) a demotion after the first read and before the account lock: the act is refused or
 * dropped `REQUESTER_NOT_ADMIN`, never taken. The pause is a real point in each transaction: every statement that locks a
 * user row FOR UPDATE waits at a barrier until both transactions reach it, so both have taken whatever they take before it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { processDueSignInRemovals, requestSignInRemoval, stopSignInRemoval } from './signInRemoval.js';

const RUNS = 20;
const codeOf = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'NO_ERROR', (e) => (e as { extensions?: { code?: string } }).extensions?.code ?? String(e));

let seq = 0;
const mkUser = async (role: 'ADMIN' | 'READER' = 'ADMIN') => {
  const handle = `lo10152u${seq++}`;
  return (await db.user.create({
    data: { id: generateId(), handle, email: `${handle}@example.test`, roles: [role], googleId: `g-${handle}`, appleId: `a-${handle}` },
  })).id;
};

/** An open request against `account` by `actor`, due (effective an hour ago) with its notice SENT seven days before. */
async function requestDue(account: string, actor: string) {
  const requestId = generateId();
  await db.$executeRaw`INSERT INTO sign_in_removal_events (id, request_id, kind, account_user_id, provider, actor_user_id, actor_kind, reason, effective_at, occurred_at)
    VALUES (${generateId()}, ${requestId}, 'requested', ${account}, 'apple', ${actor}, 'administrator', 'verified by video call',
      (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour', (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour' - interval '7 days')`;
  await db.$executeRaw`INSERT INTO sign_in_removal_notices (request_id, provider, effective_at, status, sent_at, updated_at)
    VALUES (${requestId}, 'apple', (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour', 'SENT'::"UserDeletionNoticeStatus",
      (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour' - interval '7 days', (clock_timestamp() AT TIME ZONE 'UTC'))`;
  return requestId;
}
const terminalOf = (requestId: string) =>
  db.$queryRaw<Array<{ kind: string; drop_code: string | null }>>`
    SELECT kind, drop_code FROM sign_in_removal_events WHERE request_id = ${requestId} AND kind <> 'requested'`;

/** Resolves once `parties` have arrived; `open()` lets every later arrival through. */
function barrier(parties: number) {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((r) => { release = r; });
  return {
    arrive: () => { arrived++; if (arrived >= parties) release(); return all; },
    reached: () => arrived,
    open: () => release(),
  };
}

const LOCKS_A_USER_FOR_UPDATE = /FROM users WHERE id = [\s\S]*FOR UPDATE/;

/**
 * `db`, but inside each transaction the first statement that locks a user row FOR UPDATE waits at `gate` first. Every error
 * a transaction ends with is kept in `errors` (the job logs and swallows its own; a door turns a deadlock into a retry).
 */
function pausedAtAccountLock(gate: { arrive: () => Promise<void> }) {
  const errors: unknown[] = [];
  const wrapTx = (tx: any) => {
    let paused = false;
    return new Proxy(tx, {
      get(target, prop) {
        const v = target[prop];
        if ((prop !== '$queryRaw' && prop !== '$executeRaw') || typeof v !== 'function') return v;
        return async (...args: unknown[]) => {
          const sql = Array.isArray(args[0]) ? (args[0] as string[]).join('?') : '';
          if (!paused && LOCKS_A_USER_FOR_UPDATE.test(sql)) { paused = true; await gate.arrive(); }
          return v.apply(target, args);
        };
      },
    });
  };
  const proxied = new Proxy(db, {
    get(target, prop) {
      if (prop !== '$transaction') return (target as any)[prop];
      return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
        (target.$transaction as any)((tx: unknown) => fn(wrapTx(tx)), { timeout: 20_000, ...(opts as object) })
          .catch((e: unknown) => { errors.push(e); throw e; });
    },
  }) as unknown as PrismaClient;
  return { db: proxied, errors };
}

const isDeadlock = (e: unknown) => /40P01|deadlock detected/i.test(e instanceof Error ? e.message : String(e));

beforeEach(async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-key');
  vi.stubEnv('EMAIL_FROM', 'noreply@example.test');
  await cleanDb(db);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('#10152 two administrators acting on each other\'s account at once, on two connections, 20 runs', () => {
  it('the takes-effect job: two replicas, X\'s request against Y and Y\'s against X, both end, no deadlock', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let run = 0; run < RUNS; run++) {
      const [x, y] = [await mkUser(), await mkUser()];
      const xOnY = await requestDue(y, x);
      const yOnX = await requestDue(x, y);
      const gate = barrier(2);
      const p = pausedAtAccountLock(gate);
      // One request per replica: each claims one (SKIP LOCKED), so the two take the two requests.
      const ended = await Promise.all([processDueSignInRemovals(p.db, { batchSize: 1 }), processDueSignInRemovals(p.db, { batchSize: 1 })]);
      expect(p.errors.filter(isDeadlock), `run ${run}`).toEqual([]);
      expect(p.errors, `run ${run}`).toEqual([]);
      expect(ended, `run ${run}`).toEqual([1, 1]);
      expect((await terminalOf(xOnY)).map((e) => e.kind), `run ${run}`).toEqual(['applied']);
      expect((await terminalOf(yOnX)).map((e) => e.kind), `run ${run}`).toEqual(['applied']);
    }
  }, 120_000);

  it('the request: X asks against Y while Y asks against X, both are recorded, no deadlock', async () => {
    for (let run = 0; run < RUNS; run++) {
      const [x, y] = [await mkUser(), await mkUser()];
      const gate = barrier(2);
      const p = pausedAtAccountLock(gate);
      const codes = await Promise.all([
        codeOf(requestSignInRemoval(p.db, { actorUserId: x, targetUserId: y, provider: 'apple', reason: 'verified by video call' })),
        codeOf(requestSignInRemoval(p.db, { actorUserId: y, targetUserId: x, provider: 'apple', reason: 'verified by video call' })),
      ]);
      expect(p.errors.filter(isDeadlock), `run ${run}`).toEqual([]);
      expect(codes, `run ${run}`).toEqual(['NO_ERROR', 'NO_ERROR']);
    }
  }, 120_000);

  it('the stop: X stops a request against Y while Y stops one against X, both are stopped, no deadlock', async () => {
    for (let run = 0; run < RUNS; run++) {
      const [x, y] = [await mkUser(), await mkUser()];
      const onY = await requestDue(y, x);
      const onX = await requestDue(x, y);
      const gate = barrier(2);
      const p = pausedAtAccountLock(gate);
      const codes = await Promise.all([
        codeOf(stopSignInRemoval(p.db, { requestId: onY, callerUserId: x })),
        codeOf(stopSignInRemoval(p.db, { requestId: onX, callerUserId: y })),
      ]);
      expect(p.errors.filter(isDeadlock), `run ${run}`).toEqual([]);
      expect(codes, `run ${run}`).toEqual(['NO_ERROR', 'NO_ERROR']);
      expect((await terminalOf(onY)).map((e) => e.kind), `run ${run}`).toEqual(['stopped']);
      expect((await terminalOf(onX)).map((e) => e.kind), `run ${run}`).toEqual(['stopped']);
    }
  }, 120_000);
});

describe('#10152 a demotion after the first read and before the account lock still orders against the act', () => {
  /** Runs `act` paused at its account lock, demotes `admin` meanwhile (committed), then lets the act go on. */
  async function demotedAtTheAccountLock(admin: string, act: (d: PrismaClient) => Promise<unknown>) {
    let arrived!: () => void;
    const atLock = new Promise<void>((r) => { arrived = r; });
    let go!: () => void;
    const proceed = new Promise<void>((r) => { go = r; });
    const p = pausedAtAccountLock({ arrive: () => { arrived(); return proceed; } });
    const running = codeOf(act(p.db));
    await atLock;
    // The demotion does not wait for the act: no path holds a lock on the administrator's row (on main it waited, FOR SHARE).
    const demotion = db.user.update({ where: { id: admin }, data: { roles: ['READER'] } });
    const done = await Promise.race([
      demotion.then(() => 'demoted' as const),
      new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 3_000)),
    ]);
    go();
    const result = await running;
    await demotion;
    return { done, result };
  }

  it('the job drops the request REQUESTER_NOT_ADMIN and keeps the sign-in', async () => {
    const [x, y] = [await mkUser(), await mkUser('READER')];
    const id = await requestDue(y, x);
    const { done } = await demotedAtTheAccountLock(x, (d) => processDueSignInRemovals(d));
    expect(done).toBe('demoted');
    expect(await terminalOf(id)).toEqual([{ kind: 'dropped', drop_code: 'REQUESTER_NOT_ADMIN' }]);
    expect((await db.user.findUniqueOrThrow({ where: { id: y } })).appleId).not.toBeNull();
  });

  it('the request is refused FORBIDDEN and nothing is recorded', async () => {
    const [x, y] = [await mkUser(), await mkUser('READER')];
    const { done, result } = await demotedAtTheAccountLock(x, (d) =>
      requestSignInRemoval(d, { actorUserId: x, targetUserId: y, provider: 'apple', reason: 'verified by video call' }));
    expect(done).toBe('demoted');
    expect(result).toBe('FORBIDDEN');
    expect(await db.$queryRaw<unknown[]>`SELECT 1 FROM sign_in_removal_events WHERE account_user_id = ${y}`).toEqual([]);
  });

  it('the stop by that administrator answers not found and the request stays open', async () => {
    const [x, y, z] = [await mkUser(), await mkUser('READER'), await mkUser()];
    const id = await requestDue(y, z);
    const { done, result } = await demotedAtTheAccountLock(x, (d) => stopSignInRemoval(d, { requestId: id, callerUserId: x }));
    expect(done).toBe('demoted');
    expect(result).toBe('SIGN_IN_REMOVAL_NOT_FOUND');
    expect(await terminalOf(id)).toEqual([]);
  });
});
