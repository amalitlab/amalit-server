/**
 * #6871 (cor:api:260:01): the client-error register `core` reads (`core/needs.ts`, slot `clientErrorMappings`) holds the same
 * entries as the list `formatError.ts` kept before the move, in the same order, and for each one the same code, the same
 * fixed text and the same Sentry column. One probe error per entry: the first entry that matches it must be its own, so the
 * order is pinned by the probes (an entry moved above another that also matches a probe answers for it), and what the entry
 * answers is pinned literally. A new entry fails the count until it is listed here with its answers.
 */
import { describe, expect, it } from 'vitest';
import { Prisma } from '../../generated/prisma/index.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { formatGraphQLError, isExpectedClientError, isTrustedRefusal } from '../../modules/core/api/graphql/formatError.js';
import { NodeContentTooLargeError } from '../../modules/core/lib/nodeContentLimit.js';
import { TASK_ROLE_NOT_RUNNABLE_MESSAGE } from '../../modules/core/lib/instructionRoles.js';
import { AssetUploadError } from '../../modules/core/controller/operations/beginAssetUpload.js';
import { SessionExpiredError } from '../../modules/core/lib/nodeCrypto.js';
import { TemplateArgsTooDeepError } from '../../modules/platform/lib/templateArgs.js';
import { SetAssetEnabledError } from '../../modules/platform/controller/operations/setAgentAssetUploadEnabled.js';
import { OwnerLimitReachedError } from '../../modules/auth/lib/ownerLimits/errors.js';
import { AuthStoreBusyError, AUTH_STORE_BUSY_MESSAGE, AUTH_STORE_UNREACHABLE_MESSAGE } from '../../modules/auth/lib/authStoreBusy.js';
import { TeamReadBusyError } from '../../modules/proj/lib/agentTasks/teamReadBudget.js';
import { GitCommandError } from '../../tools/gh/integrations/github/execGit.js';
import { FEDERATION_REASON } from '../../modules/fed/lib/federationRefusal.js';
import { UrnNotQualifiedError, UrnParseError } from '../../shared/lib/urn.js';
import { AmbiguousLegacyUrnError, EncryptedVectorIndexNotAcknowledgedError, InvalidChunkConfigError } from '../../shared/lib/entityRef/errors.js';
import { OrganizationNotFoundError } from '../../shared/lib/entityRef/entityNotFound.js';
import { QueryTooComplexError } from '../api/graphql/admissionComplexity.js';

const taskRoleViolation = new Prisma.PrismaClientUnknownRequestError(
  'PostgresError { code: "23514", message: "new row for relation \\"nodes\\" violates check constraint \\"chk_nodes_task_role_runnable\\"", severity: "ERROR" }',
  { clientVersion: 'test' },
);

interface Probe {
  /** Which entry this is, in the list's order. */
  name: string;
  error: unknown;
  code: string | undefined;
  /** The fixed text, when the entry renders the whole public error; undefined when it keeps the thrown message. */
  fixed?: string;
  silenced: boolean;
}

