/**
 * The guards every served `Node` field passes (hadron-server#6898): the install concealment (#2064), the branch guard
 * (#5412) and the inherited projection (#1885), always the three and always in this order. Each wrapper works field by
 * field, so two maps wrapped apart and joined give the same functions as one map wrapped whole. That is what lets
 * `core` state its own `Node` fields already guarded, and the composition add the fields a module above answers.
 *
 * Each wrapper also makes an entry for every field in its list that the map it is given does NOT have (a field without
 * a resolver of its own still has to read empty). So a map with only some of `Node`'s fields comes back with entries
 * for the others, which answer the parent's plain property; joined after the real map, they would replace the real
 * resolvers. Both functions here therefore return only the entries that are theirs to state.
 */
import { withBranchNodeGuard } from './branchNodeFields.js';
import { withInstallConcealment } from './installConcealment.js';
import { withInheritedNodeProjection } from './resolvers.inheritedNode.js';

/** `Node`'s fields that a module above `core` answers: the composition adds them, through {@link guardNodeFieldsFromAbove}. */
export const NODE_FIELDS_FROM_ABOVE = ['lintWarnings', 'eventCodeUrn', 'actionUrn', 'specLint'] as const;

type NodeFieldFromAbove = (typeof NODE_FIELDS_FROM_ABOVE)[number];

const isFromAbove = (field: string): boolean => (NODE_FIELDS_FROM_ABOVE as readonly string[]).includes(field);

const guarded = <T extends Record<string, any>>(fields: T): T =>
  withInstallConcealment(withBranchNodeGuard(withInheritedNodeProjection(fields)));

const only = <T extends Record<string, any>, K extends keyof T>(fields: T, keep: (field: string) => boolean): Pick<T, K> =>
  Object.fromEntries(Object.entries(fields).filter(([field]) => keep(field))) as Pick<T, K>;

/** `core`'s `Node` map as it is served: every field guarded, and no entry for a field a module above answers. */
export function guardCoreNodeFields<T extends Record<string, any>>(fields: T): Omit<T, NodeFieldFromAbove> {
  const stray = Object.keys(fields).filter(isFromAbove);
  if (stray.length > 0) throw new Error(`core's Node map states fields of a module above: ${stray.join(', ')}`);
  return only<T, Exclude<keyof T, NodeFieldFromAbove>>(guarded(fields), (field) => !isFromAbove(field));
}

/**
 * The fields a module above adds to `Node`, guarded, and nothing else. All of {@link NODE_FIELDS_FROM_ABOVE} at once:
 * a field given that is not in that list, or one of the list left out, is refused when the server is built.
 */
export function guardNodeFieldsFromAbove<T extends Record<NodeFieldFromAbove, any>>(fields: T): Pick<T, NodeFieldFromAbove> {
  const stray = Object.keys(fields).filter((field) => !isFromAbove(field));
  const missing = NODE_FIELDS_FROM_ABOVE.filter((field) => !(field in fields));
  if (stray.length > 0 || missing.length > 0) {
    throw new Error(`Node's fields from the modules above must be exactly NODE_FIELDS_FROM_ABOVE (edit that list in src/modules/core/api/graphql/schema/nodeFieldGuards.ts): not in the list: [${stray.join(', ')}]; missing: [${missing.join(', ')}]`);
  }
  return only<T, NodeFieldFromAbove>(guarded(fields), isFromAbove);
}
