/**
 * Typed client errors on the GraphQL wire (#918).
 *
 * A resolver that throws a plain `Error` subclass gets wrapped by Apollo in a
 * `GraphQLError` whose `extensions.code` is `INTERNAL_SERVER_ERROR` — the
 * message survives, the type does not. So a domain error can carry a perfectly
 * good `code` internally and still reach the client as English prose the client
 * has to pattern-match, and which is free to change under it. That was #918:
 * `AssetUploadError` defines `MALWARE_BLOCKED`, `SCAN_PENDING`, `SCAN_BLOCKED`
 * and friends, and none of them reached the wire.
 *
 * The register (`core/needs.ts`, slot `clientErrorMappings`, required; entries in `composition/api/graphql/clientErrorMappings.ts`)
 * holds ONE list of the error types that are caller errors rather
 * than server faults, and both consumers read it (#1174 added the whole
 * entity-not-found family the same way — one entry, by base class):
 *
 *   - `formatGraphQLError` maps each to its stable `extensions.code`;
 *   - `isExpectedClientError` tells the Sentry plugin not to report it.
 *
 * They used to be two hand-maintained `instanceof` chains in server.ts, which
 * is a drift hazard the Sentry one even documented ("the same types formatError
 * handles"): adding a mapping without adding the skip meant every typed refusal
 * — every asset NOT_FOUND — was filed as an exception. One list, two readers,
 * so a new entry cannot be half-registered.
 */
import { GraphQLError as GraphQLErrorClass, Kind, type GraphQLError, type GraphQLFormattedError } from 'graphql';
import { publicErrorExtensions } from '../../../../shared/lib/errorDiagnostics.js';
import { faultRequestId, INTERNAL_ERROR_CODE, INTERNAL_ERROR_MESSAGE, logInternalFault } from '../../../../shared/lib/internalFault.js';
import { concealRefEcho } from '../../../../shared/lib/refEcho.js';
import { coreNeeds } from '../../needs.js';

/** The register's list (#6871): required, so a server that did not fill it does not start, and a read throws `NeedsUnfilledError`. */
function clientErrorMappings() {
  return coreNeeds.use('clientErrorMappings')();
}

/**
 * Unwrap Apollo's wrapper: a thrown error arrives as a `GraphQLError` with the
 * original on `.originalError`. Errors constructed as GraphQLError directly are
 * their own original.
 */
function unwrap(error: unknown): unknown {
  return (error as { originalError?: unknown })?.originalError ?? error;
}

/**
 * True when the Sentry plugin should skip this error.
 *
 * NOT simply "is it mapped": a mapped error can still be worth reporting, and
 * `AssetUploadError` is (see its entry). Being mapped means the caller gets a
 * typed code; being silenced means we do not want the issue. Each mapping
 * declares the second independently of the first.
 *
 * Callers must pass the UNWRAPPED original (the Sentry plugin already has it);
 * at `didEncounterErrors` time the wrapper still reads INTERNAL_SERVER_ERROR,
 * which is exactly why the type has to be consulted instead of the code.
 */
export function isExpectedClientError(original: unknown): boolean {
  return clientErrorMappings().some((m) => m.matches(original) && m.silenceInSentry);
}

/**
 * Whether an error is a typed domain refusal, whose code and text a caller may see (#1789, cor:api:260:01).
 *
 * Trusted: a mapped domain class above, or a GraphQLError this server authored with an explicit code of its own. NOT
 * trusted: a plain Error whatever its prose (an `Error('Forbidden')` is not a refusal by sounding like one: type it, see
 * lib/refusals.ts), or anything wearing Apollo's default INTERNAL_SERVER_ERROR. Prisma and other foreign errors never
 * arrive as a GraphQLError of ours, so they fall to the fault side.
 */
export function isTrustedRefusal(error: unknown): boolean {
  const original = unwrap(error);
  if (clientErrorMappings().some((m) => m.matches(original))) return true;
  if (original instanceof GraphQLErrorClass) {
    const code = original.extensions?.code;
    return typeof code === 'string' && code !== INTERNAL_ERROR_CODE;
  }
  return false;
}

