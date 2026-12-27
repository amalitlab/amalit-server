/**
 * #8910 (answer QAHU = a, from amalit-portal#1484): node-write advice tells the user what to do, not only what
 * happened, so each advice code carries a REMEDY beside its text.
 *
 * This is the one list the emitters and the test share. A code that the server emits as node advice has an entry here:
 * either a `remedy` (one imperative sentence) or an explicit `none` with the reason it needs no remedy. The emitters
 * (`includes/plainPinWarnings.ts`, `reverseEdgeWarning.ts`) take their remedy from this list, and a test reads their
 * source and fails for a code that is emitted but not listed, so a new code cannot ship without a decision.
 *
 * A remedy is plain text: no markup, no URN, and no user data. It is a fixed string per code, so nothing a caller wrote
 * can reach it. Localization stays with #885 (QAHV = a). The `task.*` warnings in the same `extensions.warnings` array
 * are task advice, not node advice, and carry no remedy (see `proj/api/graphql/schema/resolvers.taskWarnings.ts`). That
 * includes `node.write.task-used-missing`: a node write raises it, but it is filed and sent by the task carrier, so it is
 * a task-family code with no remedy and is not in this list.
 */
export const NODE_ADVICE = {
  'include.pin.unkept': {
    remedy: 'Approve or sign the pinned include revision, or unpin it, so it is not pruned.',
  },
  'content.resolution.oversize': {
    remedy: 'Edit the content down, or read it with raw: true to get the stored text.',
  },
  'edge.create.reverse-exists': {
    remedy: 'Keep one direction: delete this link or the existing opposite one unless both are intended.',
  },
  'edge.create.reverse-more': {
    remedy: 'Check the other new links in this call for the same opposite-direction duplicate.',
  },
} as const satisfies Record<string, { remedy: string } | { none: string }>;

export type NodeAdviceCode = keyof typeof NODE_ADVICE;
export type RemedyCode = { [K in NodeAdviceCode]: (typeof NODE_ADVICE)[K] extends { remedy: string } ? K : never }[NodeAdviceCode];

/** The remedy for a code that has one. A code with an explicit `none` is not accepted here, so a caller cannot ask for it. */
export function remedyOf(code: RemedyCode): string {
  return (NODE_ADVICE[code] as { remedy: string }).remedy;
}

/** The MCP line that follows a warning: `Remedy: <text>`, on its own line. */
export function remedyLine(remedy: string): string {
  return `\nRemedy: ${remedy}`;
}
