/**
 * Encrypting a memory, promoting an anonymous memory as an encrypted one, and changing a memory's visibility: the
 * moments at which `core`'s memory doors let a module above do its own part inside their transaction (#6153).
 *
 * What is asked are `core`'s required slots `memoryEncryptedOnPromotion`, `memoryNodeEncrypted`, `memoryRowsEncrypted`,
 * `memoryEncryptionHeldBack`, `beforeMemoryVisibilityChange` and `memoryVisibilityChanged` (`../needs.ts`, section
 * "What a module above writes inside `core`'s memory doors", where each filler's contract is). The doors call the
 * functions here, at the place each moment has in their order.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';
import { coreNeeds, type MemoryEncryptionHeldBack, type NodeEncryptionOutcome, type VisibilityChangingMemory } from '../needs.js';

/**
 * An anonymous memory is being promoted to its user as an encrypted memory. In the promotion's transaction, after
 * `core` encrypted every live node; answers the nodes whose rows the module above held back.
 */
export function encryptAboveOnPromotion(tx: Prisma.TransactionClient, memoryId: string, key: EncryptionKey): Promise<ReadonlySet<string>> {
  return coreNeeds.use('memoryEncryptedOnPromotion')(tx, { memoryId, key });
}

/** A node of a memory being encrypted is converted: in the node's conversion transaction, before `core` encrypts the node's fields. */
export function encryptAboveForNode(tx: Prisma.TransactionClient, memoryId: string, nodeId: string, key: EncryptionKey): Promise<NodeEncryptionOutcome> {
  return coreNeeds.use('memoryNodeEncrypted')(tx, { memoryId, nodeId, key });
}

/**
 * #6332 A4: a memory is encrypted, by either door, and the flag has flipped. Asked once, in the door's transaction: the
 * module above seals its rows of the memory that belong to no node, and answers how many it held back (a count only).
 */
export function encryptAboveRows(tx: Prisma.TransactionClient, memoryId: string, key: EncryptionKey): Promise<number> {
  return coreNeeds.use('memoryRowsEncrypted')(tx, { memoryId, key });
}

/**
 * The encryption of a memory leaves rows a module above held back. The filler throws its refusal, which reaches the
 * caller unchanged. A filler that returns does not let the door go on: `core` then throws its own error, so no door
 * ends an encryption as complete while it knows of a row left as it was.
 */
export function refuseHeldBackEncryption(report: MemoryEncryptionHeldBack): never {
  coreNeeds.use('memoryEncryptionHeldBack')(report);
  throw new Error(`The ${report.door} of memory ${report.memoryId} left ${report.heldBackNodeIds.size} node(s) with rows held back, and no refusal was thrown for them.`);
}

/** A caller asks to change a memory's visibility: before the door's transaction, on the request's client. */
export function askBeforeVisibilityChange(db: PrismaClient, memory: VisibilityChangingMemory, nextVisibility: string | null): Promise<void> {
  return coreNeeds.use('beforeMemoryVisibilityChange')(db, { memory, nextVisibility });
}

/** A memory's visibility changed: in the door's transaction, right after `core` wrote the row (`memory` is the row as written). */
export function visibilityChangedInTransaction(
  tx: Prisma.TransactionClient, memory: VisibilityChangingMemory, nextVisibility: string | null, actor: string | null,
): Promise<void> {
  return coreNeeds.use('memoryVisibilityChanged')(tx, { memory, nextVisibility, actor });
}
