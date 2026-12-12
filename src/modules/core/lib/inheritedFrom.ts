/**
 * The mark an inherited node carries (#6153: moved down from `platform/lib/effectiveSystemMemory.ts`, text unchanged).
 * A plain object type with no dependency: `core`'s node reads and the `Node.revision` reconcile name it without
 * importing `platform`.
 */

/** The base Agent an inherited node comes from (cor:dmo:050:14, #10929's marking). */
export type InheritedFrom = {
  agentId: string;
  agentUrn: string;
  /**
   * The child system memory a single read came through, so the row it
   * finally serves can be re-checked against that child (never served).
   * Unset on listing stamps, which re-check against their whole scope.
   */
  via?: string;
};
