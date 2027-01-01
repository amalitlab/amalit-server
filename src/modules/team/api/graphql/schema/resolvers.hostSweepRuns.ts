/**
 * #4233 (S10 of the Team on Orca epic, #4229) — the GraphQL surface of the sweep run record. The rules are
 * src/lib/agentTasks/sweepRuns.ts: what a run holds, and the stale-sweep alarm.
 *
 * WHO WRITES `recordHostSweepRun`: a host key only, for its own host (cor:agt:070:04); the use is recorded in the write's
 * transaction (cor:agt:070:07), a refusal in its own write after it.
 *
 * WHO READS `hostSweepRuns`: whoever reads the App's tasks and events (cor:agt:050:21), and a host key for ITS OWN host
 * only, as `hostDesiredState`: another host answers as one the App does not have.
 */

import type { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import { taskError, withReadableApp } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { asHost, recordingRefusal } from './resolvers.hostOperation.js';
import { appKeyCaller } from '../../../../platform/lib/appKeyScopes/scopes.js';
import { keyEverHeldHostOperate, keyHostId, recordHostKeyUse, recordHostKeyUseApart } from '../../../lib/hostOperations/hostKey.js';
import {
  insertSweepRun, validateSweepRun, type SweepRunInput, type SweepRunLine,
} from '../../../lib/agentTasks/sweepRuns.js';

const badInput = (message: string): GraphQLError => taskError('BAD_USER_INPUT', message);
const hostNotFound = (hostId: string): GraphQLError =>
  taskError('HOST_NOT_FOUND', 'No host with that id is registered in this App.'); // #5225: hostId not relayed

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

type Row = {
  id: string; hostId: string; runKey: string; startedAt: Date; endedAt: Date; mode: string;
  planned: number; applied: number; skipped: number; failed: number; lines: unknown; recordedAt: Date;
};
const project = (r: Row) => ({
  id: r.id, hostId: r.hostId, runId: r.runKey, startedAt: r.startedAt, endedAt: r.endedAt, mode: r.mode,
  planned: r.planned, applied: r.applied, skipped: r.skipped, failed: r.failed,
  lines: (Array.isArray(r.lines) ? r.lines : []) as SweepRunLine[], recordedAt: r.recordedAt,
});

/** The recording order, newest first, row id last so it is total. */
const SWEEP_RUN_ORDER = [{ recordedAt: 'desc' as const }, { id: 'desc' as const }];

/**
 * The access rules of `hostSweepRuns` and `hostSweepRunsPage` (#9341), judged in one place: a host key reads only its own
 * host (another host, an empty one and an unknown one answer the same HOST_NOT_FOUND, decided before the host is looked up);
 * the host must have a registration or a run in this App.
 */
async function requireKnownSweepHost(c: ContextBase, appId: string, hostId: string): Promise<void> {
  const key = appKeyCaller(c);
  if (key && (await keyEverHeldHostOperate(c.db, key.appKeyId)) && (await keyHostId(c.db, key)) !== hostId) throw hostNotFound(hostId);
  if (!hostId) throw hostNotFound(hostId);
  const known = await c.db.hostRegistration.findFirst({ where: { appId, hostId }, select: { id: true } })
    ?? await c.db.hostSweepRun.findFirst({ where: { appId, hostId }, select: { id: true } });
  if (!known) throw hostNotFound(hostId);
}

export const hostSweepRunQueries = {
  /** The newest runs of one host's sweep (see the file header for who reads it). */
  hostSweepRuns: (_: unknown, a: { appRef: string; hostId: string; limit?: number | null }, ctx: Context) =>
    recordingRefusal(ctx, 'read', null, async () => {
      const hostId = typeof a.hostId === 'string' ? a.hostId.trim() : '';
      if (a.limit != null && (!Number.isInteger(a.limit) || a.limit < 1 || a.limit > MAX_LIMIT)) throw badInput(`limit is 1 to ${MAX_LIMIT}.`);
      const limit = a.limit ?? DEFAULT_LIMIT;
      const out = await withReadableApp(ctx, a.appRef, async (c, app) => {
        await requireKnownSweepHost(c, app.id, hostId);
        const rows = await c.db.hostSweepRun.findMany({ where: { appId: app.id, hostId }, orderBy: SWEEP_RUN_ORDER, take: limit });
        return rows.map((r) => project(r as unknown as Row));
      });
      const key = appKeyCaller(ctx);
      if (key) await recordHostKeyUseApart(ctx.db, key, 'read', { count: out.length });
      return out;
    }),

  /**
   * #9341 (#2213 S5, cor:api:120:04): `hostSweepRuns` as a page. The same access refusals (HOST_NOT_FOUND, APP_NOT_FOUND and
   * the host-key rules, through `requireKnownSweepHost`), the same rows in the same order, with the real total. The page
   * clamps its size as every page does (a limit over 200 is 200, below 1 is 0): it refuses no size. A host key's read is
   * recorded apart with `count` = the rows on this page.
   */
  hostSweepRunsPage: (_: unknown, a: { appRef: string; hostId: string; limit?: number | null; offset?: number | null }, ctx: Context) =>
    recordingRefusal(ctx, 'read', null, async () => {
      const hostId = typeof a.hostId === 'string' ? a.hostId.trim() : '';
      const { take, skip } = pageArgs(a);
      const page = await withReadableApp(ctx, a.appRef, async (c, app) => {
        await requireKnownSweepHost(c, app.id, hostId);
        const where = { appId: app.id, hostId };
        const total = await c.db.hostSweepRun.count({ where });
        const rows = take === 0 ? [] : await c.db.hostSweepRun.findMany({ where, orderBy: SWEEP_RUN_ORDER, take, skip });
        return pageEnvelope(rows.map((r) => project(r as unknown as Row)), total, skip);
      }, false, undefined, { coherent: true });
      const key = appKeyCaller(ctx);
      if (key) await recordHostKeyUseApart(ctx.db, key, 'read', { count: page.items.length });
      return page;
    }),
};

export const hostSweepRunMutations = {
  /** A host records one run of its sweep. Validated whole before any write; a replayed run token is the same run. */
  recordHostSweepRun: async (_: unknown, { input }: { input: SweepRunInput & { appRef: string } }, ctx: Context) =>
    recordingRefusal(ctx, 'sweep', null, async () => {
      if (!input) throw badInput('input is required.');
      const checked = validateSweepRun(input, new Date());
      if (!checked.ok) throw badInput(checked.message);
      const row = await asHost(ctx, input.appRef, async (tx: Prisma.TransactionClient, app, host) => {
        const { id } = await insertSweepRun(tx, app.id, host.hostId, checked.run);
        await recordHostKeyUse(tx, host, 'sweep', { count: checked.run.lines.length });
        return tx.hostSweepRun.findUniqueOrThrow({ where: { id } });
      });
      return project(row as unknown as Row);
    }),
};
