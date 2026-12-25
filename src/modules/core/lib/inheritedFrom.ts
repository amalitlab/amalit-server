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

/**
 * A read scope widened by inheritance (#6153: moved down from `platform/lib/effectiveSystemMemory.ts`, text unchanged
 * but for this line): what `core`'s listings read when a requested memory inherits from others.
 *
 * - `memoryIds`: the requested memories, then every memory a requested one inherits from that was not requested.
 * - `excludeNodeIds`: the nodes of those added memories that are NOT inherited (boot prompts, comments, and nodes
 *   every inheriting memory in the scope overrides). A listing applies `id NOT IN excludeNodeIds` with the widened
 *   `memoryIds`, so a reader sees a base's node only when it is part of the effective memory they asked for, and
 *   never a base's other content.
 * - `inheritedFrom`: for each added memory, its Agent: a node read from one of them is inherited, and names it.
 * - `roots`: the requested memories that widened the scope, for the re-check of a listing's rows.
 *
 * With no inheritance the scope is the requested memories and the other three are empty.
 */
export type EffectiveScope = {
  memoryIds: string[];
  excludeNodeIds: string[];
  inheritedFrom: Map<string, InheritedFrom>;
  roots: string[];
};
