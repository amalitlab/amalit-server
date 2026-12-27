/**
 * #8882 (#6382 W8): where a Worker keeps its working notes, its "workspace": a memory and a loc prefix inside it.
 *
 * - A Worker with its own working memory (`Worker.memoryId` set) works at the root of that memory, as before. Q9 of the
 *   plan (hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge): a main-Agent Worker that
 *   already has one keeps it as an ordinary memory.
 * - A Worker of the App's main Agent (`App.mainAgentId`) with no memory of its own works in the App's shared memory
 *   (the `class = 'app'` memory keyed `(appId, sharedMemoryOfAgentId = mainAgentId)`), under `workers:<worker-id>:`. Its
 *   state note is `workers:<worker-id>:state`, its handoffs `workers:<worker-id>:handoffs:…`, its shed checkpoints
 *   `workers:<worker-id>:sheds:…`, so two such Workers never read each other's notes as their own. The id, not the slug:
 *   QAFR re-mints the slug on every rename. Readers follow the shared memory's own rule (cor:acl:010:01, QAHJ = A).
 *
 * The shared memory's id is resolved when it is read and NEVER stored in `workers.memory_id`. Two access rules key on that
 * column as "this Worker's own working memory": `sessionCredentialAllows` (a credential may not write another Worker's
 * own working memory) and `getWorkerMemoryAccess` (a holder reaches its Worker's working memory). Stored, the shared memory
 * would be closed to every other Worker's credential and opened whole to each holder as "theirs". `deleteWorker` deletes
 * the column's memory, so the shared memory is out of its reach by construction (and guarded there besides).
 */
import { isAppTenantRow } from '../../core/lib/auth/appIdTenant.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';
import type { DbClient } from '../../../shared/integrations/db/dbClient.js';

/** The loc prefix of a main-Agent Worker's notes in the App's shared memory. */
export function workerSharedLocPrefix(workerId: string): string {
  return `workers:${workerId}:`;
}

export type WorkerWorkspace = {
  memoryId: string;
  /** `''` in the Worker's own working memory; `workers:<worker-id>:` in the App's shared memory. */
  locPrefix: string;
  /** True when the workspace is the App's shared memory. */
  shared: boolean;
};

type WorkerRow = { id: string; appId: string; agentId: string; memoryId: string | null };
type Reader = Pick<DbClient, 'app' | 'memory'>;

/** The App's shared memory of `agentId`, live and of the App's own tenant, or null. Creates nothing. */
export async function liveSharedMemoryOf(db: Reader, appId: string, agentId: string): Promise<string | null> {
  const app = await db.app.findUnique({ where: { id: appId }, select: { organizationId: true, ownerUserId: true } });
  if (!app) return null;
  const row = await db.memory.findUnique({
    where: { appId_sharedMemoryOfAgentId: { appId, sharedMemoryOfAgentId: agentId } },
    select: { id: true, class: true, deletedAt: true, organizationId: true, ownerUserId: true },
  });
  if (!row || row.deletedAt || row.class !== 'app') return null;
  if (!isAppTenantRow(row, app) || row.ownerUserId !== app.ownerUserId) return null;
  return row.id;
}

/** Is this Worker one of its App's main Agent's, with no working memory of its own (so it works in the shared memory)? */
export async function usesSharedWorkspace(db: Pick<DbClient, 'app'>, worker: WorkerRow): Promise<boolean> {
  if (worker.memoryId) return false;
  const app = await db.app.findUnique({ where: { id: worker.appId }, select: { mainAgentId: true } });
  return !!app?.mainAgentId && app.mainAgentId === worker.agentId;
}

/**
 * The Worker's workspace as it stands, or null when it has none yet (a Worker whose memory is created at its first
 * session, or a main-Agent Worker whose App has no live shared memory). A read: it never creates anything.
 */
export async function resolveWorkerWorkspace(db: Reader, worker: WorkerRow): Promise<WorkerWorkspace | null> {
  if (worker.memoryId) return { memoryId: worker.memoryId, locPrefix: '', shared: false };
  if (!(await usesSharedWorkspace(db, worker))) return null;
  const memoryId = await liveSharedMemoryOf(db, worker.appId, worker.agentId);
  return memoryId ? { memoryId, locPrefix: workerSharedLocPrefix(worker.id), shared: true } : null;
}

/** {@link resolveWorkerWorkspace} by the Worker's id; null for a Worker that does not exist. */
export async function resolveWorkerWorkspaceById(db: Reader & Pick<DbClient, 'worker'>, workerId: string): Promise<WorkerWorkspace | null> {
  const worker = await db.worker.findUnique({ where: { id: workerId }, select: { id: true, appId: true, agentId: true, memoryId: true } });
  return worker ? resolveWorkerWorkspace(db, worker) : null;
}

/** The state note's loc in the workspace (`state` at the root of an own memory). */
export function stateNoteLoc(ws: Pick<WorkerWorkspace, 'locPrefix'>): string {
  return `${ws.locPrefix}state`;
}

/** Is `loc` inside this workspace? Every loc of an own memory is; in the shared memory only those under the prefix. */
export function locInWorkspace(ws: Pick<WorkerWorkspace, 'locPrefix'>, loc: string): boolean {
  return loc.startsWith(ws.locPrefix);
}

/** A Prisma `startsWith` value for `prefix`, escaped so a LIKE metacharacter in it matches only itself. */
export function likePrefix(prefix: string): string {
  return escapePrismaLikePattern(prefix);
}
