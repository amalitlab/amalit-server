/**
 * #700: `<urn>@<instance>` is reserved for federation, which no server resolves yet
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:02). The URN library (`./urn.ts`) refuses a complete URN with that suffix
 * with the reason `federation-not-supported`; the server's two error boundaries (GraphQL `formatGraphQLError`, the MCP tool
 * boundary) turn that reason into one typed code, so a caller never reads it as a miss or as a malformed ref.
 *
 * hadron-server#6899 (pull request 4): recognising the refusal moved here from `fed/lib/federationRefusal.ts`, beside the
 * library that raises it. A server of `auth` and `core` alone meets the refusal too (every URN a caller sends goes through
 * the library), and loads nothing of `fed`; `fed` keeps the judge of a ref (`federationRefusalOf`) and re-exports these.
 */
import { UrnNotQualifiedError, UrnParseError } from './urn.js';

export const FEDERATION_REASON = 'federation-not-supported';
/** GraphQL `extensions.code`. */
export const FEDERATION_CODE = 'FEDERATION_NOT_SUPPORTED';

/** True for either shape the library gives the refusal: the parse error, or the qualification error carrying it. */
export function isFederationRefusal(err: unknown): err is UrnParseError | UrnNotQualifiedError {
  if (err instanceof UrnParseError) return err.reason === FEDERATION_REASON;
  return err instanceof UrnNotQualifiedError && err.parseCause?.reason === FEDERATION_REASON;
}
