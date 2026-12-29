/**
 * #9336 — which sessions a host may report the model of (hrn:node:hadronmemory.com:specs:cor:agt:070:04, Holger's QANY):
 * one its host started for the platform, or one of a worker the platform placed on that host. A host's own registration
 * is never proof, because the host writes that list itself; a placement counts only while the App uses platform
 * placements (`hostSetupSource` = `server`), and is only a record otherwise.
 *
 * The door and the read that hands the host its version both ask this, so a host sees the version of exactly the
 * sessions it may report on.
 */
import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';
import { loadHostAssignments, loadHostSetupSource } from './assignments.js';

export async function reportableSessionIds(
  db: Db,
  appId: string,
  hostId: string,
  sessions: { id: string; workerId: string | null; launchHostId: string | null }[],
): Promise<Set<string>> {
  const placed = (await loadHostSetupSource(db, appId)) === 'server'
    ? new Set((await loadHostAssignments(db, appId, hostId)).map((a) => a.workerId))
    : new Set<string>();
  return new Set(sessions.filter((s) => s.workerId !== null && (s.launchHostId === hostId || placed.has(s.workerId))).map((s) => s.id));
}

/** Each row with its open session's report version, where `hostId` may report on that session; null otherwise. */
export async function withModelReportVersions<T extends { openSessionId: string | null }>(
  db: Db,
  appId: string,
  hostId: string,
  rows: T[],
): Promise<(T & { modelReportVersion: string | null })[]> {
  const ids = rows.flatMap((r) => (r.openSessionId ? [r.openSessionId] : []));
  const sessions = ids.length === 0 ? [] : await db.session.findMany({
    where: { id: { in: ids }, appId },
    select: { id: true, workerId: true, launchHostId: true, modelReportVersion: true },
  });
  const mine = await reportableSessionIds(db, appId, hostId, sessions);
  const version = new Map(sessions.filter((s) => mine.has(s.id)).map((s) => [s.id, s.modelReportVersion]));
  return rows.map((r) => ({ ...r, modelReportVersion: (r.openSessionId && version.get(r.openSessionId)) || null }));
}
