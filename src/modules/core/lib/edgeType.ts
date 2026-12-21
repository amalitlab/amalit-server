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

/** The largest `priority` the column holds (a Postgres INT4). A name index past it is no priority. */
const MAX_EDGE_PRIORITY = 2147483647;

/**
 * D-MN-4 grammar, the ONE definition: `next` or `next.<anything>` routes; nothing else does. The runner's `isRoutingName`
 * delegates here; the slice-2 backfill (`20261221130000_edge_type_backfill`) is the SQL twin and a parity test runs both
 * over the same names. Slice 4 retires the grammar everywhere but the write-time shim below.
 */
export function isRoutingEdgeName(name: string): boolean {
  return name === 'next' || name.startsWith('next.');
}

/**
 * The decimal `<index>` of `next.<index>[...]`, or null when the name has none (`next`, `next.a`, `next.`), when the index is
 * past the `priority` column's range, or when the name does not route. Leading zeros read as the number (`next.007` is 7).
 */
export function routingNameIndex(name: string): number | null {
  if (!isRoutingEdgeName(name)) return null;
  const second = name.split('.')[1];
  if (second == null || !/^[0-9]+$/.test(second)) return null;
  const n = Number(second);
  return n <= MAX_EDGE_PRIORITY ? n : null;
}

/**
 * #721 slice 2, the TEMPORARY write-time shim (removed in slice 4, once no live writer still sends a bare routing name):
 * a writer that supplies a bare `next[.*]` name and NO `type` gets `type = 'next'`, and the name's decimal index as
 * `priority` where the priority was not given (null, undefined or 0: the column cannot tell a given 0 from none, and the
 * backfill reads it the same way). An EXPLICIT `type` always wins, and then nothing is touched. Returns only what to add;
 * the caller spreads it under what the writer sent. `type` is the already-read value ({@link readEdgeType}).
 */
export function normalizeRoutingEdgeWrite(args: {
  name: string | null | undefined;
  type?: string | null;
  priority?: number | null;
}): { type?: string; priority?: number } {
  if (args.type != null || !args.name || !isRoutingEdgeName(args.name)) return {};
  const index = routingNameIndex(args.name);
  const unset = args.priority == null || args.priority === 0;
  return index != null && index > 0 && unset ? { type: ROUTING_EDGE_TYPE, priority: index } : { type: ROUTING_EDGE_TYPE };
}