/** #5571: the constant `extensions.inputRefusal` of the concealed variable-coercion answer. */
export const VARIABLE_COERCION_REFUSAL = 'VARIABLE_COERCION';

/** Apollo error boundary: conceal diagnostics and coercion values, retaining public domain codes/fields. */
export function formatGraphQLError(
  formattedError: GraphQLFormattedError,
  error: unknown,
): GraphQLFormattedError {
  // #2087: graphql-js attaches the variable DEFINITION to execution-time coercion
  // failures (including nested/list/custom scalars). Resolver errors have a field
  // path instead; schema validation retains its distinct Apollo code. Never inspect or
  // reconstruct rejected-value prose, and never spread its supplied extensions.
  const executionError = error as GraphQLError | null | undefined;
  if (executionError && executionError.path == null &&
      Array.isArray(executionError.nodes) && executionError.nodes.length === 1 &&
      executionError.nodes[0]?.kind === Kind.VARIABLE_DEFINITION &&
      formattedError.extensions?.code !== 'GRAPHQL_VALIDATION_FAILED') {
    return {
      message: 'Invalid GraphQL variable input.',
      locations: formattedError.locations,
      path: formattedError.path,
      // #5571 (cor:api:260): one CONSTANT key that tells this concealed answer apart from every other BAD_USER_INPUT refusal, so a
      // client branches on a declared field and not on the message. The message and code stay as they are (shipped CLIs match them,
      // hadron-cli#3356); the key's value is the same for every variable, type and value, so it discloses nothing about the input.
      extensions: { code: 'BAD_USER_INPUT', inputRefusal: VARIABLE_COERCION_REFUSAL },
    };
  }
  // #2087: supplied diagnostics are unsafe even when Apollo suppresses its own stacks.
  if (formattedError.extensions && ('stacktrace' in formattedError.extensions || 'exception' in formattedError.extensions)) {
    formattedError = { ...formattedError, extensions: publicErrorExtensions(formattedError.extensions) };
  }
  // #5168: a URN library refusal quotes the caller's value; conceal it before any message is read below.
  concealRefEcho(error);
  const original = unwrap(error);
  for (const m of clientErrorMappings()) {
    if (!m.matches(original)) continue;
    if (m.fixedMessageFor) {
      return {
        message: m.fixedMessageFor(original),
        locations: formattedError.locations,
        path: formattedError.path,
        extensions: m.extensionsFor(original),
      };
    }
    return {
      ...formattedError,
      // The domain message, not Apollo's decoration of it.
      message: (original as Error).message,
      extensions: { ...formattedError.extensions, ...m.extensionsFor(original) },
    };
  }
  // #1789 (cor:api:260:01): anything still carrying Apollo's default wrap code is a fault, not a typed refusal: a
  // refusal either maps above or carries an explicit code of its own (GRAPHQL_VALIDATION_FAILED, UNAUTHENTICATED,
  // FORBIDDEN, ...), and those keep their text. A fault shows the generic code and a request id; the complete exception,
  // including a Prisma message with query arguments (#1688), goes to the log under that id.
  // The wrapper's public code never overrides the classification of what it wraps (LOCAL P2-1): a GraphQLError that
  // wears a code around a foreign driver Error is still a fault. Errors built directly as GraphQLError (Apollo's own
  // validation/parse/bad-request failures) unwrap to themselves and stay trusted through their explicit code.
  // Apollo's own failures (validation, parse, complexity) reach here as a GraphQLError original under a coded wrapper.
  const code = formattedError.extensions?.code;
  const graphqlOriginal = original instanceof GraphQLErrorClass &&
    typeof code === 'string' && code !== INTERNAL_ERROR_CODE;
  if (!graphqlOriginal && !isTrustedRefusal(original)) {
    const requestId = faultRequestId();
    logInternalFault('graphql', Array.isArray(formattedError.path) ? formattedError.path.join('.') : 'request', requestId, original);
    return {
      message: INTERNAL_ERROR_MESSAGE,
      locations: formattedError.locations,
      path: formattedError.path,
      extensions: { code: INTERNAL_ERROR_CODE, requestId },
    };
  }
  return formattedError;
}
