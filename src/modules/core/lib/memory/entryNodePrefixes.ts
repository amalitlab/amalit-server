import { anyUrnPrefixes } from '../../../../shared/lib/urnScheme.js';

/**
 * The prefixes a stored entry node URN of a Memory can start with, for every address the Memory has had (its URN, its
 * legacy URN, every alias): the bare form, and under every scheme the server reads (`anyUrnPrefixes('node')`, the legacy
 * `urn:` included), each in the single-colon form (`root:slug:loc`) and the double-colon form (`root::slug::loc`).
 * One rule for the transfer's trigger counts (`transferMemoryOwnership`) and for the query that finds the triggers a
 * transfer left behind (hadron-internal#267), so the two cannot disagree on what a trigger refers to.
 */
export function memoryEntryNodePrefixes(memoryUrns: readonly string[]): string[] {
  return [...new Set(memoryUrns)].flatMap((urn) => [
    `${urn}:`, `${urn.replace(':', '::')}::`,
    ...anyUrnPrefixes('node').flatMap((prefix) => [`${prefix}${urn}:`, `${prefix}${urn.replace(':', '::')}::`]),
  ]);
}
