/**
 * #4731 (Rook's LOW on #4719, Anita's F2): a sync's failure text is stored on the memory (`sync_error`) and returned to its
 * caller, so it must not carry infrastructure detail. A driver or Prisma connection failure names `host:port` ("connect
 * ECONNREFUSED 10.0.0.5:5432", Prisma P1001), and the sync-run lock's own connect is one such failure.
 *
 * Fixed text for an INFRASTRUCTURE fault (a Prisma client error, a Node system error with a syscall, a Postgres error with
 * a SQLSTATE) plus its code.
 *
 * #2808 (cor:api:260:01, coordinator ruling https://github.com/amalitlab/hadron-server/issues/2808#issuecomment-7753777606):
 * only a READABLE sync error keeps its own message (`isReadableSyncError`); a plain `Error`, any class not listed there and a
 * thrown non-Error are faults and store `INTERNAL_SYNC_FAILURE`. The sync's catch logs the whole exception, so the detail
 * stays in the server log. A typed text names only what a reader of the memory can already read: its own source, files,
 * locs and counts, or a validator's message.
 */
import { GitCommandError } from './execGit.js';
import { GitSourceError } from '../../lib/gitSource.js';
import { InvalidNodeNameError } from '../localFs/loadGraphFromFs.js';
import { InvalidRootMemoryError } from '../localFs/loadNodeFromFs.js';
import { GitRefError } from '../../lib/gitRef.js';
import { EncryptedMemoryFenceError } from './mirrorCheckoutLock.js';

export const INTERNAL_SYNC_FAILURE = 'sync failed (internal)';

/**
 * #2808: a sync refusal written to be read by the memory's readers, typed at its throw site (never by matching text).
 * The sync's own typed refusals (`GitSyncUnreadableFileError`, `GitSyncEncryptedMemoryError`,
 * `GitSyncRecoveryReviewRequired`) extend it too.
 */
export class GitSyncRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitSyncRefusalError';
  }
}

/**
 * #2808: the refusal texts with no variable part. The one-time migration `20261215235000_rescrub_git_sync_errors` keeps
 * exactly these (with the other fixed texts); a change here is a change to that keep-list's premise, so its pin
 * (`scrubSyncErrors2808.test.ts`) names the keys.
 */
export const SYNC_REFUSAL_TEXT = {
  readBranchChanged: 'Git sync Read branch changed while syncing; retry with the current Memory config.',
  readmeRenamed: 'Git root README memory was renamed while syncing; retry with the current memory.',
  readmeRootIdMissing: 'Git root README must carry the existing live root id before migration; add its id to frontmatter.',
  readmeSlugOccupied: 'Git root README slug is occupied by an API node; an authorized operator must move it or delete it if redundant before sync.',
  defaultBranchUnresolved: 'Git sync could not resolve the remote default branch; set readBranch explicitly.',
} as const;

/**
 * #2808 (#6832 F8): the classes whose message a failed sync stores and returns as is. "Readable" is the whole set: the
 * `GitSyncRefusalError` family plus the classes below that do not extend it (`GitCommandError` and the others), so a
 * "typed refusal" is only the first part. Anything else is a fault, by default: among the
 * classes that can reach the sync's catch, `GitSyncTargetMovedError` and the pending-edge promotion error (another memory's
 * ids), `GitSyncUnsettledParking`, `EdgeEndpointPreflightStale`, the boot-prompt guard, `InvalidNodeLocError` (its text can
 * carry a checkout path), `ScopedMintError` and `ProjectionPathError` are stored as fixed text.
 */
export function isReadableSyncError(error: unknown): error is Error {
  return error instanceof GitSyncRefusalError
    || error instanceof GitCommandError // fixed, credential-free text (#1578)
    || error instanceof GitSourceError // the memory's own stored source
    || error instanceof GitRefError // the memory's own readBranch, or the repo's default branch name
    || error instanceof InvalidNodeNameError // a file of the repo
    || error instanceof InvalidRootMemoryError // fixed texts (INVALID_ROOT_MEMORY_TEXT)
    || error instanceof EncryptedMemoryFenceError; // fixed text
}

type Faultish = { name?: unknown; code?: unknown; syscall?: unknown; errno?: unknown; severity?: unknown };

/** The fixed text for an infrastructure fault, or null when the error is not one (keep its message). */
export function infrastructureFaultText(error: unknown): string | null {
  if (error === null || typeof error !== 'object') return null;
  const e = error as Faultish;
  const code = typeof e.code === 'string' ? e.code : undefined;
  const infrastructure =
    (typeof e.name === 'string' && e.name.startsWith('PrismaClient'))
    || typeof e.syscall === 'string'
    || typeof e.severity === 'string'
    // Prisma's Pnnnn or a five-character SQLSTATE. An application error that happens to carry such a code is redacted too: the safe side.
    || (code !== undefined && /^(P\d{4}|[0-9A-Z]{5})$/.test(code));
  if (!infrastructure) return null;
  return code !== undefined && /^\w{1,32}$/.test(code) ? `${INTERNAL_SYNC_FAILURE} (${code})` : INTERNAL_SYNC_FAILURE;
}

/** What a failed sync stores in `sync_error` and returns as `error`: a typed refusal's own text, else fixed text. */
export function syncFailureText(error: unknown): string {
  return infrastructureFaultText(error) ?? (isReadableSyncError(error) ? error.message : INTERNAL_SYNC_FAILURE);
}
