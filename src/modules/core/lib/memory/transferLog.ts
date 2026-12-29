/**
 * The memory-log message `transferMemoryOwnership` writes when a transfer completes, and the prefix that finds it again.
 * The entry's `detail.fromOwner` is the organization (or user) id the memory left. One definition, so the query that finds
 * the triggers a transfer left behind (hadron-internal#267) reads the entries the transfer writes.
 */
export const MEMORY_TRANSFER_LOG_PREFIX = 'Memory transferred from ';

export function memoryTransferLogMessage(fromOwner: string, toOwner: string): string {
  return `${MEMORY_TRANSFER_LOG_PREFIX}${fromOwner} to ${toOwner}.`;
}
