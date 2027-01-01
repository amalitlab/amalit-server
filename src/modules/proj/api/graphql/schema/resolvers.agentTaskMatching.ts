import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import { familyRosterLabel, isKnownFamily } from '../../../../platform/lib/family.js';
// #1707 — Task Management slice T3: the team roster (plan
// design:agent-tasks §7.4). Matching itself has no public surface: the
// platform assigns (src/modules/proj/lib/agentTasks/matcher.ts). Host registration is a
// `host:operate` App key's (T6, #1709: registerHost, resolvers.hostOperation.ts).
//
// AUTHORIZATION: the roster reads with the App's task audience — its
// participants, workers included (cor:agt:050:21, Proposed) — through T1's
// `resolveParticipatedApp`, so an App the caller does not participate in reads
// exactly like an absent one (APP_NOT_FOUND). Each worker is rendered through
// the same sanitized party projection as tasks, never the Worker object.

import { GraphQLError } from 'graphql';
import { matchingModelGroupNames } from '../../../lib/agentTasks/modelGroups.js';
import { type Context, passesAgentManageGate, withoutRequestCaches, type ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { mayReadAppTasks, resolveParticipatedApp, withReadableApp, type TaskApp } from './resolvers.agentTask.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { appKeyCaller } from '../../../../platform/lib/appKeyScopes/scopes.js';
import { countListOrOne } from '../../../../core/lib/keyCallUse.js';
import { recordedKeyCall } from '../../../../platform/lib/hostKeyNeeds.js';
import { loadRosterPeople, type RosterPersonTask } from '../../../lib/agentTasks/rosterPeople.js';
import { loadRosterTaskSummaries, type RosterTaskSummary } from '../../../lib/agentTasks/rosterSummary.js';
import { composeWorkerUrn } from '../../../../../shared/lib/entityRef/workerUrn.js';
import { loadTeamRosterWithCapacity, type RosterEntry } from '../../../lib/agentTasks/roster.js';
import { loadWorkerWorkStates, underOpenTaskLimit, WEIGHT_SCALE } from '../../../lib/agentTasks/matcher.js';
import { WorkerNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveWorkerRef } from '../../../../platform/lib/entityRef/workerRef.js';
import type { WorkerCheckStatus } from '../../../../platform/lib/workerCheckStatus.js';
import { loadAppModelGroups, loadAppWorkerCheckStatuses, maySeeWorkerInternals } from '../../../../platform/api/graphql/schema/resolvers.worker.js';
import { workerTerminalView } from '../../../../platform/lib/workerWriteNeeds.js';
import { groupComposition } from '../../../lib/agentTasks/composition.js';
import { applyTeamReadStatementBudget, TEAM_READ_TX_MAX_WAIT_MS, TEAM_READ_TX_TIMEOUT_MS, TeamReadBusyError, isPrismaBusyExhaustion } from '../../../lib/agentTasks/teamReadBudget.js';
import { canSeeUserPersonalFieldsMany } from '../../../../auth/lib/auth/userVisibility.js';

/**
 * A worker's stored terminal report (`workers.terminal`, JSON), carried as it is stored. #6891: its shape is `team`'s;
 * the roster only hands it to the view, which `team` answers through `platform`'s slot `workerTerminal`.
 */
type StoredWorkerTerminal = Prisma.JsonValue;

const toGqlWord = (s: string): string => s.toUpperCase().replace(/-/g, '_');

/** Shared projected rows. Person and run reads use RepeatableRead; run reads also hold live authority anchors through projection. */
export async function withRosterAppRead<T>(ctx: Context, appRef: string, project: (readCtx: ContextBase, app: TaskApp) => Promise<T>): Promise<T> {
  // #5810 (cor:agt:070:07): an App key is refused the roster family (resolveParticipatedApp), and that refusal is a use of a host key.
  const key = appKeyCaller(ctx);
  // #5988: the key is refused before any projection, so the counter (one roster view, or a list) is never reached today.
  return key ? recordedKeyCall(ctx.db, key, 'read', () => readRosterApp(ctx, appRef, project), countListOrOne) : readRosterApp(ctx, appRef, project);
}

async function readRosterApp<T>(ctx: Context, appRef: string, project: (readCtx: ContextBase, app: TaskApp) => Promise<T>): Promise<T> {
    if (isRunPrincipal(ctx) && !ctx.userId) {
      // #5387: a run's roster-family read gets the person path's statement budget (#4476). Before this the run arm ran
      // in inRunTeamReadTx (Prisma's 20 s interactive timeout) with no statement bound, and a Prisma timeout does not
      // cancel a running statement, so a blocked roster statement held its pooled connection until it returned. #6014:
      // the budget is the transaction's FIRST statement (`beforeAnchors`), before the run arm waits on the App's
      // authority anchors, so an exclusive anchor holder (a key revocation, an App or org deletion) cannot hold this
      // read past the budget either. Neither cancel SQLSTATE (57014, 25P04) is a serialization failure, so
      // inRunTeamReadTx's retry does not run the read again; the catch gives the person path's typed TEAM_READ_BUSY
      // refusal. The task-URN lookup and readableTasks' run arms are not covered (PK-shaped reads, the gate's accepted
      // residual).
      try {
        return await withReadableApp(ctx, appRef, project, true, undefined, { beforeAnchors: (tx) => applyTeamReadStatementBudget(tx) });
      } catch (error) {
        if (isPrismaBusyExhaustion(error)) throw new TeamReadBusyError(error);
        throw error;
      }
    }
    // Admission, status and assignment projections share one read snapshot, including MCP callers.
    try {
      return await ctx.db.$transaction(async (tx) => {
        // #4271: no JIT for this read. The roster's aggregates are priced in millions (the planner cannot see that a
        // closed session's usage-event probe is skipped), so Postgres JIT-compiled each one: about 0.4 s of CPU per
        // statement for a few ms of work, which a burst of rosters on a small box turned into the 20 s budget. SET
        // LOCAL lasts only as long as this transaction and changes no answer.
        await tx.$executeRawUnsafe('SET LOCAL jit = off');
        // #4476: the budget must bite ON the statement, not after it. #4455's transaction timeout
        // only lands once the running statement returns — prod's roster statements ran 20–175 s
        // (p50 66 s, the prod journal at #118308) inside the 5 s budget, holding a pooled
        // connection long after every client had given up. statement_timeout caps any ONE
        // statement at the budget, cancelling it non-fatally (57014, the pooled connection is
        // kept). transaction_timeout is the whole-read BACKSTOP at the budget plus a margin; it
        // bounds what a per-statement cap cannot — the read as a whole: a statement that STARTS
        // near the expiry could otherwise run a full budget of its own past it (worst case ~2x;
        // BLIND review P2-1 on #4482). The backstop's own cancel is FATAL (25P04) and kills the
        // pooled connection, so it deliberately sits AFTER the statement cancel: a read whose
        // runaway statement starts early enough is cancelled non-fatally first, and the FATAL is
        // spent only on what the per-statement cap cannot reach in time (#4482 BLIND P2 A /
        // Peter's fold). Idle time BETWEEN statements stays bounded by Prisma's own interactive
        // timer at the same budget (#4455, P2028) before the backstop's margin expires. Both GUCs
        // are transaction-local (set_config with is_local), so neither reaches the pooled session,
        // and the catch below classifies both cancel shapes as the same typed retryable refusal.
        // transaction_timeout exists only on PG17+ (the platform image). CI's test and migration
        // lanes run pgvector:pg16, where set_config on it errors (42704) on EVERY roster read
        // (LOCAL review P2 on #4482) — so the CASE sets it only when the engine has the GUC at all
        // (current_setting with missing_ok is NULL on engines without it). On PG16 the statement
        // cap still holds (the GUC exists everywhere) but there is no backstop: the whole-read
        // bound falls to Prisma's interactive timer alone, and a statement that starts near the
        // expiry can still outrun it — worst case ~2x budget there. Fail-soft, by design (prod is
        // PG17, Hugo's probe at #118604).
        await applyTeamReadStatementBudget(tx);
        const readCtx = withoutRequestCaches(ctx, tx);
        const { app } = await resolveParticipatedApp(readCtx, appRef);
        return project(readCtx, app);
      // #4455: one snapshot still, but bounded — a 20 s interactive transaction was the P2028 incident's steady
      // holder (#4380), holding one of prod's ~9 pool connections while its serialized statements ran. 5 s of
      // transaction plus an explicit 2 s pool wait (see lib/agentTasks/teamReadBudget.ts) and the budget's expiry
      // surfaces as the typed, retryable TEAM_READ_BUSY refusal instead of a raw driver fault. This does not change
      // query/lock or test timeouts, and the read semantics are unchanged (cor:agt:050:22).
      }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: TEAM_READ_TX_TIMEOUT_MS, maxWait: TEAM_READ_TX_MAX_WAIT_MS });
    } catch (error) {
      // #4455: the original driver error rides along on .cause (never crossed to the client;
      // .originalError would unwrap the refusal back to the foreign Prisma error) so the
      // tx-timeout / maxWait / pool-starvation arms stay distinguishable after the typed
      // conversion; the non-busy error rethrows untouched.
      if (isPrismaBusyExhaustion(error)) throw new TeamReadBusyError(error);
      throw error;
    }
}

