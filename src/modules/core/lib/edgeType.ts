import { GraphQLError } from 'graphql';

/**
 * Edge.type (#721, `hrn:node:hadronmemory.com:specs:cor:dmo:060:03`): a free string, the machine-facing discriminator
 * beside the human `name`. `relation` is the default; `next` is reserved for flow routing (nothing reads the type for
 * routing yet).
 */
export const DEFAULT_EDGE_TYPE = 'relation';

/**
 * The ONE reading of a caller's `type` for every write door: null and undefined mean "not given" (the caller keeps
 * the default, or on an update the stored value), a string is stored TRIMMED as written (case and punctuation are the
 * caller's), and a string that is empty once trimmed is refused `BAD_USER_INPUT` naming the field. A non-string is
 * refused the same way, so an MCP or inline-edge caller cannot store `5`.
 */
export function readEdgeType(raw: unknown, field = 'type'): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new GraphQLError(`Edge ${field} must be a non-empty string.`, { extensions: { code: 'BAD_USER_INPUT', field } });
  }
  return raw.trim();
}

/** The reserved flow-routing value of `Edge.type` (cor:dmo:060:03). */
export const ROUTING_EDGE_TYPE = 'next';

/**
 * D-MN-4 grammar, the ONE definition: `next` or `next.<anything>` routes; nothing else does. The runner's `isRoutingName`
 * delegates here; the slice-2 backfill (`20261221130000_edge_type_backfill`) is the SQL twin and a parity test runs both
 * over the same names. Slice 4 retires the grammar everywhere but the write-time shim below.
 */
export function isRoutingEdgeName(name: string): boolean {
  return name === 'next' || name.startsWith('next.');
}

/**
 * #721 slice 2, the TEMPORARY write-time shim (removed in slice 4, once no live writer still sends a bare routing name): a
 * writer that supplies a bare `next[.*]` name and NO `type` gets `type = 'next'`. An EXPLICIT `type` always wins. It sets the
 * type ONLY: the runner sorts priority, then name index, so deriving a priority from the name index would reorder a source's
 * routing edges (Bill's ruling on #721, option A); a priority the writer supplies is stored as given, and slice 4's migration
 * does the one-shot conversion. `type` is the already-read value ({@link readEdgeType}). Returns what to add.
 */
export function normalizeRoutingEdgeWrite(args: { name: string | null | undefined; type?: string | null }): { type?: string } {
  if (args.type != null || !args.name || !isRoutingEdgeName(args.name)) return {};
  return { type: ROUTING_EDGE_TYPE };
}
