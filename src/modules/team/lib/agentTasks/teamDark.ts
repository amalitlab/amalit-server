/**
 * #4531 — the dark-team episode, its alarm and its read (hrn:node:hadronmemory.com:specs:cor:agt:050:34, Proposed; the
 * incident of 2026-11-19, when a whole team sat idle for hours and nothing noticed). The stall evaluator's pass calls
 * `evaluateTeamDark` every minute (src/modules/proj/jobs/taskStallEvaluator.ts); `Query.teamHealth` reads {@link teamHealthView}.
 *
 * THE CONDITION, worked out from the platform's own state (due wakes, acknowledgements, session activity), never from the
 * deliverer's logs: the team is dark when, for longer than the window,
 *   (a) a LEAD (any worker that at least one other worker reports to, whatever its role: Holger, 2026-12-15, QMY A, #6738;
 *       an App where nobody reports to anyone is a valid team) has a wake due and unacknowledged, or has a live session
 *       that has shown no turn since it started or was relaunched; or
 *   (b) work is waiting (a queued task, or a wake due to any worker) while no worker of the App has been driven inside the
 *       window.
 *
 * DECIDED (Holger, 2026-12-13, cor:agt:050:34): QCC = A, one silent NON-lead does not make the team dark on its own account;
 * QCD = A, a worker with no live session counts only if it is a lead (it stays due, so it still counts). Under (a)
 * only a lead counts and a quiet non-lead reaches the team only through (b). {@link countsUnderWakeCondition}
 * is where that is decided, and the one place a later ruling would change. Who is a lead is the one definition in
 * src/modules/proj/lib/agentTasks/leads.ts ({@link computeLeadIds}); no role name takes part.
 *
 * EXCEPTIONS (cor:agt:050:34): a retired worker; one that is never due a wake (paused, dormant, a stopped short-lived
 * worker: `computeDueWakes` already derives no wake for them); one a `pause` / `halt` stop signal or a team pause covers
 * (`EXEMPT_PENDING`); one mid-shed (a live, unconsumed, unrevoked, unexpired resume claim: a shed is not silence, and the
 * claim lasts 60 seconds, so a longer one counts again); and server downtime (every age and every start is floored at the
 * end of the last evaluator gap, cor:agt:050:32, as the other stall rules are).
 *
 * THE WINDOW is the App's own `teamDarkWindowSeconds` (QCB = B, Holger 2026-12-13): 30 minutes (the column default, `TEAM_DARK_WINDOW_DEFAULT_SECONDS` in platform)
 * by default, 600 to 86400 seconds, set with `updateApp` by whoever manages the App (src/modules/platform/lib/appTeamDarkWindow.ts
 * holds the bounds; the database CHECK holds them too). {@link teamDarkWindowSeconds} is the one seam that reads it. It is
 * deliberately not the per-worker `darkAlarmWindowSeconds`, which belongs to the separate dark-worker alarm (#2755).
 *
 * A CHANGE OF WINDOW takes effect at the next pass, for an open episode too: each pass asks whether the team is dark under the
 * window now in force, so lengthening it can end an open episode (recorded as `team.recovered`, though nothing was cured, and
 * a second alarm follows if the team is still silent past the new window); shortening it never ends one. Pinned in
 * teamDark4531.test.ts.
 *
 * EPISODES. The alarm stream is append-only, so an episode's end lives in `team_dark_episodes`, whose partial unique index
 * admits one OPEN row per App. Opening writes the `team.dark` alarm in the same transaction, so two passes or two instances
 * record exactly one (S6): the loser's insert fails on the index and its transaction rolls back. Ending writes one
 * `team.recovered` event in the transaction that closes the episode, under a guard on the still-open row, so a second pass
 * records nothing more. The alarm holds counts and ages only (never message text), has an empty chain, wakes nobody and
 * cannot be acknowledged; nothing is sent to a human and no recovery is chosen.
 */