async function readTeamRoster(ctx: Context, appRef: string, opts: { people?: boolean } = {}) {
  return withRosterAppRead(ctx, appRef, (readCtx, app) => projectTeamRoster(readCtx, app, opts.people === true));
}

async function projectTeamRoster(readCtx: ContextBase, app: TaskApp, withPeople = false) {
  const tx = readCtx.db;
  const asOf = new Date();
  const [{ entries, freeByTier }, checks] = await Promise.all([
    loadTeamRosterWithCapacity(tx, app.id, asOf),
    // #2138 §3.4 — the same derivation as Worker.checkStatus, at the roster's instant.
    loadAppWorkerCheckStatuses(readCtx, app.id, { now: asOf }),
  ]);
  const workerIds = entries.map((e) => e.workerId);
  const canReadTasks = await mayReadAppTasks(readCtx, app.id);
  const [settings, tasks] = await Promise.all([
    tx.workerWakeSettings.findMany({ where: { workerId: { in: workerIds } }, select: { workerId: true, pausedUntil: true } }),
    canReadTasks ? loadRosterTaskSummaries(tx, app.id, workerIds) : new Map<string, RosterTaskSummary>(),
  ]);
  const pauses = new Map(settings.map((s) => [s.workerId, s.pausedUntil]));
  const workingStateVisible = workerIds.length > 0 && await maySeeWorkerInternals(readCtx, app.id);
  const { holders, terminals } = await loadRosterWorkingState(readCtx, tx, workerIds, workingStateVisible);
  // #7038: the people of the report are the App's tasks, so the same gate as `currentTask` decides; a reader who fails it
  // costs no query and gets no count (null), so the answer discloses nothing.
  const people = withPeople && canReadTasks
    ? await loadRosterPeople(tx, app, asOf, (ids) => canSeeUserPersonalFieldsMany(readCtx, ids))
    : null;
  return {
    appId: app.id,
    asOf,
    freeByTier,
    people: people?.people ?? [],
    peopleTotal: people?.peopleTotal ?? null,
    peopleTruncated: people?.peopleTruncated ?? false,
    workers: entries.map((e): RosterRow => ({ ...e, appId: app.id, teamPlacement: workingStateVisible ? e.teamPlacement : null, appUrn: app.urn, checkStatus: checks.get(e.workerId) ?? null,
      pausedUntil: pauses.get(e.workerId) ?? null, currentTask: tasks.get(e.workerId) ?? null,
      heldBy: holders.get(e.workerId)?.heldBy ?? null, heldAt: holders.get(e.workerId)?.heldAt ?? null,
      terminal: terminals.get(e.workerId) ?? null, internalsVisible: workingStateVisible })),
  };
}

