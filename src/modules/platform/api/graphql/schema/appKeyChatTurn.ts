/**
 * #7051 (QPX answered B, Holger 2026-12-16: "Yes, but only in chats kept in the App's shared memory"; what a key reads is
 * `cor:acl:010:01`): the key of an ORGANIZATION App, with no person signed in, may take the turns (`sendChatMessage`,
 * `processChatResponse`) of a chat kept in its own App's shared memory that was started for a person it may act for. This
 * file is the whole admission; the two mutations call it and nothing else widens.
 *
 * Three questions, each judged at the database on every turn and again inside the write transaction:
 *   1. {@link appKeyMayTakeChatTurns}: is the principal such a key? A pure App key (no user, no session, no impersonation, not
 *      a run), live, of an organization's installed App, that never held `host:operate` (`cor:agt:070:04`: a revoked scope
 *      never reopens it). A session-bound key (`cor:acl:010:04`) and a personal App's key are not: they keep FORBIDDEN.
 *   2. `appKeyChatLocFilter` (chatLoc.ts): is the chat kept in the App's own shared memory? Anything else is CHAT_NOT_FOUND.
 *   3. {@link admitAppKeyChatTurn}: was it started for a person the key may act for (`appKeyMayActFor`: a live member of the
 *      App, or a user it created)? A person removed since, or a chat with no recorded person, is CHAT_NOT_FOUND.
 *
 * The key gets no other write: the turn's own rows (the two messages, the chat's counters, extracted memory-wide data) are
 * the turn; creating, editing or deleting a node, and renaming, summarizing or deleting a chat, stay refused.
 */
import { isPureAppKeyShape } from '../../../../auth/lib/auth/pureAppKeyShape.js';
import { isRunPrincipal } from '../../../../auth/lib/auth/runPrincipal.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { keyMayReadAllInstalledDefinitions } from '../../../lib/auth/appIdFold.js';
import { teamSpaceAudienceFilter } from '../../../lib/auth/teamSpace.js';
import { chatNotFoundError } from '../../../lib/chatNotFound.js';
import { appKeyMayActFor } from './agentChatAccess.js';

/**
 * What a turn taken with the key records on each message it writes (`data.sentByApp`). Provenance for readers, written by the
 * server on a turn, and of the same trust as the message's `authorUserId`: a participant who may write nodes of the shared
 * memory can write it too, so nothing may authorize on it.
 */
export type SentByApp = { appId: string; forUserId: string };

/**
 * Is this principal a key that may take chat turns at all? The answer is the same for a shared chat and for a chat that
 * does not exist: a no is the caller's FORBIDDEN, so a host key or a session-bound key learns nothing about any chatId.
 * The key must be unrevoked now (the transaction asks again), its App live, installed and an organization's, and
 * `keyMayReadAllInstalledDefinitions` (the same rule as the App-wide definition read, #6690) holds.
 */
export async function appKeyMayTakeChatTurns(ctx: Context): Promise<boolean> {
  if (!ctx.appId || !ctx.appKeyId || ctx.userId) return false;
  if (!isPureAppKeyShape(ctx) || isRunPrincipal(ctx)) return false;
  if (ctx.requestSession?.refused || ctx.requestSession?.sessionId) return false;
  const key = await ctx.db.appKey.findFirst({ where: { id: ctx.appKeyId, appId: ctx.appId, revokedAt: null }, select: { id: true } });
  if (!key) return false;
  return keyMayReadAllInstalledDefinitions(ctx.db, ctx);
}

/** The App row the key's chat lookup is scoped to (an organization App: `appKeyMayTakeChatTurns` has said so). */
export async function appKeyTenant(ctx: Context): Promise<{ id: string; organizationId: string }> {
  const app = await ctx.db.app.findUnique({ where: { id: ctx.appId! }, select: { id: true, organizationId: true } });
  if (!app?.organizationId) throw chatNotFoundError();
  return { id: app.id, organizationId: app.organizationId };
}

/**
 * The turn's admission on the chat root, judged with the caller's current `ctx.db` (the transaction's client when called
 * from the write transaction). Returns the mark every message of the turn carries, or throws CHAT_NOT_FOUND. The chat is
 * re-read here, so a chat moved or a person removed between the lookup and the write is judged on what is committed now.
 * An encrypted shared memory is not admitted: the key holds no session key to read the chat's record with.
 */
export async function admitAppKeyChatTurn(ctx: Context, chat: { id: string; memoryId: string }): Promise<SentByApp> {
  if (!(await appKeyMayTakeChatTurns(ctx))) throw chatNotFoundError();
  const tenant = await appKeyTenant(ctx);
  const row = await ctx.db.node.findFirst({
    where: { id: chat.id, memoryId: chat.memoryId, deletedAt: null },
    select: { data: true, memory: { select: { isEncrypted: true } } },
  });
  const sharedHomeCount = await ctx.db.memory.count({
    where: { AND: [{ id: chat.memoryId, appId: tenant.id, ownerUserId: null, organizationId: tenant.organizationId }, teamSpaceAudienceFilter] },
  });
  const stored = row?.data as { userId?: unknown; scope?: unknown } | null;
  const forUserId = stored?.userId;
  // #7426: the memory the chat is kept in is the gate (cor:acl:010:01, QPX B); the stamp is judged beside it, never in its
  // place, and it must be `shared` (cor:cht:010:02: a chat in the App's shared memory carries it). A chat with no stamp is
  // not admitted either: `validateChatScopeInvariants` treats an app-class chat root without `data.scope` as corruption
  // (only personal and knowledge chats from before the stamp may lack one), so the turn would refuse it for every caller;
  // refusing it here makes the key's answer the same CHAT_NOT_FOUND as every other refusal, and not the turn's
  // CHAT_MEMORY_OUT_OF_SCOPE, which would tell the key that the chat exists. No count of stored chats is needed for that.
  const stampAllowed = stored?.scope === 'shared';
  if (!row || row.memory.isEncrypted || sharedHomeCount !== 1 || !stampAllowed || typeof forUserId !== 'string') throw chatNotFoundError();
  if (!(await appKeyMayActFor(ctx, forUserId))) throw chatNotFoundError();
  return { appId: tenant.id, forUserId };
}

/** The mark as stored on a message's `data`, or null for a message the platform or a signed-in person wrote. */
export function readSentByApp(data: unknown): SentByApp | null {
  const mark = (data as { sentByApp?: unknown } | null)?.sentByApp as Partial<SentByApp> | null | undefined;
  return mark && typeof mark.appId === 'string' && typeof mark.forUserId === 'string'
    ? { appId: mark.appId, forUserId: mark.forUserId }
    : null;
}
