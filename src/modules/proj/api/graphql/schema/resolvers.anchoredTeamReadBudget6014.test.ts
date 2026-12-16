/**
 * #6014 — the anchored team reads that carry the team-read budget set it BEFORE they wait on the App's authority anchors,
 * so the budget also bounds that wait (and the `runMayReadTeam` gate after it).
 *
 * The run arm (`withReadableApp(…, allowRun)` → `inRunTeamReadTx` → `inAnchoredAppTx`) takes the App's authority anchors
 * SHARED as its first statement. `withRosterAppRead`'s run arm (teamRoster, teamUtilization, teamMetrics and the alarm
 * views) and `hadron_team_snapshot` pass `applyTeamReadStatementBudget` as `beforeAnchors`, so a blocked wait is cancelled
 * at the budget (57014) and answered with each read's own refusal: TEAM_READ_BUSY for the roster family,
 * TEAM_SNAPSHOT_SOURCE_FAILED for the snapshot tool.
 *
 * Out of scope (https://github.com/hadron-memory/hadron-server/issues/6014): the App-key `agentTasks` / `agentTeamEvents`
 * arm, and every anchored read that carries no budget. `resolvers.teamHealthAppKey5045.test.ts` pins that a caller passing
 * no hook keeps the session default. Nothing here asserts anything about App-key reads.
 *
 * No client-timer assertion: a pin that a loaded host can push over a duration is flaky. The holder keeps its lock until
 * the read has settled, so the outcome is decided by Postgres's own budget timer; the holder's safety cap (HOLD_CAP_MS)
 * only ends a test whose wait was never cancelled. The short-hold pins release after SHORT_HOLD_MS, far inside the
 * budget, and expect the read to answer: a budget too short to outlast a brief hold fails them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { runContext } from '../../../../platform/jobs/appRunDeps.js';
import { resolveRunTools } from '../../../../../composition/lib/runner/tools/index.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { TEAM_READ_TX_TIMEOUT_MS, applyTeamReadStatementBudget } from '../../../lib/agentTasks/teamReadBudget.js';
import { inRunTeamReadTx } from './resolvers.agentTask.js';
import { Prisma, PrismaClient } from '../../../../../generated/prisma/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn(async () => {}) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
beforeAll(() => server.start());
afterAll(() => server.stop());

const BUDGET_MS = TEAM_READ_TX_TIMEOUT_MS; // 5 s
/**
 * The holder lets go when the read settles, or at this cap, whichever comes first. The cap is only reached on main (the
 * wait is never cancelled), where it ends the test with the read's late outcome instead of a test timeout; with the fix
 * Postgres cancels the wait at the budget, far inside it.
 */
const HOLD_CAP_MS = BUDGET_MS * 5; // 25 s
const TEST_TIMEOUT_MS = HOLD_CAP_MS + 20_000;
/** The short-hold pins' anchor hold: a brief exclusive holder, far inside the budget, that the read must wait out. */
const SHORT_HOLD_MS = 300;
const WINDOW = { since: '2026-10-20T00:00:00Z', until: '2026-10-21T00:00:00Z' };

