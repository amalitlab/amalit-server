/**
 * #4233 (S10 of the Team on Orca epic, #4229) — sweep observability: the per-run record and the stale-sweep alarm. Proposed spec wording is drafted by Vera; nothing here mints a citation.
 *
 * RECORD. A host's sweep (every minute, `amalit team host up --apply`) reports each run once through `recordHostSweepRun`:
 * its own run token, start and end, mode (OBSERVE or APPLY), the counts planned/applied/skipped/failed, and at most 50
 * per-worker lines, each a worker token, an outcome and a reason CODE. No free text is accepted anywhere, so a host key can
 * put nothing but tokens and numbers into a record. The whole report is validated before anything
 * is written; a malformed one stores nothing. A replay of the same run token is the same row and changes nothing.
 *
 * NO POST (#6057, Holger 2026-12-07: "sweep summaries stop"): a run writes nothing in the team chat. It is read through
 * `hostSweepRuns`.
 *
 * ONE ALARM. A host of an App whose sweep mode is OBSERVE or APPLY whose newest run was recorded more than five minutes ago
 * raises ONE `alarm.stale-sweep` per episode, to the App's managers (the chain with no reporting line: `appManagerUserIds`).
 * The episode (`host_sweep_episodes`) de-duplicates it and ends when the host records its next run, or when the mode goes
 * OFF. A host that never ran is judged from the later of its registration and the last change of the mode, so switching
 * the mode on does not alarm in the same minute.
 */

import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { appManagerUserIds } from '../../../platform/lib/auth/appManagement.js';
import { generateId } from '../../../../shared/lib/id.js';
import { toNaiveUtc } from '../../../platform/lib/sessionActivity.js';
import { isSerializationFailure } from '../../../../shared/lib/agentTasks/serializationFailure.js';
import type { DbClient } from '../../../../shared/integrations/db/dbClient.js';

export const STALE_SWEEP_EVENT_TYPE = 'alarm.stale-sweep';
/** A host's sweep is stale when the server last recorded a run for it this long ago (the server's clock, never the host's). */
export const STALE_SWEEP_WINDOW_MINUTES = 5;
/** The most per-worker lines a run record keeps. */
export const SWEEP_RUN_MAX_LINES = 50;
/** How far ahead of the server clock a host's run end may be (clock skew), and the longest a run may take. */
export const SWEEP_RUN_MAX_SKEW_MS = 2 * 60_000;
export const SWEEP_RUN_MAX_DURATION_MS = 60 * 60_000;
const COUNT_MAX = 1_000_000;

export type SweepOutcome = 'APPLIED' | 'SKIPPED' | 'FAILED';
const OUTCOMES: readonly SweepOutcome[] = ['APPLIED', 'SKIPPED', 'FAILED'];

export type SweepRunLine = { worker: string; outcome: SweepOutcome; reason: string };
export type SweepRunInput = {
  runId: string;
  /** The DateTime scalar hands a resolver an ISO string; a Date is accepted for direct callers. */
  startedAt: Date | string;
  endedAt: Date | string;
  mode: string;
  planned: number;
  applied: number;
  skipped: number;
  failed: number;
  lines?: { worker: string; outcome: string; reason: string }[] | null;
};
export type CheckedSweepRun = {
  runKey: string;
  startedAt: Date;
  endedAt: Date;
  mode: 'OBSERVE' | 'APPLY';
  planned: number;
  applied: number;
  skipped: number;
  failed: number;
  lines: SweepRunLine[];
};

const RUN_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const WORKER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Validate a run report as a whole. Returns the cleaned run, or the one message that says what is wrong. */
export function validateSweepRun(input: SweepRunInput, now: Date): { ok: true; run: CheckedSweepRun } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (!input || typeof input.runId !== 'string' || !RUN_KEY.test(input.runId)) return fail('runId is a token of 1 to 64 letters, digits and . _ : -.');
  if (input.mode !== 'OBSERVE' && input.mode !== 'APPLY') return fail('mode is OBSERVE or APPLY: a sweep in mode OFF acts on nothing and records nothing.');
  const toDate = (v: unknown): Date | null => {
    const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d : null;
  };
  const startedAt = toDate(input.startedAt);
  const endedAt = toDate(input.endedAt);
  if (!startedAt || !endedAt) return fail('startedAt and endedAt are required timestamps.');
  if (endedAt.getTime() < startedAt.getTime()) return fail('endedAt is not before startedAt.');
  if (endedAt.getTime() - startedAt.getTime() > SWEEP_RUN_MAX_DURATION_MS) return fail('A run lasts at most one hour.');
  if (endedAt.getTime() > now.getTime() + SWEEP_RUN_MAX_SKEW_MS) return fail('endedAt is more than two minutes ahead of the server.');
  const counts = {} as Record<'planned' | 'applied' | 'skipped' | 'failed', number>;
  for (const k of ['planned', 'applied', 'skipped', 'failed'] as const) {
    const v = input[k];
    if (!Number.isInteger(v) || v < 0 || v > COUNT_MAX) return fail(`${k} is a whole number from 0 to ${COUNT_MAX}.`);
    counts[k] = v;
  }
  const raw = input.lines ?? [];
  if (!Array.isArray(raw)) return fail('lines is a list.');
  if (raw.length > SWEEP_RUN_MAX_LINES) return fail(`A run carries at most ${SWEEP_RUN_MAX_LINES} worker lines.`);
  const lines: SweepRunLine[] = [];
  for (const l of raw) {
    if (!l || typeof l.worker !== 'string' || !WORKER_TOKEN.test(l.worker)) return fail('A line names its worker as a token.');
    if (!OUTCOMES.includes(l.outcome as SweepOutcome)) return fail('A line outcome is APPLIED, SKIPPED or FAILED.');
    if (typeof l.reason !== 'string' || !REASON_CODE.test(l.reason)) return fail('A line reason is a code: capital letters, digits and underscores.');
    lines.push({ worker: l.worker, outcome: l.outcome as SweepOutcome, reason: l.reason });
  }
  return { ok: true, run: { runKey: input.runId, startedAt, endedAt, mode: input.mode, ...counts, lines } };
}