const PROBES: readonly Probe[] = [
  { name: 'task-role CHECK', error: taskRoleViolation, code: 'TASK_ROLE_NOT_RUNNABLE', fixed: TASK_ROLE_NOT_RUNNABLE_MESSAGE, silenced: true },
  { name: 'NodeContentTooLargeError', error: new NodeContentTooLargeError(10), code: 'NODE_CONTENT_TOO_LARGE', silenced: true },
  { name: 'TemplateArgsTooDeepError', error: new TemplateArgsTooDeepError(), code: 'BAD_USER_INPUT', silenced: true },
  { name: 'OwnerLimitReachedError', error: new OwnerLimitReachedError({ key: 'nodes', owner: { userId: 'u' }, limit: 3n, callerCanManageOwner: false }), code: 'OWNER_LIMIT_REACHED', silenced: true },
  { name: 'TeamReadBusyError', error: new TeamReadBusyError(new Error('x')), code: 'TEAM_READ_BUSY', silenced: false },
  { name: 'AuthStoreBusyError', error: new AuthStoreBusyError(new Error('driver text'), 'STORE_UNREACHABLE'), code: 'AUTH_STORE_BUSY', fixed: AUTH_STORE_UNREACHABLE_MESSAGE, silenced: false },
  { name: 'EncryptedVectorIndexNotAcknowledgedError', error: new EncryptedVectorIndexNotAcknowledgedError('m'), code: 'ENCRYPTED_VECTOR_INDEX_NOT_ACKNOWLEDGED', silenced: true },
  // The refusal carries its own code and text on the instance, so the entry adds nothing (`extensionsFor` is empty).
  { name: 'QueryTooComplexError', error: new QueryTooComplexError('depth', 5), code: undefined, silenced: true },
  { name: 'federation refusal', error: new UrnParseError('x@y', FEDERATION_REASON, 'node'), code: 'FEDERATION_NOT_SUPPORTED', silenced: true },
  { name: 'UrnNotQualifiedError', error: new UrnNotQualifiedError('bad', undefined, 'node'), code: 'URN_NOT_QUALIFIED', silenced: true },
  { name: 'UrnParseError', error: new UrnParseError('bad', 'reserved-word-slug', 'user'), code: 'BAD_USER_INPUT', silenced: true },
  { name: 'AmbiguousLegacyUrnError', error: new AmbiguousLegacyUrnError('x'), code: 'AmbiguousLegacyUrnError', silenced: true },
  { name: 'InvalidChunkConfigError', error: new InvalidChunkConfigError('overlap'), code: 'INVALID_CHUNK_CONFIG', silenced: true },
  { name: 'SessionExpiredError', error: new SessionExpiredError('m'), code: 'SESSION_EXPIRED', silenced: true },
  { name: 'AssetUploadError', error: new AssetUploadError('SCAN_PENDING', 'x'), code: 'SCAN_PENDING', silenced: true },
  { name: 'SetAssetEnabledError', error: new SetAssetEnabledError('NOT_FOUND', 'x'), code: 'NOT_FOUND', silenced: true },
  { name: 'GitCommandError', error: new GitCommandError(), code: 'GIT_COMMAND_FAILED', silenced: false },
  { name: 'EntityNotFoundError', error: new OrganizationNotFoundError('nosuch'), code: 'ORGANIZATION_NOT_FOUND', silenced: true },
];

describe('the client-error register (#6871)', () => {
  const list = () => coreNeeds.use('clientErrorMappings')();

  it('holds one entry per probe, in the pinned order', () => {
    expect(list()).toHaveLength(PROBES.length);
    PROBES.forEach((probe, i) => {
      const first = list().findIndex((m) => m.matches(probe.error));
      expect(first, `${probe.name} must be answered by entry ${i}`).toBe(i);
    });
  });

  it.each(PROBES.map((p) => [p.name, p] as const))('%s answers its code, fixed text and Sentry column as before', (_name, probe) => {
    const m = list().find((entry) => entry.matches(probe.error))!;
    expect(m.silenceInSentry).toBe(probe.silenced);
    expect(m.extensionsFor(probe.error).code).toBe(probe.code);
    if (probe.fixed !== undefined) expect(m.fixedMessageFor?.(probe.error)).toBe(probe.fixed);
    else expect(m.fixedMessageFor).toBeUndefined();
    expect(isTrustedRefusal(probe.error)).toBe(true);
    expect(isExpectedClientError(probe.error)).toBe(probe.silenced);
  });

  it('answers AuthStoreBusyError with the fixed text and no driver text, for both reasons', () => {
    const busy = new AuthStoreBusyError(new Error('driver text'), 'POOL_WAIT');
    expect(formatGraphQLError({ message: 'driver text', extensions: { code: 'INTERNAL_SERVER_ERROR' } }, busy).message).toBe(AUTH_STORE_BUSY_MESSAGE);
  });
});
