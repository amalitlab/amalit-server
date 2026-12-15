/**
 * #1734 (hrn:node:hadronmemory.com:specs:cor:acl:010:01): may a platform ADMIN / OWNER, by that role alone, delete
 * this USER-owned memory? They act on the memory and never on its content: nothing that reads or writes a node, a comment,
 * a chat or a file asks this. Never a personal or private memory (its strict owner's, hrn:node:hadronmemory.com:specs:cor:acl:010:02)
 * and never a per-user chat holding; only as themselves, so not under impersonation, as an App key or as a run.
 */
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { isUserHolding } from './userHolding.js';

export function platformAdminActsOnUserOwnedMemory(
  caller: { userId?: string | null; impersonation?: unknown; roles?: readonly string[]; clientId?: string | null },
  memory: { class: string; ownerUserId: string | null; userId: string | null; userMemoryOfAgentId: string | null },
): boolean {
  if (memory.ownerUserId === null || memory.userId !== null) return false;
  if (memory.class === 'personal' || memory.class === 'private' || isUserHolding(memory)) return false;
  if (!caller.userId || caller.impersonation || isRunPrincipal(caller)) return false;
  return caller.roles?.includes('ADMIN') === true || caller.roles?.includes('OWNER') === true;
}