let orgId: string, appId: string, manager: string, triggerId: string;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Anchor6014', urn: `anchor6014-${generateId()}.example` } });
  orgId = org.id;
  manager = (await db.user.create({ data: { handle: `anchor6014-${generateId()}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  const agentId = (await db.agent.create({ data: { name: 'Team Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Builder', slug: 'builder' } });
  await db.agentTask.create({ data: { appId, title: 'Existing task', ownerUserId: manager, status: 'pending' } });
  triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId,
    name: 'Anchor automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:anchor6014.example:flows:report' } })).id;
  const answer = await server.executeOperation({
    query: 'mutation($app:ID!,$trigger:ID!){setAutomationTeamSnapshotGrant(appRef:$app,triggerKind:"SCHEDULE",triggerId:$trigger){id revokedAt}}',
    variables: { app: appId, trigger: triggerId },
  }, { contextValue: ctx(manager) });
  if (answer.body.kind !== 'single') throw new Error('unexpected incremental response');
  expect(answer.body.singleResult.errors).toBeUndefined();
});

async function mintRun(): Promise<AppRun> {
  return db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId: await testRunAgentId(db, orgId, appId), userId: null,
    triggerKind: 'SCHEDULE', triggerId, entryNodeUrn: 'hrn:node:anchor6014.example:flows:report', status: 'RUNNING' } });
}

/** How long the holder keeps the anchor at most: the requested release delay, never past HOLD_CAP_MS (the default). */
function holdMs(releaseAfterMs?: number): number {
  return Math.min(releaseAfterMs ?? HOLD_CAP_MS, HOLD_CAP_MS);
}

type Lock = (tx: Prisma.TransactionClient) => Promise<void>;
const exclusiveAnchor: Lock = (tx) => lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }], 'exclusive');

/**
 * Another transaction holds a lock (by default the App's authority anchor EXCLUSIVE, as a key revocation or a deletion
 * does) while `act` runs, and lets go once `act` has settled (or at HOLD_CAP_MS), or after `releaseAfterMs` when that is given (the
 * short-hold pins). `act` starts only once the holder has the lock.
 * `heldAtSettle` says whether the holder still held it when `act` settled. `holding` is written by the holder's own
 * continuation, before `locked()` and after the release, so the order of events alone decides it.
 * A holder that fails before locking fails the test with its own error. A later holder failure is reported after a
 * successful `act`; when `act` throws, its error is the one reported and the holder's outcome is still awaited.
 * `takeLock` is what the holder takes: the App's anchor or the run's row (the gate's `FOR SHARE` read).
 */
async function withLockHeld<T>(takeLock: Lock, act: () => Promise<T>, releaseAfterMs?: number): Promise<{ result: T; heldAtSettle: boolean }> {
  let locked!: () => void;
  const lockHeld = new Promise<void>((r) => { locked = r; });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let holding = false;
  const holder = db.$transaction(async (tx) => {
    await takeLock(tx);
    holding = true;
    locked();
    let cap: NodeJS.Timeout | undefined;
    await Promise.race([released, new Promise<void>((r) => { cap = setTimeout(r, holdMs(releaseAfterMs)); })]);
    clearTimeout(cap);
    holding = false;
  }, { timeout: HOLD_CAP_MS * 2 });
  await Promise.race([lockHeld, holder]);
  let result: T;
  let heldAtSettle: boolean;
  try {
    result = await act();
  } catch (e) {
    release();
    await holder.catch(() => {});
    throw e;
  }
  heldAtSettle = holding;
  release();
  await holder;
  return { result, heldAtSettle };
}

const withAnchorHeld = <T>(act: () => Promise<T>, releaseAfterMs?: number) => withLockHeld(exclusiveAnchor, act, releaseAfterMs);

const Q = resolvers.Query as any;
function snapshotTool() {
  const found = resolveRunTools(['hadron_team_snapshot']);
  expect(found.unknown).toEqual([]);
  return found.tools.find(t => t.name === 'hadron_team_snapshot')!;
}
/** Each read takes its run, minted before the anchor is held (the mint itself never waits on the anchor). */
const reads = {
  teamRoster: async (run: AppRun) => Q.teamRoster({}, { appRef: appId }, runContext(db, run)),
  teamUtilization: async (run: AppRun) => Q.teamUtilization({}, { appRef: appId }, runContext(db, run)),
  teamMetrics: async (run: AppRun) => Q.teamMetrics({}, { appRef: appId }, runContext(db, run)),
  externalTasksReport: async (run: AppRun) => Q.externalTasksReport({}, { appRef: appId }, runContext(db, run)),
  hadron_team_snapshot: async (run: AppRun) =>
    snapshotTool().execute({ db, run, principal: runContext(db, run), log: vi.fn() } as any, { ...WINDOW }),
} as const;
type Read = keyof typeof reads;

/**
 * The cancel's SQLSTATE. A statement cap (57014) arrives as a PrismaClientKnownRequestError (P2010) whose `meta.code` is
 * the SQLSTATE. The FATAL whole-read backstop (25P04) arrives as an unknown-request error that carries it only in its
 * message (the shape resolvers.teamReadStatementTimeout4476.test.ts pins), so the message is the one carrier there.
 */
function sqlstateOf(cause: unknown): string | undefined {
  return cause instanceof Prisma.PrismaClientKnownRequestError
    ? String((cause.meta as { code?: unknown } | undefined)?.code)
    : (cause as Error | undefined)?.message.match(/PostgresError \{ code: "(\w+)"/)?.[1];
}

/** The read under a lock (the App's exclusive anchor unless `lockFor` says otherwise) held until the read settles: its refusal. */
async function underHeldLock(read: Read, lockFor: (run: AppRun) => Lock = () => exclusiveAnchor) {
  const run = await mintRun();
  const { result: outcome, heldAtSettle } = await withLockHeld(lockFor(run), () => reads[read](run).then(
    (v: unknown) => ({ resolved: v, thrown: undefined as any }), (e: unknown) => ({ resolved: undefined, thrown: e as any })));
  expect(outcome.resolved, `${read} answered: the wait was never cancelled, so it waited the holder out`).toBeUndefined();
  // The read settled while the holder still held its lock: its own budget ended the anchor wait, not the holder.
  expect(heldAtSettle, `${read} settled only after the holder let go: ${String(outcome.thrown)}`).toBe(true);
  // A budget cancel: the statement cap (57014, non-fatal), or the whole-read backstop (FATAL 25P04, at the budget plus
  // TEAM_READ_TX_BACKSTOP_MARGIN_MS). The backstop exists only where Postgres has `transaction_timeout` (PG17+; CI runs
  // 16 and 17), and only a host slow enough to delay the statement cap past the margin lets it fire first. Main sets
  // neither before the anchors, so neither can end the wait there.
  expect(['57014', '25P04'], `cause: ${String(outcome.thrown.cause)}`).toContain(sqlstateOf(outcome.thrown.cause));
  return outcome.thrown;
}

describe('#6014: a run\'s roster-family read is bounded while it waits on the App\'s authority anchors', () => {
  for (const read of ['teamRoster', 'teamUtilization', 'teamMetrics', 'externalTasksReport'] as const) {
    it(`${read}: an exclusive anchor holder gets the read cancelled at the budget, typed TEAM_READ_BUSY`, async () => {
      const thrown = await underHeldLock(read);
      expect(thrown.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, reason: 'TRANSACTION_BUDGET', budgetMs: BUDGET_MS });
    }, TEST_TIMEOUT_MS);
  }
});

describe('#6014: the run team snapshot is bounded while it waits on the App\'s authority anchors', () => {
  it('an exclusive anchor holder gets the snapshot cancelled at the budget, typed TEAM_SNAPSHOT_SOURCE_FAILED as before', async () => {
    const thrown = await underHeldLock('hadron_team_snapshot');
    expect(thrown.extensions).toMatchObject({ code: 'TEAM_SNAPSHOT_SOURCE_FAILED' });
    expect(thrown.message).toBe('The required team snapshot source could not be read. Fail the report and save nothing.');
  }, TEST_TIMEOUT_MS);
});

describe('#6124: the budget also bounds the runMayReadTeam gate, after the anchors are taken', () => {
  // The gate reads the run's own row FOR SHARE (platform's lib/auth/runTeamRead.ts); a holder with that row FOR UPDATE blocks it while the
  // anchors (shared, taken first) are free, so only the budget's statement cap can end the wait.
  const lockRunRow = (run: AppRun): Lock => async (tx) => { await tx.$queryRaw`SELECT id FROM app_runs WHERE id = ${run.id} FOR UPDATE`; };
  for (const read of ['teamRoster', 'teamMetrics'] as const) {
    it(`${read}: a run row held by another transaction gets the read cancelled at the budget, typed TEAM_READ_BUSY`, async () => {
      const thrown = await underHeldLock(read, lockRunRow);
      expect(thrown.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, reason: 'TRANSACTION_BUDGET', budgetMs: BUDGET_MS });
    }, TEST_TIMEOUT_MS);
  }
});

describe('#6124: inRunTeamReadTx with a beforeAnchors hook', () => {
  const gone = () => { throw new Error('onGone: the run was not admitted'); };
  const read = async (hook: (tx: Prisma.TransactionClient) => Promise<void>, body: () => Promise<string>) => {
    const run = await mintRun();
    return inRunTeamReadTx(runContext(db, run), appId, gone, body, hook);
  };
  const serializationFailure = () => new Prisma.PrismaClientKnownRequestError('serialization failure', { code: 'P2010', clientVersion: 'test', meta: { code: '40001' } });

  it('a throwing hook propagates its own error, once: no retry, no body, and the connection is released', async () => {
    const boom = new Error('hook failed');
    const hook = vi.fn(async () => { throw boom; });
    const body = vi.fn(async () => 'read');
    await expect(read(hook, body)).rejects.toBe(boom);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(body).not.toHaveBeenCalled();
    // Nothing is left holding the anchor: an exclusive take on it is granted at once.
    await db.$transaction(async (tx) => { await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`; await exclusiveAnchor(tx); });
  });

  it('a 40001 raised under the hook re-runs the whole read, and the hook runs again on the retry', async () => {
    let attempts = 0;
    const hook = vi.fn(async (tx: Prisma.TransactionClient) => {
      if (++attempts === 1) throw serializationFailure();
      await applyTeamReadStatementBudget(tx);
    });
    const body = vi.fn(async () => 'read');
    expect(await read(hook, body)).toBe('read');
    expect(hook).toHaveBeenCalledTimes(2);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it('a busy refusal under the hook is not retried (only a serialization failure is)', async () => {
    const busy = new Prisma.PrismaClientKnownRequestError('cancelled', { code: 'P2010', clientVersion: 'test', meta: { code: '57014' } });
    const hook = vi.fn(async () => { throw busy; });
    await expect(read(hook, async () => 'read')).rejects.toBe(busy);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});

describe('#6014: the holder\'s release delay is capped', () => {
  it('an above-cap delay is cut to the cap, a below-cap one and none are kept', () => {
    expect(holdMs(HOLD_CAP_MS * 10)).toBe(HOLD_CAP_MS);
    expect(holdMs(HOLD_CAP_MS + 1)).toBe(HOLD_CAP_MS);
    expect(holdMs(50)).toBe(50);
    expect(holdMs(undefined)).toBe(HOLD_CAP_MS);
  });
});

describe('#6014: the bound is not tighter than a brief anchor hold', () => {
  for (const read of ['teamRoster', 'teamUtilization', 'teamMetrics', 'externalTasksReport', 'hadron_team_snapshot'] as const) {
    it(`${read}: an anchor held for ${SHORT_HOLD_MS} ms is waited out and the read answers`, async () => {
      const run = await mintRun();
      const { result, heldAtSettle } = await withAnchorHeld(() => reads[read](run), SHORT_HOLD_MS);
      expect(result).toBeDefined();
      // The anchor was let go before the read settled: the read waited the hold out, it did not answer around it.
      expect(heldAtSettle).toBe(false);
    }, TEST_TIMEOUT_MS);
  }
});

describe('#6014: the budget stays transaction-local', () => {
  it('after a run read, the connection it ran on has the session default again', async () => {
    // A client with ONE connection: the reads and the check below share the only backend, so the check cannot land on a
    // different pooled connection and pass without having looked at the one the read used.
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set('connection_limit', '1');
    url.searchParams.set('pool_timeout', '5');
    const one = new PrismaClient({ datasourceUrl: url.toString() });
    try {
      const timeoutNow = async () => ((await one.$queryRaw<Array<{ t: string }>>`SELECT current_setting('statement_timeout') AS t`)[0]!.t);
      const before = await timeoutNow();
      const roster = await mintRun();
      await Q.teamRoster({}, { appRef: appId }, runContext(one as typeof db, roster));
      const snapshot = await mintRun();
      await snapshotTool().execute({ db: one, run: snapshot, principal: runContext(one as typeof db, snapshot), log: vi.fn() } as any, { ...WINDOW });
      expect(await timeoutNow()).toBe(before);
    } finally {
      await one.$disconnect();
    }
  });
});
