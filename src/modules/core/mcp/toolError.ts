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
import { attestationRefusalResult } from '../lib/attestationRefusal.js';
import { isContentResolutionLimitError, type ContentResolutionLimitError } from '../lib/includes/resolutionBudget.js';
import { OwnerLimitReachedError } from '../../auth/lib/ownerLimits/errors.js';
import { NodeContentTooLargeError } from '../lib/nodeContentLimit.js';
import { UrnTextBudgetError } from '../../../shared/lib/urnTextBudget.js';
import { concealRefEcho, refusalText } from '../../../shared/lib/refEcho.js';
import { parseUrn, parseUrnV2, UrnNotQualifiedError, UrnParseError } from '../../../shared/lib/urn.js';
import { EVENT_CODE_REF_RE } from './eventCodeRef.js';
import { FieldNotDeclaredError } from '../lib/objectStore.js';
import { coreNeeds } from '../needs.js';
import { malformedUrnArgument, malformedUrnRefusalText } from './urnArgumentGate.js';
import { publicErrorExtensions } from '../../../shared/lib/errorDiagnostics.js';
import { NODE_URN_PREFIX } from '../../../shared/lib/urnScheme.js';
import { throwOnInvalidEntryCondition } from '../lib/edge-conditions/throwOnInvalidEntryCondition.js';
import { validateLocOrThrow } from '../lib/validateLocOrThrow.js';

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
 * Spec 041: a write to an encrypted memory whose key this caller is not served (never unlocked, released, or a held
 * personal key that is not theirs, cor:sec:040:02). Nothing is written, so it is an error result (#9384, from #9257's
 * seat finding AT0.19843.2.6 F1): it used to answer as a success, which a client branching on `isError` read as written.
 */
export function lockedMemoryRefusal() {
  return refusalResult('This memory is encrypted and locked — call amalit_unlock_memory first (spec 041).');
}

/**
 * #700: a caught URN library refusal as a tool result. A federated `<urn>@<instance>` is led by its code,
 * `[federation_not_supported]`; any other refusal keeps its text. The federated answer is the slot `toolRefusal`'s
 * (#7499; its filler is `composition/mcp/toolRefusals.ts`). #7902: the only one; the composition's tools use it too.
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
 * hadron-internal#115: the request's URN-text budget, answered with the code every client of the too-complex refusal reads,
 * its limit and the budget, in the `[code] message` form of the other coded refusals. The HTTP status of the GraphQL form is
 * left out: an MCP caller has no use for it. Never quotes a URN.
 */
function urnTextBudgetResult(error: UrnTextBudgetError) {
  const { code, limit, max } = error.extensions;
  return refusalResult(`[${String(code).toLowerCase()}] ${error.message}\nlimit: ${String(limit)}\nmax: ${String(max)}`);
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
  // hadron-internal#115: the request's URN-text budget, answered with its code like the other coded refusals.
  if (error instanceof UrnTextBudgetError) return urnTextBudgetResult(error);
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
      if (error instanceof UrnTextBudgetError) return urnTextBudgetResult(error); // hadron-internal#115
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

// ── the node write tools' refusals (#7499 PR 3: moved from the composition's MCP server) ──

/** A qualified memory address with an explicit empty node loc is a loc error,
 * rather than an unqualified-ref error. Other malformed refs retain their own
 * refusal; never put the supplied ref into this message. */
export function emptyNodeLocRefusal(ref: string, field: string) {
  const bare = ref.replace(NODE_URN_PREFIX, '');
  if (!/^(?:[^:]+:[^:]+:|[^:]+(?:::[^:]+)+::)$/.test(bare)) return null;
  try { validateLocOrThrow('', field); } catch (e) {
    if (e instanceof GraphQLError && e.extensions.code === 'BAD_USER_INPUT') return refusalResult(e.message);
    throw e;
  }
  return null;
}

/**
 * #1332: a trusted resolver refusal as `[<code>] <message>`, then its public extensions as
 * `key: value` lines (the comment tools' format). Only called for a trusted refusal.
 */
export function codedRefusalText(e: unknown): string {
  if (!(e instanceof GraphQLError)) return 'Error: refused';
  const { code, ...rest } = publicErrorExtensions(e.extensions ?? {});
  const extras = Object.entries(rest).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return [`[${String(code ?? 'ERROR').toLowerCase()}] ${e.message}`, ...extras].join('\n');
}

/**
 * #4039 (B4): the MCP form of `throwOnInvalidEntryCondition`: the same code, reason and detail, as the typed refusal text
 * the tools already use for a coded resolver refusal. Null when the write carries no entry condition or a valid one.
 */
export function entryConditionRefusal(loc: string, data: unknown) {
  try {
    throwOnInvalidEntryCondition(loc, data);
    return null;
  } catch (e) {
    if (e instanceof GraphQLError) return refusalResult(codedRefusalText(e));
    throw e;
  }
}

// #5203 S3 (#5197 blind F5): a refused NAME answers with the typed `[bad_user_input]` prefix, as an unstorable one does;
// every other refusal keeps its text.
export const createMemoryRefusalText = (e: unknown): string =>
  e instanceof GraphQLError && e.extensions?.code === 'BAD_USER_INPUT'
    ? `[bad_user_input] ${e.message}`
    : `Error: ${e instanceof Error ? e.message : 'create failed'}`;

/**
 * #7499: whether `e` is the message family's refusal of a generic `seq` write (`SEQ_PROTECTED`, raised through
 * `ownedNodeFamilies`' `orderedBySeq`). Recognised by its code: the class is `platform`'s, and no other refusal carries
 * that code.
 */
export function isSeqProtectedRefusal(e: unknown): e is GraphQLError {
  return e instanceof GraphQLError && e.extensions?.code === 'SEQ_PROTECTED';
}
