/** amalit-server#8922 (S2a) — the receipt and hops kept per principal. Storage only. */
import { decodeProtectedHeader } from 'jose';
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
      -- #8938: a reissue's status belongs to the receipt it was given for; a new receipt starts without one.
      reissue_status = CASE WHEN registry_receipts.receipt = EXCLUDED.receipt THEN registry_receipts.reissue_status END,
      rehome_status = CASE WHEN registry_receipts.receipt = EXCLUDED.receipt THEN registry_receipts.rehome_status END,
      rehome_requested_at = CASE WHEN registry_receipts.receipt = EXCLUDED.receipt THEN registry_receipts.rehome_requested_at END,
      stored_at = CASE WHEN registry_receipts.receipt = EXCLUDED.receipt AND registry_receipts.hops = EXCLUDED.hops
        THEN registry_receipts.stored_at ELSE EXCLUDED.stored_at END`;
}

/** The registry key a receipt is signed with, or null where it cannot be read. */
export function receiptKid(receipt: string): string | null {
  try {
    return decodeProtectedHeader(receipt).kid ?? null;
  } catch {
    return null;
  }
}

export function readReceipt(db: Db, principalId: string): Promise<RegistryReceipt | null> {
  return db.registryReceipt.findUnique({ where: { principalId } });
}

/**
 * Removes a principal's receipt. A receipt this server held names an account; when the account goes, its name must be kept first
 * (`registry_gone_names`, #8938). Every path that removes a receipt, as of amalit-server#9757:
 * - `erasePersonRegistryRows` (account deletion, and a merge's source): records the name, then calls this.
 * - `reportRoot` on a rename, for the previous principal: the name is renamed away (a `released` tombstone, reason `rename`), not
 *   gone, so nothing is recorded (pinned: "a handle rename records nothing", goneNames.test.ts).
 * - The `principals` ON DELETE CASCADE: never fires, since no code deletes a `principals` row (they are tombstoned); only the test
 *   cleanup does.
 * - `scripts/db/keep-organizations` (`'none'`): a copied database only, where `registry_gone_names` is emptied too.
 * `storeReceipt` replaces a receipt in place and removes none. A new caller that removes a held receipt for a deleted account goes
 * through `erasePersonRegistryRows`, not here.
 */
export async function deleteReceipt(db: Db, principalId: string): Promise<void> {
  await db.registryReceipt.deleteMany({ where: { principalId } });
}
