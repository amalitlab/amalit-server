/**
 * #700: `<urn>@<instance>` is reserved for federation, which no server resolves yet
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:02). The URN library refuses a complete URN with that suffix with the
 * reason `federation-not-supported`; the server's two error boundaries (GraphQL `formatGraphQLError`, the MCP tool
 * boundary) turn that reason into one typed code, so a caller never reads it as a miss or as a malformed ref.
 *
 * hadron-server#6899 (pull request 4): the reason, the code and `isFederationRefusal` live beside the library now
 * (`shared/lib/urnFederation.ts`), so a server of `auth` and `core` alone recognises the refusal; they are re-exported here
 * for the callers of this file.
 */
import { parseUrn, parseUrnV2, UrnParseError } from '../../../shared/lib/urn.js';
import { anyUrnTypePrefixPattern } from '../../../shared/lib/urnScheme.js';
import { FEDERATION_REASON } from '../../../shared/lib/urnFederation.js';

export { FEDERATION_CODE, FEDERATION_REASON, isFederationRefusal } from '../../../shared/lib/urnFederation.js';

/** An event code URN under any scheme the server reads (case-sensitive, as before). */
const EVENT_CODE_URN_PREFIX = anyUrnTypePrefixPattern('eventcode', '');

/**
 * The library's federation refusal of `ref`, or null. For a door whose own shape test would otherwise answer a miss.
 * An event code URN is a flat-v2 type `parseUrn` does not know, so it is judged by `parseUrnV2`.
 */
export function federationRefusalOf(ref: string): UrnParseError | null {
  if (!ref.includes('@')) return null;
  try {
    (EVENT_CODE_URN_PREFIX.test(ref) ? parseUrnV2 : parseUrn)(ref);
    return null;
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    return err.reason === FEDERATION_REASON ? err : null;
  }
}
