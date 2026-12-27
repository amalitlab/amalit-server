/**
 * #6367 (hrn:node:hadronmemory.com:specs:cor:agt:070:01, :04, :07; hrn:node:hadronmemory.com:specs:cor:api:120:04): the
 * ONE read of which host runs which worker. `hostSetup` holds the placements but no liveness, `hostRegistrations` the
 * liveness and each host's workers but no placements, `agentTeamHosts` hosts without workers; this joins the three per
 * worker.
 *
 * ROWS. One per worker of the App that is not retired and is either placed on at least one host (a
 * `HostWorkerAssignment`) or listed by any registration of the App: live, lapsed, stamped lost, or ended by removal.
 * A removed host keeps its registration (its stamped `lostAt` and its worker list) but loses its placements
 * (`endRemovedHost`), so it can appear ONLY as a registered-only host; and under `HOST` (placement is only a record) a
 * lost host shows there too. Rows come in `workerId` order and are paged by the caller.
 *
 * THE TWO HOST LISTS of a row are each bounded at {@link HOST_LIST_CAP} in `hostId` order, with the real total and a
 * `truncated` flag, so a cap is never silent (cor:api:120:04, cor:api:040:02). The cap is applied in SQL
 * (`row_number() OVER (PARTITION BY worker)`), so the work is bounded by the page, not by the App's host count.
 *   - placed: the worker's assignments, with the assigned workdir and family, and the placed host's registration state;
 *   - registered-only: hosts whose registration lists the worker where it is NOT placed, with the family it listed.
 *
 * LIVENESS AND `lostAt` are read, never invented: `live` is `isRegistrationLive` now (the App's lapse count), and
 * `lostAt` is the stored `HostRegistration.lostAt`, returned as is (stamped by the lost-host sweep and by host removal,
 * cleared by a refresh). A host whose lapse window has passed but whose stamp the sweep has not yet written reads
 * `live: false, lostAt: null`. A placed host that never registered reads `live: false` with no `refreshedAt`.
 *
 * A HOST KEY (`ownHostId`) reads only its own host: only the workers its host is placed on or lists, and in each row
 * only that host. Nothing here names another host to it, in a total or in a count.
 *
 * Reads only: nothing is written, and no lock is taken (the caller runs it on one repeatable-read snapshot).
 */

import { workerDisplayName } from '../../../platform/lib/workerDisplayName.js';
import { Prisma } from '../../../../generated/prisma/index.js';
import { composeWorkerUrn } from '../../../../shared/lib/entityRef/workerUrn.js';
import { normalizeUrnForLookup } from '../../../../shared/lib/urn.js';
import { HOST_LAPSE_CHECK_INS_DEFAULT, isRegistrationLive } from '../agentTasks/hosts.js';

import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';

/** At most this many hosts in each of a row's two lists (then `truncated` and the real total). */
export const HOST_LIST_CAP = 50;

export type HostWorkerViewPlacedHost = {
  hostId: string;
  label: string;
  workdir: string;
  family: string;
  live: boolean;
  /** Null for a placed host that never registered. */
  refreshedAt: Date | null;
  lostAt: Date | null;
};

export type HostWorkerViewRegisteredHost = {
  hostId: string;
  label: string;
  /** The family the host listed the worker under. */
  family: string;
  live: boolean;
  refreshedAt: Date;
  lostAt: Date | null;
};

export type HostWorkerViewRow = {
  workerId: string;
  workerName: string;
  /**
   * #6922 (hrn:node:hadronmemory.com:specs:cor:urn:010:01): the worker's URN, composed from its stored slug (never its name).
   * Null when the App's URN cannot be composed, as `Worker.urn` is. A string only: a nested Worker would open the worker's
   * other fields to a host key.
   */
  workerUrn: string | null;
  placedHosts: HostWorkerViewPlacedHost[];
  placedHostsTotal: number;
  placedHostsTruncated: boolean;
  registeredOnly: HostWorkerViewRegisteredHost[];
  registeredOnlyTotal: number;
  registeredOnlyTruncated: boolean;
};

/** Null, never a throw, when the App's URN is missing or malformed: one bad App must not fail the page. */
function workerUrnOf(appUrn: string | null | undefined, slug: string): string | null {
  if (!appUrn) return null;
  try { return composeWorkerUrn(normalizeUrnForLookup(appUrn), slug); } catch { return null; }
}

type PlacedRaw = { workerId: string; hostId: string; workdir: string; family: string; total: number };
type RegisteredRaw = { workerId: string; hostId: string; family: string; total: number };

/**
 * One page of the view and the real number of rows. `take` 0 reads the count only. `ownHostId` narrows to a host key's
 * own host (see the file header).
 */
