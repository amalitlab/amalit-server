/**
 * #9576 (cor:dmo:140:01, :05; Holger's QAQA, 2026-12-30): the default deciders of question logs are ONE list for the
 * whole App, a setting of the App (`apps.question_default_deciders`), not of a log. An EMPTY list means the App's
 * managers have not chosen yet (the move found its logs' lists differ): each log then keeps its own.
 *
 * Every door that needs "who decides here" goes through {@link effectiveDefaultDeciders}, so the ask, the answer
 * gate and the log's own read agree.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';

/** A client (the pool or a transaction's) with the three tables read here. */
type Reader = Pick<Prisma.TransactionClient, 'memory' | 'app' | 'appMember'>;

/** The most people the App's list may hold (the log's own list held the same, cor:dmo:140:01). */
export const MAX_APP_DECIDERS = 20;

/** The memory's App id, or null for a memory that belongs to none. */
export async function appIdOfMemory(db: Pick<Prisma.TransactionClient, 'memory'>, memoryId: string): Promise<string | null> {
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { appId: true } });
  return memory?.appId ?? null;
}

/**
 * The App list of the memory's App; `[]` when the memory has no App or the managers have not chosen. Also `[]` for a member's
 * personal memory in the App (#9642): the App's list decides the App's shared logs, and a log of private questions there is decided
 * by the member alone, through its own list.
 */
export async function appDefaultDecidersOfMemory(db: Reader, memoryId: string): Promise<string[]> {
  const memory = await db.memory.findUnique({ where: { id: memoryId }, select: { appId: true, class: true, appMemberHolding: true } });
  const appId = memory?.appId ?? null;
  if (!appId || (memory!.class === 'personal' && memory!.appMemberHolding)) return [];
  const app = await db.app.findUnique({ where: { id: appId }, select: { questionDefaultDeciders: true } });
  return app?.questionDefaultDeciders ?? [];
}

/** The App's list when it has one, else the log's own (kept until the managers choose). */
export function effectiveDefaultDeciders(appList: readonly string[], logDefaults: readonly string[]): string[] {
  return appList.length > 0 ? [...appList] : [...logDefaults];
}

/**
 * Whether `userId` is a live member of the memory's live App now: a row in `app_members`, a user who is not deleted, an App
 * neither deleted nor uninstalled. False for a memory with no App. A worker, an Agent or an App key has no such row, so it never is one.
 */
export async function isAppMemberOfMemory(db: Reader, memoryId: string, userId: string): Promise<boolean> {
  const appId = await appIdOfMemory(db, memoryId);
  if (!appId) return false;
  const row = await db.appMember.findFirst({
    where: { appId, userId, user: { deletedAt: null }, app: { deletedAt: null, uninstalledAt: null } },
    select: { userId: true },
  });
  return row !== null;
}
