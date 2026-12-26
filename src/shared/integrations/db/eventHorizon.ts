/**
 * amalit-server#8569: the commit-safe horizon of THIS database, the one expression every forward event read and the test
 * settle share (hrn:node:hadronmemory.com:specs:cor:agt:050:11, hrn:node:hadronmemory.com:specs:cor:agt:120).
 *
 * A forward reader serves only rows whose writing transaction id is below the horizon: every transaction that could still
 * add a row has an id at or above it, so nothing can later appear behind a served cursor (#4098). The horizon used to be
 * `pg_snapshot_xmin(pg_current_snapshot())`. Postgres computes that over every backend of the instance, whatever its
 * database, so a transaction held open in ANOTHER database held this database's events back, though it can never write
 * them. That is what stalled the test suite's horizon waits (#8569: every test worker and every concurrent run has a
 * database of its own on one shared instance).
 *
 * The horizon here starts from the same snapshot and drops only the transactions PROVEN to be in another database. Every
 * other one keeps holding, whatever the reason it is unknown:
 * - a transaction that committed between the snapshot and the read of `pg_stat_activity` (the commit race: it is in the
 *   snapshot and in no backend any more);
 * - a prepared transaction (in the snapshot, never in `pg_stat_activity`);
 * - a subtransaction id (`backend_xid` names only the top-level transaction);
 * - one in this database.
 * The reader's own transaction id (not in the snapshot's list) holds too, and `pg_snapshot_xmax` bounds it all. Production
 * runs one database, where nothing is ever proven to be elsewhere, so its horizon is unchanged.
 *
 * On a standby (`pg_is_in_recovery()`) the snapshot does not list the running transactions, so the horizon falls back to
 * the instance-wide `pg_snapshot_xmin`.
 *
 * `snap` must be the snapshot of the SAME statement that reads the events: every reader passes the default,
 * `pg_current_snapshot()` (STABLE: one snapshot per statement). A newer snapshot than the read's could skip an event. Only
 * the #8569 pins pass a literal snapshot, to drive the commit-race arm deterministically.
 *
 * `backend_xid` and `datid` of every session are visible to every role, the serve role included; no grant is needed.
 */
import { Prisma } from '../../../generated/prisma/index.js';

const CURRENT_SNAPSHOT = Prisma.sql`pg_current_snapshot()`;

/** The horizon (xid8) of this database for the statement it is part of. See the module comment. */
export function thisDatabaseEventHorizon(snap: Prisma.Sql = CURRENT_SNAPSHOT): Prisma.Sql {
  // A scalar subquery, not a bare CASE: pg_is_in_recovery() is VOLATILE, and a bare volatile expression is not a
  // constant for the planner, so `tx_id < horizon` stops being an index condition (E001 BLIND P2 at f51837b5, EXPLAIN).
  // As an uncorrelated subquery it is an InitPlan, run once per statement, and the comparison stays an Index Cond.
  return Prisma.sql`(SELECT CASE WHEN pg_is_in_recovery() THEN pg_snapshot_xmin(${snap}) ELSE least(
    pg_snapshot_xmax(${snap}),
    pg_current_xact_id_if_assigned(),
    (SELECT min(x) FROM pg_snapshot_xip(${snap}) x
      WHERE NOT EXISTS (SELECT 1 FROM pg_stat_activity a
                         WHERE a.backend_xid = x::xid
                           AND a.datid <> (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())))
  ) END)`;
}