import { unlicensedDerivedWorkerIds } from '../../../platform/lib/workerLicenceVisibility.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { loadLastEventBySession, OPEN_SESSION_SCAN_CAP, sessionActivityAt, toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { loadWorkerCheckStatuses } from '../../../platform/lib/workerCheckStatus.js';
import { activeInsideWindow, anyOpenSession, EXEMPT_PENDING, unackedWakeAges } from './darkWorker.js';
import { loadLastGapEnd } from '../../../proj/lib/agentTasks/stallGap.js';
import { computeLeadIds } from '../../../proj/lib/agentTasks/leads.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';
import { TEAM_DARK_EVENT_TYPE } from '../../../proj/lib/agentTasks/alarmWords.js';

/** #6888: the type word is `proj`'s (its acknowledge door refuses this alarm); handed out here under the same name. */
export { TEAM_DARK_EVENT_TYPE };
export const TEAM_RECOVERED_EVENT_TYPE = 'team.recovered';

/**
 * A session whose latest activity is no more than this after its start has shown no turn since: the start itself writes
 * `updatedAt` a few milliseconds after `startedAt`, and neither is a turn.
 */
const NO_TURN_TOLERANCE_MS = 5_000;

export type TeamDarkReason = 'wake-unacked' | 'no-turn' | 'work-waiting';

/** The one seam for the window: the App's own setting (QCB = B). The column is NOT NULL, so no row lacks one. */
export function teamDarkWindowSeconds(app: { teamDarkWindowSeconds: number }): number {
  return app.teamDarkWindowSeconds;
}

/**
 * THE DECISION POINT of the two open questions (see the file header): does a worker's due, unacknowledged wake make the
 * team dark under (a)? Only a lead's, whether or not it has a live session (QMY A, QCC A, QCD A). A ruling that
 * non-leads count, or that a worker with no live session does not, changes this function and nothing else.
 */
export function countsUnderWakeCondition(isLead: boolean, _hasLiveSession: boolean): boolean {
  return isLead;
}

export type TeamHealthWorker = { workerId: string; role: string | null; oldestWakeAgeSeconds: number | null };
export type TeamDarkState = {
  /** The condition holds now. */
  dark: boolean;
  reason: TeamDarkReason | null;
  windowSeconds: number;
  workers: TeamHealthWorker[];
  /** The workers whose own state makes the team dark under (a). */
  darkWorkerIds: string[];
  /** Under (b): how long the oldest waiting work has waited, in seconds; null when nothing waits. */
  waitingSeconds: number | null;
};
/** What a `team.dark` alarm carries: counts and ages, never text or a worker's words. */
export type TeamDarkEvidence = {
  reason: TeamDarkReason;
  workerCount: number;
  darkWorkerCount: number;
  oldestWakeAgeSeconds: number | null;
  waitingSeconds: number | null;
  windowSeconds: number;
};

type AppRow = { id: string; organizationId: string | null; ownerUserId: string | null; teamDarkWindowSeconds: number };

