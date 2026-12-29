/**
 * amalit-server#8922 (S2a) — the one `registry_state` row. Storage only: no registry call and no rule.
 *
 * Each write is one `INSERT ... ON CONFLICT`, so two first writers do not race (a Prisma upsert can). Times are the
 * database's clock, stored as UTC like every `timestamp` column here.
 */
import type { Prisma, PrismaClient, RegistryState } from '../../../generated/prisma/index.js';

type Db = PrismaClient | Prisma.TransactionClient;

export function readRegistryState(db: Db): Promise<RegistryState | null> {
  return db.registryState.findUnique({ where: { id: 1 } });
}

/** Never lowers the cursor: `GREATEST` ignores the NULL of a cursor not yet set. */
export async function setFeedCursor(db: Db, seq: bigint): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, feed_cursor) VALUES (1, ${seq})
    ON CONFLICT (id) DO UPDATE SET feed_cursor = GREATEST(registry_state.feed_cursor, EXCLUDED.feed_cursor)`;
}

export async function saveDirectory(db: Db, directory: Prisma.InputJsonValue, etag: string | null): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, directory, directory_etag, directory_fetched_at)
    VALUES (1, ${JSON.stringify(directory)}::jsonb, ${etag}, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (id) DO UPDATE SET directory = EXCLUDED.directory, directory_etag = EXCLUDED.directory_etag,
      directory_fetched_at = EXCLUDED.directory_fetched_at`;
}

export async function touchRegistryWord(db: Db): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_state (id, last_registry_word_at) VALUES (1, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (id) DO UPDATE SET last_registry_word_at = EXCLUDED.last_registry_word_at`;
}
