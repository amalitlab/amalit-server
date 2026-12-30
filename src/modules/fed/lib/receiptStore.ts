/** amalit-server#8922 (S2a) — the receipt and hops kept per principal. Storage only. */
import type { Prisma, PrismaClient, RegistryReceipt } from '../../../generated/prisma/index.js';

type Db = PrismaClient | Prisma.TransactionClient;

export interface ReceiptToStore {
  principalId: string;
  receipt: string;
  /** Hop tokens, empty on the holder server. */
  hops: string[];
  holderServer: string;
}

/**
 * Replaces the stored chain. `stored_at` moves only when the receipt or the hops differ (`rehome` relies on it); the
 * comparison is in the statement, so a concurrent store cannot slip between a read and the write.
 */
export async function storeReceipt(db: Db, { principalId, receipt, hops, holderServer }: ReceiptToStore): Promise<void> {
  await db.$executeRaw`
    INSERT INTO registry_receipts (principal_id, receipt, hops, holder_server, stored_at)
    VALUES (${principalId}, ${receipt}, ${JSON.stringify(hops)}::jsonb, ${holderServer}, clock_timestamp() AT TIME ZONE 'UTC')
    ON CONFLICT (principal_id) DO UPDATE SET receipt = EXCLUDED.receipt, hops = EXCLUDED.hops,
      holder_server = EXCLUDED.holder_server,
      stored_at = CASE WHEN registry_receipts.receipt = EXCLUDED.receipt AND registry_receipts.hops = EXCLUDED.hops
        THEN registry_receipts.stored_at ELSE EXCLUDED.stored_at END`;
}

export function readReceipt(db: Db, principalId: string): Promise<RegistryReceipt | null> {
  return db.registryReceipt.findUnique({ where: { principalId } });
}

export async function deleteReceipt(db: Db, principalId: string): Promise<void> {
  await db.registryReceipt.deleteMany({ where: { principalId } });
}
