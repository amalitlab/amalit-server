/**
 * #6153: what `platform` does when `core` encrypts a memory that holds chats, as the fillers of `core`'s three slots of
 * a memory's encryption (`core/needs.ts`, "What a module above writes inside `core`'s memory doors").
 *
 * A chat root keeps two kinds of rows of `platform`'s beside its node: the conversation's state
 * (`chat_root_engine_states`, #3501) and the stored answers of its server-owned turns (`chat_turns.result`, #1418).
 * Both were written while the memory was plaintext. When the memory is encrypted, the state is sealed under the
 * memory's key and the plaintext answers are cleared, in `core`'s own transaction, so that the memory is never
 * encrypted while one of them is left in plaintext; and a state that cannot be sealed (an envelope that does not
 * authenticate under the key, #3575) refuses with `platform`'s error. Until #6153 `core`'s doors called these
 * functions directly; the statements, their order, their arguments and their client are the same.
 */
import type { Prisma } from '../../../generated/prisma/index.js';
import type { MemoryEncryptionHeldBack, MemoryNodeEncryption, MemoryPromotionEncryption, NodeEncryptionOutcome } from '../../core/needs.js';
import { buildEngineStateIncompleteError, encryptChatEngineStateWithKey } from './chatRootEngineState.js';
import { clearChatTurnResults } from './chatTurnResults.js';

/**
 * `memoryEncryptedOnPromotion`: every chat root of the memory, tombstoned ones too (#3501), in node id order. Each
 * root's node row is locked `FOR UPDATE` before its membership is read again, and a root that has moved out of the
 * memory is skipped; then its state is sealed. Then the plaintext answers of every turn of the memory are cleared.
 * Answers the roots whose state could not be sealed (`core` refuses the promotion when there is one).
 */
export async function chatsEncryptedOnPromotion(tx: Prisma.TransactionClient, promotion: MemoryPromotionEncryption): Promise<ReadonlySet<string>> {
  const { memoryId, key } = promotion;
  const engineRoots = await tx.chatRootEngineState.findMany({ where: { chatRoot: { memoryId } }, select: { chatRootNodeId: true }, orderBy: { chatRootNodeId: 'asc' } });
  // #3575 (ruling 0227): every row is scanned, so the refusal carries an exact count and the ids (ruling 0228).
  const blockedRoots = new Set<string>();
  for (const engine of engineRoots) {
    await tx.$queryRaw`SELECT id FROM nodes WHERE id=${engine.chatRootNodeId} FOR UPDATE`;
    const owner = await tx.node.findUnique({ where: { id: engine.chatRootNodeId }, select: { memoryId: true } });
    if (!owner || owner.memoryId !== memoryId) continue;
    if ((await encryptChatEngineStateWithKey(tx, engine.chatRootNodeId, key)) === 'blocked') blockedRoots.add(engine.chatRootNodeId);
  }
  // #1418: a server-owned turn's stored answer was written in plaintext; promotion clears it (every turn of this memory).
  for (const turnRoot of await tx.chatTurn.findMany({ where: { chatRoot: { memoryId } }, distinct: ['chatRootNodeId'], select: { chatRootNodeId: true } })) {
    await clearChatTurnResults(tx, turnRoot.chatRootNodeId, key);
  }
  return blockedRoots;
}

/**
 * `memoryNodeEncrypted`: the node, if it is a chat root, has its state sealed (`heldBack` when it cannot be) and the
 * plaintext answers of its turns cleared (#1418). `converted` says that a row was rewritten: the state sealed, or an
 * answer cleared.
 */
export async function chatOfNodeEncrypted(tx: Prisma.TransactionClient, node: MemoryNodeEncryption): Promise<NodeEncryptionOutcome> {
  const engineResult = await encryptChatEngineStateWithKey(tx, node.nodeId, node.key);
  const turnsCleared = (await clearChatTurnResults(tx, node.nodeId, node.key)) > 0;
  return { heldBack: engineResult === 'blocked', converted: engineResult === 'converted' || turnsCleared };
}

/** `memoryEncryptionHeldBack`: the content-free ENCRYPTION_INCOMPLETE of #3575, thrown. */
export function chatEncryptionHeldBack(report: MemoryEncryptionHeldBack): void {
  throw buildEngineStateIncompleteError({
    memoryId: report.memoryId,
    operation: report.door === 'promotion' ? 'PROMOTE_ANONYMOUS_MEMORY' : 'ENCRYPT_MEMORY',
    blockedRootIds: report.heldBackNodeIds,
    scanFinished: report.scanFinished,
    progressCommitted: report.progressCommitted,
  });
}