/**
 * The reason a task weighs what it does, as free text for a human (no client is meant to parse it). #6702: a started task
 * whose open-child count could not be read says so, instead of saying it has no open child.
 */
function taskLoadReason(t: { status: string; openChildren: number; openChildrenUnavailable?: true }): string {
  if (t.status !== 'started') return 'pending';
  if (t.openChildren > 0) return `waiting: ${t.openChildren} open ${t.openChildren === 1 ? 'child' : 'children'}`;
  return t.openChildrenUnavailable ? 'started: open-child count unavailable' : 'started: no open child';
}

/**
 * #6113 (slice 1 of #6106): one worker's open-task load as the matcher reads it. Gate: the App's task audience through
 * `withReadableApp` (cor:agt:050:21, the App's own key as cor:agt:050:23 allows); anyone else is refused APP_NOT_FOUND, as
 * for an App that does not exist. A worker that is not in the App (or is retired) is WORKER_NOT_FOUND, judged after the gate.
 * The sum is `loadWorkerWorkStates`' own, so the preview and the matcher cannot disagree. A reason names the cor:agt:050:04
 * fact the weight used and never a child's title.
 */
async function readTeamWorkerLoad(ctx: Context, appRef: string, workerRef: string) {
  return withReadableApp(ctx, appRef, async (c, app) => {
    const found = await resolveWorkerRef(c.db, workerRef, { scope: { appId: app.id, retiredAt: null } }).catch((err: unknown) => {
      if (err instanceof WorkerNotFoundError) throw new GraphQLError('Worker not found.', { extensions: { code: 'WORKER_NOT_FOUND' } });
      throw err;
    });
    const asOf = new Date();
    const state = (await loadWorkerWorkStates(c.db, app.id, asOf, { bySession: true })).find((w) => w.id === found.id);
    if (!state) throw new GraphQLError('Worker not found.', { extensions: { code: 'WORKER_NOT_FOUND' } });
    // #6114 (draft rule 6): the expression TEXT only for whoever manages the Agent it comes from (updateAgent's gate, on the
    // caller's own identity, never through the App's gate): a team member who reads the load does not read the rule.
    // Everything else here is a fact of a task in this App, and this door's gate (withReadableApp, cor:agt:050:21 / :23) is
    // the App's task-read gate itself (`withReadableTask` admits exactly the same callers to each of these tasks), so every
    // reader of the load may read each task it lists, its weight and the inputs it was judged on included.
    const hasWeightExpression = state.weighing.expression !== null || state.weighing.expressionInvalid === true;
    let weightExpression: string | null = null;
    if (hasWeightExpression) {
      const agent = await c.db.agent.findUnique({ where: { id: state.weighingAgentId }, select: { organizationId: true, ownerUserId: true, weightExpression: true } });
      if (agent?.weightExpression && (await passesAgentManageGate(c, agent))) weightExpression = agent.weightExpression;
    }
    return {
      appId: app.id, workerId: found.id, asOf,
      openTaskLimit: state.openTaskLimit, agentOpenTaskLimit: state.agentOpenTaskLimit, workerOpenTaskLimit: state.workerOpenTaskLimit,
      waitingTaskWeight: state.waitingTaskWeightHundredths / WEIGHT_SCALE, hasWeightExpression, weightExpression,
      load: state.openTaskLoadHundredths / WEIGHT_SCALE, openTaskCount: state.openTaskCount, holdsSessionEndingTask: state.holdsSessionEndingTask,
      hasRoom: underOpenTaskLimit(state),
      // The rows the load was summed from, so the breakdown cannot disagree with the total.
      tasks: state.openTasks.map((t) => ({
        taskId: t.id, handle: t.handle, status: t.status.toUpperCase(), weight: t.weightHundredths / WEIGHT_SCALE,
        reason: taskLoadReason(t),
        taskWeight: t.taskWeightHundredths / WEIGHT_SCALE,
        basis: t.weighing.basis, expressionResult: t.weighing.expressionResult, fallbackReason: t.weighing.fallbackReason,
        inputs: t.weighing.inputs.map((i) => ({ name: i.name, value: JSON.stringify(i.value ?? null) })),
      })),
    };
  });
}