/** The workers among `workerIds` holding a live, unconsumed, unrevoked, unexpired resume claim at `now`: mid-shed. */
async function midShedWorkers(db: PrismaClient, workerIds: string[], now: Date): Promise<Set<string>> {
  if (workerIds.length === 0) return new Set();
  const claims = await db.resumeClaim.findMany({
    where: { workerId: { in: workerIds }, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
    select: { workerId: true },
  });
  return new Set(claims.map((c) => c.workerId));
}

/**
 * The newest open session of each worker. NOT narrowed by the idle window: a lead whose session has shown no turn
 * for longer than that window is exactly the case (a) names, and dropping it would end its episode as a recovery.
 * Bounded to the newest {@link OPEN_SESSION_SCAN_CAP} rows per worker.
 * Each carries its start and its latest activity (the platform's one derivation). */
async function liveSessionActivity(db: PrismaClient, workerIds: string[], now: Date): Promise<Map<string, { startedAt: Date; activityAt: Date }>> {
  const out = new Map<string, { startedAt: Date; activityAt: Date }>();
  if (workerIds.length === 0) return out;
  const sessions = await db.session.findMany({
    where: { workerId: { in: workerIds }, endedAt: null, deletedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    select: { id: true, workerId: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
    orderBy: { startedAt: 'desc' },
    take: OPEN_SESSION_SCAN_CAP * workerIds.length,
  });
  const lastEvents = await loadLastEventBySession(db as never, sessions.map((s) => s.id));
  for (const s of sessions) {
    if (!s.workerId) continue;
    const have = out.get(s.workerId);
    if (have && have.startedAt.getTime() >= s.startedAt.getTime()) continue;
    out.set(s.workerId, { startedAt: s.startedAt, activityAt: sessionActivityAt(s, lastEvents.get(s.id)) });
  }
  return out;
}

async function teamCheckStatuses(db: PrismaClient, appId: string, workerIds: string[], now: Date) {
  // Dynamic: resolvers.teamChat imports modules that import this one.
  const { locateTeamChatChannelOfApp } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  const channel = await locateTeamChatChannelOfApp(db, appId);
  return loadWorkerCheckStatuses(db, { appId, teamChannelId: channel?.channelId ?? null, workerIds, now });
}

/** The age in seconds of the oldest queued task (pending, not blocked, no assignee: the matcher's own queue), counted from its queueing and floored. */
async function oldestQueuedSeconds(db: PrismaClient, appId: string, floorAt: Date | null, now: Date): Promise<number | null> {
  const [row] = await db.$queryRaw<{ since: Date | null }[]>`
    SELECT min(GREATEST(COALESCE(released_at, created_at), created_at)) AS since
    FROM agent_tasks
    WHERE app_id = ${appId} AND status = 'pending' AND blocked = false AND assignee_worker_id IS NULL AND assignee_user_id IS NULL`;
  if (!row?.since) return null;
  const since = Math.max(new Date(row.since).getTime(), floorAt?.getTime() ?? -Infinity);
  return Math.max(0, Math.floor((now.getTime() - since) / 1000));
}

/**
 * Whether one App's team is dark at `now`, with the evidence. Read-only: it writes nothing, so the read door and the
 * evaluator share one derivation.
 */
export async function teamDarkOf(db: PrismaClient, app: AppRow, now: Date, /** Read here when left out; a pass reads it once for all its Apps. */ lastGapEnd?: Date | null): Promise<TeamDarkState> {
  const windowSeconds = teamDarkWindowSeconds(app);
  // #8878 (plan 4.4): a derived Worker whose licence the App cannot use is not on the team teamHealth reports (BLIND, #9144).
  const hidden = [...(await unlicensedDerivedWorkerIds(db, app.id))];
  const workers = await db.worker.findMany({ where: { appId: app.id, retiredAt: null, ...(hidden.length ? { id: { notIn: hidden } } : {}) }, select: { id: true, role: true, reportsToWorkerId: true, retiredAt: true }, orderBy: { id: 'asc' } });
  const leadIds = computeLeadIds(workers);
  const base: TeamDarkState = { dark: false, reason: null, windowSeconds, workers: workers.map((w) => ({ workerId: w.id, role: w.role, oldestWakeAgeSeconds: null })), darkWorkerIds: [], waitingSeconds: null };
  if (workers.length === 0) return base;
  const ids = workers.map((w) => w.id);
  const gapEnd = lastGapEnd === undefined ? await loadLastGapEnd(db) : lastGapEnd;
  // #7092: with no open session every status is NO_SESSION: no worker is exempt by it and none has a `resumedAt`.
  const anyOpen = await anyOpenSession(db, ids);
  const statuses = anyOpen ? await teamCheckStatuses(db, app.id, ids, now) : null;
  const shed = await midShedWorkers(db, ids, now);
  const counted = workers.filter((w) => {
    if (shed.has(w.id)) return false;
    if (statuses === null) return true;
    const st = statuses.get(w.id);
    return st !== undefined && !(st.status === 'PENDING' && st.pendingReason && EXEMPT_PENDING.has(st.pendingReason));
  });
  const countedIds = new Set(counted.map((w) => w.id));
  // Every age, however small: the window is applied below, and teamHealth shows each worker's own age.
  const ages = await unackedWakeAges(db, app, new Map(counted.map((w) => [w.id, statuses?.get(w.id)?.resumedAt ?? null])), -1, now, gapEnd);
  // From the same answer as the statuses: a session opened since counts from the next pass, with its `resumedAt`.
  const activity: Awaited<ReturnType<typeof liveSessionActivity>> = anyOpen ? await liveSessionActivity(db, ids, now) : new Map();

  const darkWorkerIds: string[] = [];
  let reason: TeamDarkReason | null = null;
  for (const w of counted) {
    const hasLive = activity.has(w.id);
    const age = ages.get(w.id) ?? null;
    if (countsUnderWakeCondition(leadIds.has(w.id), hasLive) && age !== null && age > windowSeconds) {
      darkWorkerIds.push(w.id);
      reason ??= 'wake-unacked';
      continue;
    }
    // A lead whose live session has shown no turn since it started or was relaunched is dark on its own account.
    const live = activity.get(w.id);
    if (leadIds.has(w.id) && live && live.activityAt.getTime() - live.startedAt.getTime() <= NO_TURN_TOLERANCE_MS) {
      const from = Math.max(live.startedAt.getTime(), statuses?.get(w.id)?.resumedAt?.getTime() ?? -Infinity, gapEnd?.getTime() ?? -Infinity);
      if ((now.getTime() - from) / 1000 > windowSeconds) {
        darkWorkerIds.push(w.id);
        reason ??= 'no-turn';
      }
    }
  }

  // (b): work waiting while no worker of the App has been driven inside the window.
  const queued = await oldestQueuedSeconds(db, app.id, gapEnd, now);
  const wakeWaiting = [...ages].filter(([id]) => countedIds.has(id)).map(([, a]) => a);
  const waits = [...wakeWaiting, ...(queued === null ? [] : [queued])];
  const waitingSeconds = waits.length ? Math.max(...waits) : null;
  if (reason === null && waitingSeconds !== null && waitingSeconds > windowSeconds) {
    if ((await activeInsideWindow(db, ids, windowSeconds, now)).size === 0) reason = 'work-waiting';
  }

  return {
    dark: reason !== null,
    reason,
    windowSeconds,
    workers: workers.map((w) => ({ workerId: w.id, role: w.role, oldestWakeAgeSeconds: ages.get(w.id) ?? null })),
    darkWorkerIds,
    waitingSeconds,
  };
}

/** The evidence a state's alarm carries: counts and ages only. */
export function evidenceOf(state: TeamDarkState): TeamDarkEvidence {
  if (state.reason === null) throw new Error('evidenceOf: the team is not dark');
  const ages = state.workers.map((w) => w.oldestWakeAgeSeconds).filter((a): a is number => a !== null);
  return {
    reason: state.reason,
    workerCount: state.workers.length,
    darkWorkerCount: state.darkWorkerIds.length,
    oldestWakeAgeSeconds: ages.length ? Math.max(...ages) : null,
    waitingSeconds: state.waitingSeconds,
    windowSeconds: state.windowSeconds,
  };
}

/**
 * Open the App's episode and raise its `team.dark` alarm, in one transaction. Null when the App already has an open
 * episode (the unique index decides a race) or is no longer installed. Exported for the race pin.
 */
export async function raiseTeamDark(db: PrismaClient, appId: string, evidence: TeamDarkEvidence, now: Date): Promise<string | null> {
  try {
    return await db.$transaction(async (tx): Promise<string | null> => {
      // #3774's fence: uninstallApp / deleteApp hold `apps FOR UPDATE`, so this waits for one in flight and sees its commit.
      const live = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM apps WHERE id = ${appId} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (live.length === 0) return null;
      const eventId = generateId();
      const payload: Prisma.InputJsonObject = {
        reason: evidence.reason,
        windowMinutes: evidence.windowSeconds / 60,
        workerCount: evidence.workerCount,
        darkWorkerCount: evidence.darkWorkerCount,
        oldestWakeAgeSeconds: evidence.oldestWakeAgeSeconds,
        waitingSeconds: evidence.waitingSeconds,
      };
      // No task, no subject worker, an empty chain: it wakes nobody and is routed to no owner (cor:agt:050:34).
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${appId}, ${TEAM_DARK_EVENT_TYPE}, NULL, NULL, 'alarm', '[]'::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, NULL)`;
      // The one-open-episode-per-App index decides a race: the loser's insert fails and this transaction rolls back.
      await tx.teamDarkEpisode.create({ data: { appId, eventId, openedAt: now } });
      return eventId;
    }, { timeout: 30_000, maxWait: 10_000 });
  } catch (err) {
    if (isSerializationFailure(err)) return null;
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null; // another pass opened it
    throw err;
  }
}

class EpisodeAlreadyEnded extends Error {}

/**
 * End the open episode `episodeId` and record its one `team.recovered`, in one transaction. The close is a guarded update
 * on the still-open row, and the event is written first inside the same transaction, so a pass that lost the race rolls
 * its event back: exactly one `team.recovered` per episode. Null when another pass already ended it.
 */
export async function recoverTeamDark(db: PrismaClient, appId: string, episodeId: string, openedAt: Date, evidence: Pick<TeamDarkEvidence, 'workerCount'>, now: Date): Promise<string | null> {
  try {
    return await db.$transaction(async (tx): Promise<string | null> => {
      const eventId = generateId();
      // Never before the open: another instance's clock may run behind, and the row's CHECK needs ended >= opened.
      const endedAt = openedAt > now ? openedAt : now;
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${appId}, ${TEAM_RECOVERED_EVENT_TYPE}, NULL, NULL, NULL, NULL,
                ${JSON.stringify({ workerCount: evidence.workerCount, darkSeconds: Math.max(0, Math.floor((endedAt.getTime() - openedAt.getTime()) / 1000)) })}::jsonb,
                ${toNaiveUtc(endedAt)}::timestamp, NULL)`;
      const { count } = await tx.teamDarkEpisode.updateMany({ where: { id: episodeId, endedAt: null }, data: { endedAt, recoveredEventId: eventId } });
      if (count === 0) throw new EpisodeAlreadyEnded();
      return eventId;
    }, { timeout: 30_000, maxWait: 10_000 });
  } catch (err) {
    if (err instanceof EpisodeAlreadyEnded) return null;
    if (isSerializationFailure(err)) return null;
    throw err;
  }
}

/**
 * One pass: end the open episode of each App whose team is no longer dark (one `team.recovered`), and open one (with its
 * alarm) for each App whose team is dark and has none. Returns the ids of the alarms this pass raised.
 */
export async function evaluateTeamDark(db: PrismaClient, now = new Date()): Promise<string[]> {
  const raised: string[] = [];
  const evaluated = new Set<string>();
  // An App gone from the live set has no team left to be dark: its open episodes end (no recovery is recorded for a team
  // that was deleted rather than cured).
  await db.$executeRaw`
    UPDATE team_dark_episodes e SET ended_at = GREATEST(e.opened_at, ${toNaiveUtc(now)}::timestamp)
    WHERE e.ended_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM apps a WHERE a.id = e.app_id AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL)`;
  const apps = await db.app.findMany({
    where: { deletedAt: null, uninstalledAt: null, OR: [{ workers: { some: { retiredAt: null } } }, { teamDarkEpisodes: { some: { endedAt: null } } }] },
    select: { id: true, organizationId: true, ownerUserId: true, teamDarkWindowSeconds: true },
  });
  const gapEnd = apps.length > 0 ? await loadLastGapEnd(db) : null;
  for (const app of apps) {
    try {
      // Read BEFORE deriving (darkWorker.ts's order): a pass can end only an episode that existed when its derivation
      // began, so one a concurrent pass opened since, on a newer snapshot, is left to that pass's successors.
      const open = await db.teamDarkEpisode.findFirst({ where: { appId: app.id, endedAt: null }, select: { id: true, openedAt: true } });
      const state = await teamDarkOf(db, app, now, gapEnd);
      recordTeamHealthPass(app.id, now, state.workers);
      evaluated.add(app.id);
      if (open && !state.dark) {
        await recoverTeamDark(db, app.id, open.id, open.openedAt, { workerCount: state.workers.length }, now);
      } else if (!open && state.dark) {
        const id = await raiseTeamDark(db, app.id, evidenceOf(state), now);
        if (id) raised.push(id);
      }
    } catch (err) {
      console.error(`[team-dark] evaluating App ${app.id} failed:`, err);
    }
  }
  // An App this pass did not evaluate (gone, no workers left, or its evaluation failed) keeps no answer from an older one.
  for (const appId of lastPassOf.keys()) if (!evaluated.has(appId)) lastPassOf.delete(appId);
  return raised;
}

/**
 * #7107 — the evaluator's last pass per App, in this process, for `teamHealth` to serve (Logan, team chat #189401). Each pass
 * already derives every worker's oldest unacknowledged wake (the whole wake engine, about a second on a 130-worker App);
 * the portal's banner polls `teamHealth` every 15 s from each open tab, so the read serves the pass instead of deriving it
 * again. Every server process runs the evaluator loop (taskStallEvaluator.ts), so each holds its own Apps' passes.
 */
const lastPassOf = new Map<string, { at: Date; workers: TeamHealthWorker[] }>();
/** When the live fallback was last logged per App: once per cadence, so a tab polling every 15 s does not flood the log. */
const lastFallbackWarnOf = new Map<string, number>();

/** The evaluator's cadence (`startTaskStallEvaluatorLoop`'s default); a pass older than two of them is not served. */
export const TEAM_HEALTH_PASS_CADENCE_MS = 60_000;
export const TEAM_HEALTH_PASS_MAX_AGE_MS = 2 * TEAM_HEALTH_PASS_CADENCE_MS;

function recordTeamHealthPass(appId: string, at: Date, workers: TeamHealthWorker[]): void {
  // A copy: the pass's own objects are never shared with a reader.
  lastPassOf.set(appId, { at, workers: workers.map((w) => ({ ...w })) });
}

/** Test seam: forget every recorded pass. */
export function forgetTeamHealthPasses(): void {
  lastPassOf.clear();
  lastFallbackWarnOf.clear();
}

/**
 * `Query.teamHealth` (cor:agt:050:34): whether the team is dark (an open episode), the episode's start, and for each
 * worker the age of its oldest unacknowledged wake. The caller's right to read is the resolver's gate, not this function's.
 *
 * #7107 (Logan, team chat #189401): the workers' ages come from the evaluator's last pass in this process, each advanced
 * to `now`, so an acknowledgement shows at the next pass (up to a minute late); `asOf` names that pass. With no pass
 * from the last two cadences (none since boot, the loop disabled, or a stalled pass) the state is derived for this
 * call, as before, `live: true`, and the fallback is logged. The episode and the window are always read now.
 */
export async function teamHealthView(db: PrismaClient, caller: Omit<AppRow, 'teamDarkWindowSeconds'>, now = new Date()) {
  // The caller-gated row does not carry the window: read it here, once, so no caller can forget it.
  const { teamDarkWindowSeconds: window } = await db.app.findUniqueOrThrow({ where: { id: caller.id }, select: { teamDarkWindowSeconds: true } });
  const app: AppRow = { ...caller, teamDarkWindowSeconds: window };
  const pass = lastPassOf.get(app.id);
  const served = pass && now.getTime() - pass.at.getTime() <= TEAM_HEALTH_PASS_MAX_AGE_MS && pass.at.getTime() <= now.getTime() ? pass : null;
  const lastWarn = lastFallbackWarnOf.get(app.id);
  if (!served && (lastWarn === undefined || Math.abs(now.getTime() - lastWarn) >= TEAM_HEALTH_PASS_CADENCE_MS)) {
    lastFallbackWarnOf.set(app.id, now.getTime());
    console.warn(`[team-health] no evaluator pass for App ${app.id} in the last ${TEAM_HEALTH_PASS_MAX_AGE_MS / 1000} s (last: ${pass ? pass.at.toISOString() : 'none'}); deriving live`);
  }
  const [open, workers] = await Promise.all([
    db.teamDarkEpisode.findFirst({ where: { appId: app.id, endedAt: null }, select: { openedAt: true } }),
    served ? advancedWorkers(served, now) : teamDarkOf(db, app, now).then((s) => s.workers),
  ]);
  return {
    appId: app.id, dark: open !== null, episodeStart: open?.openedAt ?? null, windowSeconds: teamDarkWindowSeconds(app), workers,
    asOf: served ? served.at : now, live: !served,
  };
}

/** A pass's workers with each age moved on to `now`: an unacknowledged wake has aged by the time since the pass. */
function advancedWorkers(pass: { at: Date; workers: TeamHealthWorker[] }, now: Date): TeamHealthWorker[] {
  const since = Math.floor((now.getTime() - pass.at.getTime()) / 1000);
  return pass.workers.map((w) => ({ ...w, oldestWakeAgeSeconds: w.oldestWakeAgeSeconds === null ? null : w.oldestWakeAgeSeconds + since }));
}
