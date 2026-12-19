/**
 * #7063 — write the terminal report of many workers in one statement. `workers` is this module's table; what a report
 * holds, and which workers a host may report, is the caller's (`setHostWorkerTerminals`), which holds each worker's row
 * lock and has judged it. `chk_workers_terminal_shape` refuses a malformed report, and with it the whole statement.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import { toNaiveUtc } from './sessionActivity.js';

export async function storeWorkerTerminals(
  tx: Prisma.TransactionClient,
  writes: readonly { id: string; terminal: object }[],
): Promise<void> {
  if (writes.length === 0) return;
  // Raw, so it sets `updated_at` itself (Prisma's `@updatedAt`).
  await tx.$executeRaw`
    UPDATE workers w SET terminal = r.terminal, updated_at = ${toNaiveUtc(new Date())}::timestamp
    FROM jsonb_to_recordset(${JSON.stringify(writes)}::jsonb) AS r(id text, terminal jsonb)
    WHERE w.id = r.id`;
}