export type RecordedRun = { id: string; created: boolean };

/**
 * Store a run inside the caller's transaction (the host-key gate has run). A replayed run token is the existing row. Ends the
 * host's open stale-sweep episode: the host has swept. Returns whether this call created the row.
 */
export async function insertSweepRun(tx: Prisma.TransactionClient, appId: string, hostId: string, run: CheckedSweepRun): Promise<RecordedRun> {
  // Shares the registration row with the stale-sweep raise (which holds it FOR UPDATE while it re-reads and opens the episode):
  // a run either commits before the raise re-reads, so it is seen, or waits for the raise and then ends the episode (#4255 Braxton P3-2).
  await tx.$queryRaw`SELECT id FROM host_registrations WHERE app_id = ${appId} AND host_id = ${hostId} FOR SHARE`;
  const id = generateId();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO host_sweep_runs (id, app_id, host_id, run_key, started_at, ended_at, mode, planned, applied, skipped, failed, lines, recorded_at)
    VALUES (${id}, ${appId}, ${hostId}, ${run.runKey}, ${toNaiveUtc(run.startedAt)}::timestamp, ${toNaiveUtc(run.endedAt)}::timestamp,
            ${run.mode}::"SweepMode", ${run.planned}, ${run.applied}, ${run.skipped}, ${run.failed}, ${JSON.stringify(run.lines)}::jsonb, (now() AT TIME ZONE 'UTC'))
    ON CONFLICT (app_id, host_id, run_key) DO NOTHING
    RETURNING id`;
  if (rows.length === 0) {
    const [existing] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM host_sweep_runs WHERE app_id = ${appId} AND host_id = ${hostId} AND run_key = ${run.runKey}`;
    return { id: existing!.id, created: false };
  }
  // The host has swept: its stale-sweep episode, if any, is over (on the database clock, which `opened_at` was written on).
  await tx.$executeRaw`UPDATE host_sweep_episodes SET ended_at = GREATEST(opened_at, (now() AT TIME ZONE 'UTC')) WHERE app_id = ${appId} AND host_id = ${hostId} AND ended_at IS NULL`;
  return { id, created: true };
}

