/**
 * The client-error register's entries (#6871, cor:api:260:01, #918, #1174): every class of error that is a caller's refusal
 * and not a server fault, in the order `formatGraphQLError` tries them (the first match answers). `core` owns the functions
 * that read the list (`core/api/graphql/formatError.ts`) and declares the required slot `clientErrorMappings`; this file is
 * what the composition fills it with, because the list names classes of every module and only the composition may import
 * them all. A class missing here is not simply concealed: `isTrustedRefusal` trusts any `GraphQLError` that carries a code of
 * its own, so `AuthStoreBusyError` would answer with its thrown text instead of its fixed one. The slot is required, so no
 * server runs with an entry missing, and `clientErrorMappings6871.test.ts` pins every entry's class, order, code, fixed text
 * and Sentry column.
 *
 * Each entry states its Sentry column (`silenceInSentry`) on purpose; see `ClientErrorMapping` in
 * `core/lib/clientErrorMapping.ts`.
 */
import { mapping, type ClientErrorMapping } from '../../../modules/core/lib/clientErrorMapping.js';
import { isTaskRoleRunnableViolation, TASK_ROLE_NOT_RUNNABLE_CODE, TASK_ROLE_NOT_RUNNABLE_MESSAGE } from '../../../modules/core/lib/instructionRoles.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../shared/lib/urn.js';
import { concealRefEcho } from '../../../shared/lib/refEcho.js';
import { FEDERATION_CODE, FEDERATION_REASON, isFederationRefusal } from '../../../modules/fed/lib/federationRefusal.js';
import { AmbiguousLegacyUrnError, EncryptedVectorIndexNotAcknowledgedError, InvalidChunkConfigError } from '../../../shared/lib/entityRef/errors.js';
import { EntityNotFoundError } from '../../../shared/lib/entityRef/entityNotFound.js';
import { AssetUploadError } from '../../../modules/core/controller/operations/beginAssetUpload.js';
import { SetAssetEnabledError } from '../../../modules/platform/controller/operations/setAgentAssetUploadEnabled.js';
import { QueryTooComplexError } from './admissionComplexity.js';
import { TeamReadBusyError } from '../../../modules/proj/lib/agentTasks/teamReadBudget.js';
import { OwnerLimitReachedError } from '../../../modules/auth/lib/ownerLimits/errors.js';
import { NodeContentTooLargeError } from '../../../modules/core/lib/nodeContentLimit.js';
import { TemplateArgsTooDeepError } from '../../../modules/platform/lib/templateArgs.js';
import { AuthStoreBusyError, authStoreBusyMessage, normalizeAuthStoreBusyReason } from '../../../modules/auth/lib/authStoreBusy.js';
import { GitCommandError } from '../../../tools/gh/integrations/github/execGit.js';
import { SessionExpiredError } from '../../../modules/core/lib/nodeCrypto.js';

