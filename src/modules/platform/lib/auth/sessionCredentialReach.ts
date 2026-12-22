/**
 * #1880 (S4): the body of `core`'s rule `sessionCredentialReach` (`core/needs.ts`, "Who may read or write a memory"),
 * what a worker session's credential may reach (QMG A, Holger 2026-12-15): "everything the holder may reach in the
 * organization (or person) that owns the worker's App, plus public knowledge", and never more than the holder may
 * reach. It NARROWS: it never admits a memory the holder's own gates refuse; it only takes away.
 *
 * The App and the holder are read from the credential's own row, never from the request's App selection or a header
 * (#1880 S4 gate, condition 3).
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import type { AccessOperation } from '../../../core/needs.js';

type Db = Pick<PrismaClient, 'workerSessionCredential' | 'app' | 'memory' | 'worker'>;

/** The memory ids of `memoryIds` a worker session's credential may reach for `operation`. */
export async function sessionCredentialAllows(
  db: Db,
  credentialId: string,
  memoryIds: readonly string[],
  operation: AccessOperation,
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(memoryIds)].filter(Boolean);
  if (ids.length === 0) return new Set();
  const credential = await db.workerSessionCredential.findUnique({
    where: { id: credentialId },
    select: { appId: true, holderUserId: true, workerId: true },
  });
  if (!credential) return new Set();
  const app = await db.app.findUnique({ where: { id: credential.appId }, select: { organizationId: true, ownerUserId: true } });
  if (!app) return new Set();
  const rows = await db.memory.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, class: true, userId: true, organizationId: true, ownerUserId: true, visibility: true },
  });

  // A write may not reach another worker's own working memory; it may still read it (the drafted rule, QMG A).
  let workerMemories = new Set<string>();
  let ownWorkingMemory: string | null = null;
  if (operation === 'write') {
    const workers = await db.worker.findMany({ where: { memoryId: { in: rows.map((r) => r.id) } }, select: { id: true, memoryId: true } });
    workerMemories = new Set(workers.map((w) => w.memoryId).filter((id): id is string => !!id));
    ownWorkingMemory = workers.find((w) => w.id === credential.workerId)?.memoryId ?? null;
  }

  const ofAppOwner = (row: { organizationId: string | null; ownerUserId: string | null }): boolean =>
    app.organizationId ? row.organizationId === app.organizationId : !!app.ownerUserId && row.ownerUserId === app.ownerUserId;

  const allowed = new Set<string>();
  for (const row of rows) {
    // The holder's own personal and private memories, also on the holder's own person App.
    if ((row.class === 'personal' || row.class === 'private') && row.userId === credential.holderUserId) continue;
    if (ofAppOwner(row)) {
      if (operation === 'write' && workerMemories.has(row.id) && row.id !== ownWorkingMemory) continue;
      allowed.add(row.id);
      continue;
    }
    // Public knowledge of any owner: read, list and record; never written.
    if (row.class === 'knowledge' && row.visibility === 'PUBLIC' && operation !== 'write' && operation !== 'delete') allowed.add(row.id);
  }
  return allowed;
}