/** Open one episode and raise its alarm, in one transaction. Null when the host already has an open episode or is no longer stale. */
async function raise(db: PrismaClient, app: { id: string; organizationId: string | null; ownerUserId: string | null }, hostId: string, now: Date): Promise<string | null> {
  try {
    return await db.$transaction(async (tx): Promise<string | null> => {
      const [live] = await tx.$queryRaw<{ mode: string }[]>`
        SELECT sweep_mode::text AS mode FROM apps WHERE id = ${app.id} AND deleted_at IS NULL AND uninstalled_at IS NULL FOR SHARE`;
      if (!live || live.mode === 'OFF') return null;
      await tx.$queryRaw`SELECT id FROM host_registrations WHERE app_id = ${app.id} AND host_id = ${hostId} FOR UPDATE`;
      // Judged again here, in the transaction that opens the episode: a run recorded since the pass read is seen now.
      const last = await lastActivity(tx, app.id, hostId);
      if (!last || now.getTime() - last.at.getTime() <= STALE_SWEEP_WINDOW_MINUTES * 60_000) return null;
      const managers = await appManagerUserIds(tx, app);
      const chainJson = managers.map((userId) => ({ userId, via: 'manager' }));
      const eventId = generateId();
      const payload: Prisma.InputJsonObject = {
        reason: 'stale-sweep',
        hostId,
        mode: live.mode,
        windowMinutes: STALE_SWEEP_WINDOW_MINUTES,
        lastRunAt: last.run ? last.at.toISOString() : null,
      };
      await tx.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, subject_worker_id, severity, chain, payload, created_at, episode_start)
        VALUES (${eventId}, ${app.id}, ${STALE_SWEEP_EVENT_TYPE}, NULL, NULL, 'alarm', ${JSON.stringify(chainJson)}::jsonb,
                ${JSON.stringify(payload)}::jsonb, ${toNaiveUtc(now)}::timestamp, NULL)`;
      // The one-open-episode-per-host index decides a race: the loser's insert fails and this transaction rolls back.
      await tx.hostSweepEpisode.create({ data: { appId: app.id, hostId, eventId, openedAt: now } });
      const windowMs = STALE_SWEEP_WINDOW_MINUTES * 60_000;
      await tx.agentTeamAlarmSchedule.createMany({
        data: managers.map((_, i) => ({ eventId, chainIndex: i, dueAt: new Date(now.getTime() + i * windowMs), wokenAt: i === 0 ? now : null })),
      });
      return eventId;
    // READ COMMITTED on purpose (#4255 Braxton P3-2): the registration lock above is the fence against a run committing now, and a
    // snapshot taken before its wait would not see that run. The one-open-episode index decides a duplicate race.
    }, { timeout: 30_000, maxWait: 10_000 });
  } catch (err) {
    if (isSerializationFailure(err)) return null;
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null;
    throw err;
  }
}

/**
 * The clock a host's staleness runs from: when the server last RECORDED a run for it (the host's own `ended_at` is its clock, which may be wrong: #4255 Braxton P2-1); with no run, the later of its registration and the App's
 * latest sweep-mode change. `run` says which. Null when the host has no registration.
 */
async function lastActivity(db: DbClient, appId: string, hostId: string): Promise<{ at: Date; run: boolean } | null> {
  const [row] = await db.$queryRaw<{ lastRun: Date | null; registeredAt: Date | null; modeChangedAt: Date | null }[]>`
    SELECT (SELECT MAX(recorded_at) FROM host_sweep_runs WHERE app_id = ${appId} AND host_id = ${hostId}) AS "lastRun",
           (SELECT registered_at FROM host_registrations WHERE app_id = ${appId} AND host_id = ${hostId}) AS "registeredAt",
           (SELECT MAX(created_at) FROM agent_team_events WHERE app_id = ${appId} AND type = 'team.sweep-mode-changed') AS "modeChangedAt"`;
  if (!row) return null;
  // The latest of the last recorded run and the last change of the App's sweep mode: a host that ran yesterday, whose App went
  // OFF and was switched on again now, gets the grace of a fresh switch-on and not an alarm in the same minute (#4255 Diego).
  // A host that never ran counts from its registration instead.
  const base = row.lastRun ?? row.registeredAt;
  if (!base) return null;
  return { at: new Date(Math.max(base.getTime(), row.modeChangedAt?.getTime() ?? 0)), run: row.lastRun !== null };
}

/**
 * One pass. Ends the open episodes whose App went OFF or whose host swept since, then opens one for each host of an
 * OBSERVE or APPLY App that is stale and has none. Returns the ids of the alarms this pass raised.
 */
export async function evaluateStaleSweeps(db: PrismaClient, now = new Date()): Promise<string[]> {
  const raised: string[] = [];
  const nowNaive = toNaiveUtc(now);
  // An App whose mode went OFF (or that is gone from the live set) no longer has a sweep to go stale.
  await db.$executeRaw`
    UPDATE host_sweep_episodes e SET ended_at = GREATEST(e.opened_at, ${nowNaive}::timestamp)
    WHERE e.ended_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM apps a WHERE a.id = e.app_id AND a.sweep_mode <> 'OFF' AND a.deleted_at IS NULL AND a.uninstalled_at IS NULL)`;
  // A host that swept since the episode opened (a run recorded in another instance's transaction, say).
  await db.$executeRaw`
    UPDATE host_sweep_episodes e SET ended_at = GREATEST(e.opened_at, ${nowNaive}::timestamp)
    WHERE e.ended_at IS NULL AND EXISTS (
      SELECT 1 FROM host_sweep_runs r WHERE r.app_id = e.app_id AND r.host_id = e.host_id AND r.recorded_at > e.opened_at)`;
  const apps = await db.app.findMany({
    where: { deletedAt: null, uninstalledAt: null, sweepMode: { in: ['OBSERVE', 'APPLY'] } },
    select: { id: true, organizationId: true, ownerUserId: true },
  });
  for (const app of apps) {
    try {
      const hosts = await db.hostRegistration.findMany({ where: { appId: app.id }, select: { hostId: true } });
      const open = new Set((await db.hostSweepEpisode.findMany({ where: { appId: app.id, endedAt: null }, select: { hostId: true } })).map((e) => e.hostId));
      for (const { hostId } of hosts) {
        if (open.has(hostId)) continue;
        try {
          const last = await lastActivity(db, app.id, hostId);
          if (!last || now.getTime() - last.at.getTime() <= STALE_SWEEP_WINDOW_MINUTES * 60_000) continue;
          const id = await raise(db, app, hostId, now);
          if (id) raised.push(id);
        } catch (err) {
          console.error(`[stale-sweep] raising the alarm for host ${hostId} failed:`, err);
        }
      }
    } catch (err) {
      console.error(`[stale-sweep] evaluating App ${app.id} failed:`, err);
    }
  }
  return raised;
}
