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
 * hadron-server#6899 (pull request 4): the entries whose classes belong to `shared`, `auth`, `core` and the composition are
 * written in `memoryLayerErrorMappings.ts` (`layer.*` below), which the memory-only server's list is made of; the entries of
 * the modules above `core` are written here, at their places in the order.
 *
 * Each entry states its Sentry column (`silenceInSentry`) on purpose; see `ClientErrorMapping` in
 * `core/lib/clientErrorMapping.ts`.
 */
import { mapping, type ClientErrorMapping } from '../../../modules/core/lib/clientErrorMapping.js';
import { SetAssetEnabledError } from '../../../modules/platform/controller/operations/setAgentAssetUploadEnabled.js';
import { TeamReadBusyError } from '../../../modules/proj/lib/agentTasks/teamReadBudget.js';
import { TemplateArgsTooDeepError } from '../../../modules/platform/lib/templateArgs.js';
import { GitCommandError } from '../../../tools/gh/integrations/github/execGit.js';
import * as layer from './memoryLayerErrorMappings.js';

export const CLIENT_ERROR_MAPPINGS: readonly ClientErrorMapping[] = [
  layer.taskRoleNotRunnable,
  layer.nodeContentTooLarge,
  // #5750: `args` nested past 32 levels at a render door. The caller's input, so silenced; the message is fixed.
  mapping(
    (err): err is TemplateArgsTooDeepError => err instanceof TemplateArgsTooDeepError,
    () => ({ code: 'BAD_USER_INPUT' }),
    { silenceInSentry: true },
  ),
  layer.ownerLimitReached,
  // #4455: the bounded team read (roster/composition/utilization) surfacing its budget expiry typed and RETRYABLE.
  // The error is already a GraphQLError carrying its code, but mapping it here guarantees the extensions merge at
  // the Apollo boundary and states the Sentry column. NOT silenced: these are the availability signal — the
  // P2028 incident (#4380) was found by counting them, so the issue stream keeps them.
  mapping(
    (err): err is TeamReadBusyError => err instanceof TeamReadBusyError,
    (err) => ({ ...err.extensions }),
    { silenceInSentry: false },
  ),
  layer.authStoreBusy,
  layer.encryptedVectorIndexNotAcknowledged,
  layer.queryTooComplex,
  layer.federationNotSupported,
  layer.urnNotQualified,
  layer.urnParse,
  layer.ambiguousLegacyUrn,
  layer.invalidChunkConfig,
  layer.sessionExpired,
  layer.assetUpload,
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
  layer.entityNotFound,
];