export const agentTaskMatchingQueries = {
  teamWorkerLoad: (_: unknown, { appRef, workerRef }: { appRef: string; workerRef: string }, ctx: Context) => readTeamWorkerLoad(ctx, appRef, workerRef),
  teamRoster: (_: unknown, { appRef }: { appRef: string }, ctx: Context) => readTeamRoster(ctx, appRef, { people: true }),
  teamComposition: async (_: unknown, { appRef }: { appRef: string }, ctx: Context) => {
    const roster = await readTeamRoster(ctx, appRef);
    return { appId: roster.appId, asOf: roster.asOf, lanes: groupComposition(roster.workers) };
  },
};

/** The sanitized holder a roster row carries: `name` is already behind the #384 gate, so the type's `name` field is a passthrough. */
export type RosterHolder = { id: string; handle: string | null; name: string | null };

/**
 * #2223 — who holds each worker's name, for the roster leaf. #2771 — and each worker's stored terminal report, read in
 * the SAME query so the roster's query count does not grow.
 *
 * `heldByUserId`/`heldAt` and `terminal` are WORKING-STATE fields (cor:agt:020:09, cor:dmo:050:11), narrower than the
 * roster's audience, so the worker working-state gate decides, once per App, before any is read: a reader who fails it
 * costs no query and every row answers null. A holder who is soft-deleted is null (fail closed; a live
 * hold should never point at one). Each name goes through the shared #384 gate in bulk, so the number of
 * queries is constant in the number of workers and distinct holders. The projection is selected, never the
 * User row (findings:broadening-read-gate-leaks-nested-objects).
 */
