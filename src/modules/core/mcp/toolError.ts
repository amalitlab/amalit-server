import { GraphQLError } from 'graphql';
import { findUnstorableText, unstorableTextMessage } from '../../../shared/lib/unstorableTextInput.js';
import { instructionPlacementRefusalText, isTaskRoleRunnableViolation, TASK_ROLE_NOT_RUNNABLE_MESSAGE } from '../lib/instructionRoles.js';
import { specPlacementRefusalText } from '../lib/specPlacement.js';
import { jsonKeyReservedMessage, reservedJsonKeyArgPath } from '../../../shared/lib/jsonKeyReserved.js';
import { RateLimited } from '../../auth/lib/rateLimit/index.js';
import { isPrismaClientError } from '../../../shared/lib/prismaErrors.js';
import { isTrustedRefusal } from '../api/graphql/formatError.js';
import { faultRequestId, internalFaultEnvelope, internalFaultText, logInternalFault } from '../../../shared/lib/internalFault.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { attestationRefusalResult } from '../lib/authoringAttestation.js';
import { isContentResolutionLimitError, type ContentResolutionLimitError } from '../lib/includes/resolutionBudget.js';
import { OwnerLimitReachedError } from '../../auth/lib/ownerLimits/errors.js';
import { NodeContentTooLargeError } from '../lib/nodeContentLimit.js';
import { concealRefEcho, refusalText } from '../../../shared/lib/refEcho.js';
import { parseUrn, parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../shared/lib/urn.js';
import { EVENT_CODE_REF_RE } from './eventCodeRef.js';
import { FieldNotDeclaredError } from '../lib/objectStore.js';
import { coreNeeds } from '../needs.js';
import { malformedUrnArgument, malformedUrnRefusalText } from './urnArgumentGate.js';

// Backstop for wrappers that copied the diagnostic and discarded its class.
// Use distinctive ORM signatures, not broad words like "query" or "database",
// so ordinary authoring and permission refusals retain their remedy text.
const DATABASE_DIAGNOSTIC = /\b(?:PrismaClient\w*Error|DriverAdapterError|ConnectorError|PostgresError)\b|\bprisma\.[\w$]+\.[\w$]+|\bInvalid\s+`[^`]+`\s+invocation\b/i;

/** Wrappers must not turn an ORM fault into caller-visible domain prose. */
function containsDatabaseDiagnostic(error: unknown): boolean {
  const seen = new Set<unknown>();
  const pending = [error];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === 'string') {
      if (DATABASE_DIAGNOSTIC.test(current)) return true;
      continue;
    }
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    try {
      if (isPrismaClientError(current)) return true;
      const wrapped = current as { name?: unknown; message?: unknown; originalError?: unknown; cause?: unknown; errors?: unknown };
      if ([wrapped.name, wrapped.message].some((value) => typeof value === 'string' && DATABASE_DIAGNOSTIC.test(value))) return true;
      pending.push(wrapped.originalError, wrapped.cause);
      if (Array.isArray(wrapped.errors)) pending.push(...wrapped.errors);
    } catch {
      // An uninspectable thrown object is not a trusted domain refusal.
      return true;
    }
  }
  return false;
}

/**
 * What an MCP tool answers for an error it classified: `isError` set, the text, and for some refusals structured data.
 * The slot `toolRefusal` (`core/needs.ts`, #6871) answers it for the refusals only a module above can build.
 */
export type ToolRefusalResult = ReturnType<typeof refusalResult> & { structuredContent?: Record<string, unknown> };

/** The refusal a module above builds for an MCP tool (a superseded session, a federated URN, `args` nested too deep), or null. */
function moduleRefusalResult(error: unknown): ToolRefusalResult | null {
  return coreNeeds.use('toolRefusal')(error);
}

/** A refusal is a tool failure, not a success that happens to say "no": isError is set on every one (#1789). */
export function refusalResult(text: string) {
  return { isError: true as const, ...textResult(text) };
}

/**
 * #700: a caught URN library refusal as a tool result. A federated `<urn>@<instance>` is led by its code,
 * `[federation_not_supported]`; any other refusal keeps its text. #7499: the composition's `urnRefusalResult`
 * (`composition/mcp/toolRefusals.ts`) for `core`'s tools, with the same answer: the federated one is the slot
 * `toolRefusal`'s, whose filler answers it with that very function.
 */
export function urnRefusalResult(error: UrnParseError | UrnNotQualifiedError): ToolRefusalResult {
  return moduleRefusalResult(error) ?? refusalResult(refusalText(error));
}

/** #700: the `[federation_not_supported]` answer when `error` is the URN library's federation refusal, or null (#7499: the slot answers it). */
export function federationRefusalResult(error: unknown): ToolRefusalResult | null {
  return error instanceof UrnParseError || error instanceof UrnNotQualifiedError ? moduleRefusalResult(error) : null;
}

/**
 * #700: the `[federation_not_supported]` answer for `ref` when the URN library refuses it as federated, or null. For a
 * door whose own shape test would otherwise answer a miss, so it is judged first. An event code URN is a flat-v2 type
 * `parseUrn` does not know, so it is judged by `parseUrnV2`. #7499: `fed`'s `federationRefusalOf`, with the answer the
 * slot `toolRefusal` gives for the error it finds.
 */
export function federatedRefResult(ref: string): ToolRefusalResult | null {
  if (!ref.includes('@')) return null;
  try {
    (EVENT_CODE_REF_RE.test(ref) ? parseUrnV2 : parseUrn)(ref);
    return null;
  } catch (err) {
    if (!(err instanceof UrnParseError)) throw err;
    return moduleRefusalResult(err);
  }
}

/** #4096: the typed `[bad_user_input]` refusal for caller text that cannot be stored (a NUL or unpaired surrogate; field named, value never echoed), or null. */
export function unstorableTextRefusal(fields: Record<string, unknown>): ReturnType<typeof refusalResult> | null {
  const found = findUnstorableText(fields);
  return found ? refusalResult(`[bad_user_input] ${unstorableTextMessage(found)}`) : null;
}

/**
 * #5733: the inline MCP node writers' JSON_KEY_RESERVED refusal (`[json_key_reserved] <path>: …`), the same answer the
 * shared node write core gives, or null when no argument holds a `__proto__` key. Call it after authorization and before
 * any write, beside `unstorableTextRefusal`.
 */
export function reservedJsonKeyRefusal(args: Record<string, unknown>): ReturnType<typeof refusalResult> | null {
  // #5733 PR 2 (BLIND F5): judged directly, with no try/catch, so no unrelated exception can be relabelled as this refusal.
  const path = reservedJsonKeyArgPath(args);
  return path === null ? null : refusalResult(`[json_key_reserved] ${jsonKeyReservedMessage(path)}`);
}

/**
 * #5751: a delegated resolver's JSON_KEY_RESERVED refusal, answered in the same `[json_key_reserved] <path>: …` form as the
 * inline node writers ({@link reservedJsonKeyRefusal}), so an MCP caller reads one code whichever door refused the key.
 * The text is rebuilt from `extensions.path`, never copied from the error, so it names the path and never a value.
 */
function delegatedJsonKeyReservedResult(error: unknown): ReturnType<typeof refusalResult> | null {
  if (!(error instanceof GraphQLError) || error.extensions?.code !== 'JSON_KEY_RESERVED') return null;
  const path = error.extensions.path;
  return typeof path === 'string' ? refusalResult(`[json_key_reserved] ${jsonKeyReservedMessage(path)}`) : null;
}

/**
 * The generic internal-fault result (#1789, cor:api:260:01): fixed code and message plus the request id, as structured
 * data a client reads and as text for one that cannot. The complete exception goes to the log under that id.
 */
export function toolFaultResult(error: unknown, site: string) {
  const requestId = faultRequestId();
  logInternalFault('mcp', site, requestId, error);
  return {
    isError: true as const,
    ...textResult(internalFaultText(requestId)),
    structuredContent: { error: internalFaultEnvelope(requestId) },
  };
}

/** #1793: same structured error carrier as faults, with only caller-safe rate metadata. */
function rateLimitedResult(error: RateLimited) {
  return { isError: true as const, ...textResult(error.message), structuredContent: { error: {
    code: 'RATE_LIMITED' as const, message: error.message, retryAfterSeconds: error.extensions.retryAfterSeconds,
    fieldClass: error.extensions.fieldClass,
  } } };
}

/**
 * hadron-internal#40 (rulings 0196/0197): a resolved read over a resolution limit is a trusted, typed refusal, never
 * the generic fault: its fixed text (which names only the limit and the raw remedy) plus the code and the limit as
 * structured data. Nothing partial accompanies it.
 */
export function resolutionLimitResult(error: ContentResolutionLimitError) {
  return { isError: true as const, ...textResult(error.message), structuredContent: { error: {
    code: error.extensions.code as string, message: error.message, limit: error.limit,
  } } };
}

/**
 * #5015 (cor:acl:150:04): an owner-limit refusal reaches every MCP client as `[owner_limit_reached] <message>`, whichever
 * tool's door raised it. The message is already in the form for this caller (#5009: no number for a writer who may not
 * manage the owner), so nothing here adds or removes detail.
 */
export function ownerLimitResult(error: OwnerLimitReachedError) {
  return refusalResult(`[owner_limit_reached] ${error.message}`);
}

/** #5019 (cor:dmo:060:19): the node-size refusal, in the same shape, whichever tool's door raised it. */
export function nodeContentLimitResult(error: NodeContentTooLargeError) {
  return refusalResult(`[node_content_too_large] ${error.message}`);
}

/**
 * #725 (cor:api:170:03): a query named a field a strict collection does not declare. The message already names only the caller's own
 * field and the collection the caller named, so nothing here adds or removes detail.
 */
export function fieldNotDeclaredResult(error: FieldNotDeclaredError) {
  return refusalResult(`[field_not_declared] ${error.message}`);
}

/**
 * The MCP fallback boundary (#1695, #1789). Classify before reading a message/code: a Prisma error may contain
 * arguments, paths and internal ids. A typed domain refusal keeps its wording (and is flagged isError); everything else,
 * including a plain Error however familiar its text, is a fault and returns only the generic envelope.
 */
export function toolErrorResult(
  error: unknown,
  domainText: () => string,
  site = 'mcp_tool',
): ReturnType<typeof refusalResult> | ReturnType<typeof toolFaultResult> | ReturnType<typeof rateLimitedResult>
  | ReturnType<typeof resolutionLimitResult> | ToolRefusalResult | NonNullable<ReturnType<typeof attestationRefusalResult>> {
  // #5168: a URN library refusal quotes the caller's value; conceal it before `domainText` reads the message.
  concealRefEcho(error);
  const moduleRefusal = moduleRefusalResult(error);
  if (moduleRefusal) return moduleRefusal;
  if (error instanceof RateLimited) return rateLimitedResult(error);
  if (isContentResolutionLimitError(error)) return resolutionLimitResult(error);
  if (error instanceof OwnerLimitReachedError) return ownerLimitResult(error);
  if (error instanceof NodeContentTooLargeError) return nodeContentLimitResult(error);
  if (error instanceof FieldNotDeclaredError) return fieldNotDeclaredResult(error);
  const reservedKey = delegatedJsonKeyReservedResult(error);
  if (reservedKey) return reservedKey;
  const attestation = attestationRefusalResult(error);
  if (attestation) return attestation;
  // #5489 review: the task-role CHECK's refusal answers typed, never as a fault carrying the driver's text.
  if (isTaskRoleRunnableViolation(error)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
  // #6153: an instruction placement refusal answers in the same words on every MCP door, whichever catch reaches it.
  const placementText = instructionPlacementRefusalText(error) ?? specPlacementRefusalText(error); // #6228: the spec one too
  if (placementText) return refusalResult(placementText);
  if (containsDatabaseDiagnostic(error) || !isTrustedRefusal(error)) return toolFaultResult(error, site);
  return refusalResult(domainText());
}

/**
 * #7459 (cor:api:140:01): the typed refusal for a URN argument no URN can be: `[bad_user_input]` text, as every MCP tool words an
 * unqualified URN, and the URN_NOT_QUALIFIED code as structured data. It names the argument and quotes nothing (ruling #5225).
 */
export function malformedUrnResult(argument: string) {
  const message = malformedUrnRefusalText(argument);
  return { ...refusalResult(`[bad_user_input] ${message}`), structuredContent: { error: { code: 'URN_NOT_QUALIFIED' as const, message } } };
}

/** Catch before the SDK serializes an uncaught tool exception's raw message. */
export function withToolErrorBoundary(
  name: string,
  callback: (args: unknown, extra: unknown) => unknown,
) {
  return async (args: unknown, extra: unknown) => {
    // #7459: a NUL or a lone surrogate in a URN argument is refused here, typed, before the tool reads anything.
    const malformed = malformedUrnArgument(args);
    if (malformed !== null) return malformedUrnResult(malformed);
    try {
      return await callback(args, extra);
    } catch (error) {
      concealRefEcho(error); // #5168, as in toolErrorResult: the rethrown refusal is serialized by its message.
      const moduleRefusal = moduleRefusalResult(error);
      if (moduleRefusal) return moduleRefusal;
      if (error instanceof RateLimited) return rateLimitedResult(error);
      if (isContentResolutionLimitError(error)) return resolutionLimitResult(error);
      if (error instanceof OwnerLimitReachedError) return ownerLimitResult(error);
      if (error instanceof NodeContentTooLargeError) return nodeContentLimitResult(error);
      if (error instanceof FieldNotDeclaredError) return fieldNotDeclaredResult(error);
      const attestation = attestationRefusalResult(error);
      if (attestation) return attestation;
      if (isTaskRoleRunnableViolation(error)) return refusalResult(`[task_role_not_runnable] ${TASK_ROLE_NOT_RUNNABLE_MESSAGE}`);
      const placementText = instructionPlacementRefusalText(error) ?? specPlacementRefusalText(error); // #6228: the spec one too
      if (placementText) return refusalResult(placementText);
      // A typed refusal retains the SDK's existing error handling; any other throw is a fault.
      if (!containsDatabaseDiagnostic(error) && isTrustedRefusal(error)) throw error;
      return toolFaultResult(error, `${name}:handler`);
    }
  };
}
