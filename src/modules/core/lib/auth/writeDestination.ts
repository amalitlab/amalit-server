/**
 * The destination of a node write (#6153: moved down from `platform/lib/grants/writeGrant.ts`). It names a loc and a verb of
 * `core`'s node write door, so the type is `core`'s, and `core`'s write gates name it without importing `platform`.
 */

/**
 * What a node write is about to do and where. Passed by the node write door (`writeNodeCore`) and by the run write pre-check; no
 * other verb names one, which is what keeps delete, move, edge and settings writes out of reach. `upsert` is create-or-update.
 */
export interface WriteDestination {
  loc: string;
  verb: 'create' | 'update' | 'upsert';
  /**
   * #9109 (cor:dmo:150:04): the door judges this write's include tags itself, after the gate and inside its transaction: a run's
   * rules on the locked row (`includeTagPolicy`, #9012/#9104), text in a literal node (#9105), and, for a run with no on-behalf-of
   * user, no new INCLUDE edge. Set only by `writeNodeCore` for a run door's write. A write that carries an include tag names a
   * destination only with it, and a `memory.write` grant then admits a page that already holds tags.
   */
  includesJudged?: true;
}