export const CLIENT_ERROR_MAPPINGS: readonly ClientErrorMapping[] = [
  // #5489 review (Ella F1, Bob P2): the net under every node writer the doors' typed check does not reach (and a race past
  // it): the database CHECK chk_nodes_task_role_runnable refusing a row answers its typed refusal with a fixed message,
  // never the raw driver text (which echoes the row). Nothing was written: the statement failed.
  mapping(
    (err): err is unknown => isTaskRoleRunnableViolation(err),
    () => ({ code: TASK_ROLE_NOT_RUNNABLE_CODE }),
    { silenceInSentry: true, fixedMessageFor: () => TASK_ROLE_NOT_RUNNABLE_MESSAGE },
  ),
  // #5009: an owner reached a limit. The caller's to resolve (delete, or ask the owner), so silenced; the extensions are the contract.
  // #5019: `NODE_CONTENT_TOO_LARGE` with `maxBytes` only, never the measured size. A caller's input is not a server fault.
  mapping(
    (err): err is NodeContentTooLargeError => err instanceof NodeContentTooLargeError,
    (err) => ({ ...err.extensions, code: 'NODE_CONTENT_TOO_LARGE' }),
    { silenceInSentry: true },
  ),
  // #5750: `args` nested past 32 levels at a render door. The caller's input, so silenced; the message is fixed.
  mapping(
    (err): err is TemplateArgsTooDeepError => err instanceof TemplateArgsTooDeepError,
    () => ({ code: 'BAD_USER_INPUT' }),
    { silenceInSentry: true },
  ),
  mapping(
    (err): err is OwnerLimitReachedError => err instanceof OwnerLimitReachedError,
    (err) => ({ ...err.extensions }),
    { silenceInSentry: true },
  ),
  // #4455: the bounded team read (roster/composition/utilization) surfacing its budget expiry typed and RETRYABLE.
  // The error is already a GraphQLError carrying its code, but mapping it here guarantees the extensions merge at
  // the Apollo boundary and states the Sentry column. NOT silenced: these are the availability signal — the
  // P2028 incident (#4380) was found by counting them, so the issue stream keeps them.
  mapping(
    (err): err is TeamReadBusyError => err instanceof TeamReadBusyError,
    (err) => ({ ...err.extensions }),
    { silenceInSentry: false },
  ),
  // #4471: a busy store during the API-key credential check, thrown from the auth middleware — so
  // most often from the Apollo context builder (#1303's surface), where Apollo would otherwise wrap
  // it as an untyped INTERNAL_SERVER_ERROR. Availability signal like TEAM_READ_BUSY — NOT silenced:
  // pool exhaustion during auth is countable evidence, the shape the P2028 incident (#4380) was
  // found by counting.
  // #4591 (cor:aut:010:05, cor:api:260:01): the public error is fixed values only. `instanceof` proves the class, not
  // that a subclass or a late mutation kept the message and extensions intact. The 503 does not depend on this render:
  // Apollo consumes the thrown `extensions.http` before `formatError` runs.
  mapping(
    (err): err is AuthStoreBusyError => err instanceof AuthStoreBusyError,
    (err) => ({
      code: 'AUTH_STORE_BUSY',
      retryable: true,
      reason: normalizeAuthStoreBusyReason(err.extensions?.reason),
    }),
    {
      silenceInSentry: false,
      fixedMessageFor: (err) => authStoreBusyMessage(err.extensions?.reason),
    },
  ),
  // #3009: declining the encrypted-vector disclosure is a caller refusal on both consumers of this list.
  mapping(
    (err): err is EncryptedVectorIndexNotAcknowledgedError => err instanceof EncryptedVectorIndexNotAcknowledgedError,
    (err) => ({ code: 'ENCRYPTED_VECTOR_INDEX_NOT_ACKNOWLEDGED', disclosure: err.disclosure, memoryRef: err.memoryRef }),
    { silenceInSentry: true },
  ),
  // hadron-internal#3 L4: an over-limit operation is the caller's, not a fault. The refusal already carries its fixed
  // text and `extensions` (code, limit, max, http status), so nothing is added.
  mapping(
    (err): err is QueryTooComplexError => err instanceof QueryTooComplexError,
    () => ({}),
    { silenceInSentry: true },
  ),
  // #700 (cor:urn:010:02): a federated `<urn>@<instance>` has its own code. Ahead of the two library mappings below,
  // which would otherwise answer it as unqualified or as bad input.
  mapping(isFederationRefusal, () => ({ code: FEDERATION_CODE, reason: FEDERATION_REASON }), { silenceInSentry: true }),
  // Spec 022: surface UrnNotQualifiedError with a stable error code so external
  // callers can branch on it programmatically. #5168: never the value the caller typed (no `offendingValue`, and the
  // message is concealed by `concealRefEcho` in `formatGraphQLError`): a token pasted into a ref came back verbatim.
  mapping(
    (err): err is UrnNotQualifiedError => err instanceof UrnNotQualifiedError,
    (err) => ({
      code: 'URN_NOT_QUALIFIED',
      expectedType: err.expectedType,
    }),
    { silenceInSentry: true },
  ),
  // A malformed-grammar / bad-slug URN is caller error, not a server fault.
  // parseUrn / validateUserSlug (create boundaries, e.g. cloneMemory's
  // targetUrn) throw UrnParseError; without this it would surface as
  // INTERNAL_SERVER_ERROR. #5168: the `reason` is the contract; the offending segment is the caller's own text and is
  // not relayed.
  mapping(
    (err): err is UrnParseError => err instanceof UrnParseError,
    (err) => ({
      code: 'BAD_USER_INPUT',
      reason: err.reason,
    }),
    { silenceInSentry: true },
  ),
  // #697: a legacy URN matching >1 live row through the stored alias map fails
  // LOUDLY with this typed code (never a silent wrong resolve).
  mapping(
    (err): err is AmbiguousLegacyUrnError => err instanceof AmbiguousLegacyUrnError,
    // #5168: the code only; the ref is the caller's own text.
    (err) => ({ code: 'AmbiguousLegacyUrnError' }),
    { silenceInSentry: true },
  ),
  // #3136 review (local seat F1): AmbiguousUserRefError is deliberately NOT
  // mapped. No GraphQL path throws it raw — every resolveUserRefOrEmail caller
  // already answers the same condition typed: resolveRefArg and
  // resolveGranteeId as BAD_USER_INPUT, workersHeldBy as an empty page
  // (resolveUserRef, which effectiveAccess/cloneAgent call, never throws it).
  // A central AMBIGUOUS_USER_REF code would mint a permanent synonym of the
  // existing BAD_USER_INPUT answer (cor:agt:110:01) and — because
  // resolveUserRefOrEmail reads the full user table for cross-org shares — an
  // account-existence oracle no read gate covers (cor:api:140:02/:03). The
  // per-surface disposition lives on the class doc (entityRef/errors.ts).
  // #3136: updateMemory's chunk-dial validation threw this raw, so a mis-set
  // chunkOverlap surfaced as INTERNAL_SERVER_ERROR while calling itself "the
  // friendly typed error at the API boundary". The code is the message's own
  // SCREAMING_SNAKE prefix — nothing ever reached the wire under the doc's old
  // 'InvalidChunkConfigError' spelling, so the convention governs. Sentry: a
  // caller's invalid dials are theirs (the DB CHECK backstop still exists for
  // state that slips past the boundary).
  mapping(
    (err): err is InvalidChunkConfigError => err instanceof InvalidChunkConfigError,
    (err) => ({ code: 'INVALID_CHUNK_CONFIG', reason: err.reason }),
    { silenceInSentry: true },
  ),
  // #3136: encrypt/decrypt on an encrypted memory with no active session key
  // used to be a bare Error('SESSION_EXPIRED: …') that only the surfaces which
  // hand-wrapped it (comments/teamChat/teamRole/channels, and teamAttention
  // before #2027 S11 retired its scan) typed;
  // every other read/write path surfaced INTERNAL_SERVER_ERROR. Throwing the
  // typed class at the source (nodeCrypto) and mapping it once gives every path
  // the code those wrapped sites already deliver — message prefix unchanged, so
  // the internal startsWith('SESSION_EXPIRED') catchers are untouched.
  // Sentry: silenced — the hand-wrapped sites were already skipped by the
  // plugin's non-INTERNAL_SERVER_ERROR branch; this is parity, not a new
  // silence. The condition is caller session state (never unlocked, or the
  // key-cache idle TTL #1114 released it), not a server fault.
  mapping(
    (err): err is SessionExpiredError => err instanceof SessionExpiredError,
    (err) => ({ code: 'SESSION_EXPIRED', memoryId: err.memoryId }),
    { silenceInSentry: true },
  ),
  // #918: every asset refusal in one branch, taking the code off the instance —
  // MALWARE_BLOCKED, SCAN_PENDING, SCAN_BLOCKED, NOT_FOUND, the MIME/size
  // rejections, and anything the class gains later. Mapping the class rather
  // than enumerating its codes is the point: a new refusal reaches the wire
  // typed without anyone remembering to come back here.
  //
  // Sentry: silenced (#1140). Mapping these for the wire and silencing them in
  // the issue stream were proposed together; @Holger split them (2026-09-06)
  // and took the wire half first, because of `ASSET_BYTES_GONE`: a row whose
  // object is missing is genuine server-state inconsistency, and this was its
  // only alarm. That alarm now lives where the inconsistency is DISCOVERED:
  // the bytes-missing sweep (src/modules/core/jobs/sweepAssetBytes.ts, #1140 slice B) and
  // the restore path raise `asset.bytes_missing` (src/lib/asset/bytesMissingAlarm.ts).
  // A caller meeting the refusal is not a fault to report here.
  mapping(
    (err): err is AssetUploadError => err instanceof AssetUploadError,
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
  // #2979: setAgentAssetUploadEnabled's refusals (PERMISSION_DENIED, NOT_FOUND) are caller errors with a code on the
  // instance, exactly as AssetUploadError above. The message is the operation's fixed text (no ref, no id), so it is
  // safe to show, and #1946's same-answer property for an unreadable-vs-absent Agent is kept by the resolver's gate.
  // Silenced in Sentry: a refused caller is not a server fault.
  mapping(
    (err): err is SetAssetEnabledError => err instanceof SetAssetEnabledError,
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
  // #1578/#1789: git failures carry a FIXED message by design (argv and stderr can hold the installation token), so the
  // text is safe and the code is the class's own. Still reported: a failing sync is ours to know about.
  mapping(
    (err): err is GitCommandError => err instanceof GitCommandError,
    (err) => ({ code: err.code }),
    { silenceInSentry: false },
  ),
  // #1174: every "that ref names nothing" error, by BASE CLASS — the code
  // comes off the instance, so a not-found added later is typed on the wire
  // without touching this file (the AssetUploadError lesson above).
  //
  // Before this, the code existed only inside the message
  // (`ORGANIZATION_NOT_FOUND: nosuch.example`) while `extensions.code` said
  // INTERNAL_SERVER_ERROR, so no client could classify a typo without parsing
  // prose — `conventions:the-error-code-is-the-contract-the-prose-is-not`.
  //
  // Sentry: SILENCED, and that is half the fix rather than a tidy-up. The
  // issue's sharpest argument is about ALERTING — INTERNAL_SERVER_ERROR is
  // what an operator builds a page-me rule on, so a user's typo trips the
  // alarm that should mean the server broke. Mapping the code alone would move
  // that noise from the wire to the issue stream instead of removing it. Every
  // one of these is raised by a `resolve<Entity>Ref` on a CALLER-SUPPLIED ref:
  // the miss is a fact about the ref, not about us — the same call already
  // taken for URN_NOT_QUALIFIED above.
  mapping(
    (err): err is EntityNotFoundError => err instanceof EntityNotFoundError,
    // #5168: the code only. The `ref` extension relayed the caller's value verbatim; the instance keeps it for logs.
    (err) => ({ code: err.code }),
    { silenceInSentry: true },
  ),
];