async function loadRosterWorkingState(
  readCtx: ContextBase,
  tx: Prisma.TransactionClient,
  workerIds: string[],
  workingStateVisible: boolean,
): Promise<{ holders: Map<string, { heldBy: RosterHolder; heldAt: Date | null }>; terminals: Map<string, StoredWorkerTerminal> }> {
  const holders = new Map<string, { heldBy: RosterHolder; heldAt: Date | null }>();
  const terminals = new Map<string, StoredWorkerTerminal>();
  if (workerIds.length === 0 || !workingStateVisible) return { holders, terminals };
  const rows = await tx.worker.findMany({
    where: { id: { in: workerIds } },
    select: { id: true, heldByUserId: true, heldAt: true, terminal: true },
  });
  for (const r of rows) if (r.terminal) terminals.set(r.id, r.terminal);
  const holds = rows.filter((r) => r.heldByUserId !== null);
  const holderIds = [...new Set(holds.map((h) => h.heldByUserId!))];
  if (holderIds.length === 0) return { holders, terminals };
  const users = await tx.user.findMany({
    where: { id: { in: holderIds }, deletedAt: null },
    select: { id: true, handle: true, name: true },
  });
  const nameVisible = await canSeeUserPersonalFieldsMany(readCtx, users.map((u) => u.id));
  const byId = new Map(users.map((u) => [u.id, u]));
  for (const h of holds) {
    const u = byId.get(h.heldByUserId!);
    if (!u) continue;
    holders.set(h.id, { heldBy: { id: u.id, handle: u.handle, name: nameVisible.has(u.id) ? (u.name || null) : null }, heldAt: h.heldAt });
  }
  return { holders, terminals };
}

type RosterRow = Omit<RosterEntry, 'teamPlacement'> & {
  appId: string;
  teamPlacement: RosterEntry['teamPlacement'] | null;
  appUrn: string; checkStatus: WorkerCheckStatus | null; pausedUntil: Date | null; currentTask: RosterTaskSummary | null;
  heldBy: RosterHolder | null; heldAt: Date | null; terminal: StoredWorkerTerminal | null;
  /** maySeeWorkerInternals for this read: the one switch that also withholds a USER setter's identity (#3865). */
  internalsVisible: boolean;
};

/** Optional live metadata is outside the core roster transaction: a failed lookup must not
 * abort its snapshot or prevent clients reading existing roster/composition fields. */
export async function rosterModelGroups(row: { appId: string; model: string | null }, ctx: Context, memoize = false): Promise<string[]> {
  if (!row.model?.trim()) return [];
  return matchingModelGroupNames(await loadAppModelGroups(ctx, row.appId, memoize), row.model);
}

export const agentTaskMatchingFieldResolvers = {
  TeamRosterTaskSummary: { status: (r: RosterTaskSummary) => toGqlWord(r.status) },
  TeamRosterPersonTask: { id: (t: RosterPersonTask) => t.taskId, status: (t: RosterPersonTask) => toGqlWord(t.status) },
  TeamRosterEntry: {
    modelGroups: (r: RosterRow, _: unknown, ctx: Context, info?: { operation?: { operation?: string } }) =>
      rosterModelGroups(r, ctx, info?.operation?.operation === 'query'),
    worker: (r: RosterRow) => ({ kind: 'WORKER', id: r.workerId, name: r.name, urn: composeWorkerUrn(r.appUrn, r.slug) }),
    familyKnown: (r: RosterRow) => isKnownFamily(r.family),
    familyLabel: (r: RosterRow) => familyRosterLabel(r.family),
    freeForWork: (r: RosterRow) => r.free,
    unavailableReason: (r: RosterRow) => (r.unavailable?.reason ? toGqlWord(r.unavailable.reason) : null),
    unavailableUntil: (r: RosterRow) => r.unavailable?.until ?? null,
    // #3981: only an explicit decision from maySeeWorkerInternals admits the USER setter identity; malformed rows fail closed.
    availability: (r: RosterRow) => (r.availabilityRecord
      ? { ...r.availabilityRecord.row, ...(r.internalsVisible === true ? {} : { setByUserId: null }), __inEffect: r.availabilityRecord.inEffect }
      : null),
    startedTasks: (r: RosterRow) => r.startedTaskIds,
    pendingTasks: (r: RosterRow) => r.pendingTaskIds,
    waitingOn: (r: RosterRow) => r.waitingOnTaskIds,
    alarms: (r: RosterRow) => r.alarmEventIds,
    unreactedChildTask: (r: RosterRow) => r.unreactedChildTaskId,
    reportsTo: (r: RosterRow) => (r.reportsTo
      ? { kind: 'WORKER', id: r.reportsTo.workerId, name: r.reportsTo.name, urn: composeWorkerUrn(r.appUrn, r.reportsTo.slug) }
      : null),
    reportsToRetired: (r: RosterRow) => r.reportsTo?.retired ?? false,
    checkStatus: (r: RosterRow) => r.checkStatus,
    terminal: (r: RosterRow) => workerTerminalView(r.terminal),
  },
};