export async function loadHostWorkerView(
  db: Db,
  appId: string,
  opts: { take: number; skip: number; ownHostId?: string },
  now: Date = new Date(),
): Promise<{ items: HostWorkerViewRow[]; total: number }> {
  const own = opts.ownHostId;
  const placedWhere: Prisma.HostWorkerAssignmentWhereInput = { appId, ...(own ? { hostId: own } : {}) };
  const listedWhere: Prisma.HostRegistrationWorkerWhereInput = { registration: { appId, ...(own ? { hostId: own } : {}) } };
  const where: Prisma.WorkerWhereInput = { appId, retiredAt: null, OR: [{ hostAssignments: { some: placedWhere } }, { launchableVia: { some: listedWhere } }] };

  const total = await db.worker.count({ where });
  if (opts.take === 0 || total === 0) return { items: [], total };
  const workers = await db.worker.findMany({ where, select: { id: true, name: true, slug: true }, orderBy: { id: 'asc' }, take: opts.take, skip: opts.skip });
  if (workers.length === 0) return { items: [], total };
  const ids = workers.map((w) => w.id);
  const appRow = await db.app.findUnique({ where: { id: appId }, select: { urn: true } });

  const placed = await db.$queryRaw<PlacedRaw[]>`
    SELECT "workerId", "hostId", workdir, family, total FROM (
      SELECT ha.worker_id AS "workerId", ha.host_id AS "hostId", ha.workdir, ha.family,
             row_number() OVER (PARTITION BY ha.worker_id ORDER BY ha.host_id) AS rn,
             (count(*) OVER (PARTITION BY ha.worker_id))::int AS total
      FROM host_worker_assignments ha
      WHERE ha.app_id = ${appId} AND ha.worker_id = ANY(${ids}::text[])
        ${own ? Prisma.sql`AND ha.host_id = ${own}` : Prisma.empty}
    ) t
    WHERE rn <= ${HOST_LIST_CAP}
    ORDER BY "workerId", "hostId"`;

  const registeredOnly = await db.$queryRaw<RegisteredRaw[]>`
    SELECT "workerId", "hostId", family, total FROM (
      SELECT hrw.worker_id AS "workerId", r.host_id AS "hostId", hrw.family,
             row_number() OVER (PARTITION BY hrw.worker_id ORDER BY r.host_id) AS rn,
             (count(*) OVER (PARTITION BY hrw.worker_id))::int AS total
      FROM host_registration_workers hrw
      JOIN host_registrations r ON r.id = hrw.registration_id
      WHERE r.app_id = ${appId} AND hrw.worker_id = ANY(${ids}::text[])
        ${own ? Prisma.sql`AND r.host_id = ${own}` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM host_worker_assignments ha
          WHERE ha.app_id = r.app_id AND ha.worker_id = hrw.worker_id AND ha.host_id = r.host_id)
    ) t
    WHERE rn <= ${HOST_LIST_CAP}
    ORDER BY "workerId", "hostId"`;

  // The registration state and the label of every host these rows name: bounded by the page (at most 200 rows x 2 x 50).
  const hostIds = [...new Set([...placed, ...registeredOnly].map((r) => r.hostId))];
  const [registrations, teamHosts, schedule] = await Promise.all([
    db.hostRegistration.findMany({
      where: { appId, hostId: { in: hostIds } },
      select: { hostId: true, label: true, refreshedAt: true, pollIntervalSeconds: true, lostAt: true },
    }),
    db.agentTeamHost.findMany({ where: { appId, hostId: { in: hostIds } }, select: { hostId: true, label: true } }),
    db.agentTaskStallSchedule.findUnique({ where: { appId }, select: { hostLapseCheckIns: true } }),
  ]);
  const checkIns = schedule?.hostLapseCheckIns ?? HOST_LAPSE_CHECK_INS_DEFAULT;
  const registration = new Map(registrations.map((r) => [r.hostId, r]));
  const teamLabel = new Map(teamHosts.map((h) => [h.hostId, h.label]));

  const items = workers.map((w): HostWorkerViewRow => {
    const placedRows = placed.filter((p) => p.workerId === w.id);
    const listedRows = registeredOnly.filter((p) => p.workerId === w.id);
    const placedTotal = placedRows[0]?.total ?? 0;
    const listedTotal = listedRows[0]?.total ?? 0;
    return {
      workerId: w.id,
      workerName: workerDisplayName(w, appRow?.urn ?? null),
      workerUrn: workerUrnOf(appRow?.urn, w.slug),
      placedHosts: placedRows.map((p) => {
        const reg = registration.get(p.hostId);
        return {
          hostId: p.hostId,
          label: reg?.label ?? teamLabel.get(p.hostId) ?? p.hostId,
          workdir: p.workdir,
          family: p.family,
          live: reg ? isRegistrationLive(reg, now, checkIns) : false,
          refreshedAt: reg?.refreshedAt ?? null,
          lostAt: reg?.lostAt ?? null,
        };
      }),
      placedHostsTotal: placedTotal,
      placedHostsTruncated: placedTotal > HOST_LIST_CAP,
      registeredOnly: listedRows.map((p) => {
        const reg = registration.get(p.hostId)!;
        return {
          hostId: p.hostId,
          label: reg.label,
          family: p.family,
          live: isRegistrationLive(reg, now, checkIns),
          refreshedAt: reg.refreshedAt,
          lostAt: reg.lostAt,
        };
      }),
      registeredOnlyTotal: listedTotal,
      registeredOnlyTruncated: listedTotal > HOST_LIST_CAP,
    };
  });
  return { items, total };
}
