import { GraphQLError } from 'graphql';

/**
 * Edge.type (#721, `hrn:node:hadronmemory.com:specs:cor:dmo:060:03`): a free string, the machine-facing discriminator
 * beside the human `name`. `relation` is the default; `next` is reserved for flow routing (nothing reads the type for
 * routing yet).
 */
export const DEFAULT_EDGE_TYPE = 'relation';

/**
 * The most characters an edge's type may have (#6933, QOZ A). It is the length of a derived loc's middle atom
 * (`sanitizeLocAtom` in `edgeLoc.ts`), so two types never share a loc because one was cut short; counted as that atom is,
 * in UTF-16 units (an emoji is two).
 */
export const EDGE_TYPE_MAX_LENGTH = 64;

/**
 * The ONE reading of a caller's `type` for every write door: null and undefined mean "not given" (the caller keeps
 * the default, or on an update the stored value), a string is stored TRIMMED as written (case and punctuation are the
 * caller's), and a string that is empty once trimmed is refused `BAD_USER_INPUT` naming the field. A non-string is
 * refused the same way, so an MCP or inline-edge caller cannot store `5`, and so is one longer than
 * {@link EDGE_TYPE_MAX_LENGTH} once trimmed: refused, never cut short.
 */
export function readEdgeType(raw: unknown, field = 'type'): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new GraphQLError(`Edge ${field} must be a non-empty string.`, { extensions: { code: 'BAD_USER_INPUT', field } });
  }
  const type = raw.trim();
  if (type.length > EDGE_TYPE_MAX_LENGTH) {
    throw new GraphQLError(`Edge ${field} must be at most ${EDGE_TYPE_MAX_LENGTH} characters (got ${type.length}).`, { extensions: { code: 'BAD_USER_INPUT', field } });
  }
  return type;
}
