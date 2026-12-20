/**
 * #6321: the 13-month retention of the personal-data access record: the only deleter. It runs as the serve role, and the
 * table's guard refuses the delete of any younger row, so this predicate is the guard's own. Database clock throughout.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { PurgeBounds } from '../secrets/purge.js';

/**
 * Delete rows older than 13 months, in bounded batches; a backlog beyond them waits for the next pass. Returns the count.
 * Then forget the owner and name of each deleted App whose record is empty (#6737): they are kept only so it can be read.
 */
export async function purgeExpiredPiiAccessRecords(db: PrismaClient, { batchSize = 500, maxBatches = 20 }: PurgeBounds = {}): Promise<number> {
  let purged = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    // MATERIALIZED: the batch is scanned once, whatever the plan (#5381). No row lock: FOR UPDATE needs the UPDATE privilege,
    // which the serve role does not have here. Two instances that pick the same rows delete each once.
    const n = await db.$executeRaw`
      WITH batch AS MATERIALIZED (
        SELECT id FROM pii_access_records
        WHERE recorded_at < (clock_timestamp() AT TIME ZONE 'UTC') - interval '13 months'
        ORDER BY recorded_at
        LIMIT ${batchSize}::int
      )
      DELETE FROM pii_access_records r USING batch
      WHERE r.id = batch.id AND r.recorded_at < (clock_timestamp() AT TIME ZONE 'UTC') - interval '13 months'`;
    purged += n;
    if (n < batchSize) break;
  }
  await db.$executeRaw`
    DELETE FROM pii_access_app_owners o WHERE NOT EXISTS (SELECT 1 FROM pii_access_records r WHERE r.app_id = o.app_id)`;
  return purged;
}
