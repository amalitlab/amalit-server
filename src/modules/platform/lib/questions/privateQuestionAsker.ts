/**
 * #9642 (part B of #9576; cor:acl:010:01's exception, Holger's QAQV a): the ONE place that judges whether a caller may read, and
 * before its first answer amend or withdraw, a question asked privately to one member of an App. Such a question lives in a log
 * in that member's personal memory in the App; only the member reads that memory. This predicate opens one narrow way to one
 * question for its asker, and is asked only by the question operations (`resolvers.questions.ts`). It is deliberately NOT a
 * branch of the general memory read check (`canReadMemory`, `isMemoryReadableCached`, `getAccessibleMemoryIds`), which still say
 * no to the asker: search, node lists, the graph, exports, feeds and every other surface keep answering from those.
 *
 * Who the asker is (#9642, proposed details as ruled): the worker that asked, in any of its sessions, and the person it works for
 * now (its holder); a person who asked directly is the asker themselves. Never an App key, a run, an Agent session or a support
 * session (impersonation). Every condition is read live on each call, never kept (Xabat's condition 4):
 * - the question: a live node of the question role whose stored payload names the asker;
 * - its memory: a live, unencrypted `personal` App member holding of a live user, in an App;
 * - the worker (when one asked): not retired, held by the caller, and, in a worker session, that very worker;
 * - the person: a live member of the memory's live App, and so is the member whose memory it is;
 * - the session: never one bound to another App (#9074, as for a person's own memory).
 */
import { QUESTION_ROLE } from './index.js';
import { questionDataSchema } from './codec.js';
import { isAppMemberOfMemory } from './appDeciders.js';
import { identitiesOf } from '../../../auth/lib/userMerges.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { currentActor, currentActorAmbiguity } from '../../../../shared/lib/requestActor.js';
import { refusedBySessionApp } from '../../../core/lib/auth/sessionAppRefusal.js';
import type { ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';

/** The caller a private question is judged for: a person behind the request, acting as themselves or through one worker. */
type Caller = Pick<ContextBase, 'db' | 'userId' | 'impersonation' | 'appKeyId' | 'clientId' | 'workerCredential' | 'sessionAppId'>;

/** Whether the node is a private question: a question in a member's personal memory in an App (the place a private ask writes). */
export function isPrivateQuestionPlace(memory: { class: string; appMemberHolding: boolean; appId: string | null }): boolean {
  return memory.class === 'personal' && memory.appMemberHolding && memory.appId != null;
}

/**
 * May the caller read (and, before an answer, amend or withdraw) the private question `nodeId` as its asker? False for everything
 * else, a question that does not exist included, so the caller of this predicate answers both the same way.
 */
export async function mayReadPrivateQuestion(ctx: Caller, nodeId: string): Promise<boolean> {
  if (!ctx.userId || ctx.impersonation || ctx.appKeyId || isRunPrincipal(ctx)) return false;
  const actor = currentActor();
  if (currentActorAmbiguity() != null || (actor.agentId != null && actor.workerId == null)) return false;
  const sessionWorker = actor.workerId ?? (ctx.workerCredential as { workerId?: string } | null | undefined)?.workerId ?? null;

  const row = await ctx.db.node.findUnique({
    where: { id: nodeId },
    select: {
      role: true, deletedAt: true, data: true, memoryId: true,
      memory: { select: { class: true, appMemberHolding: true, appId: true, userId: true, deletedAt: true, isEncrypted: true, user: { select: { deletedAt: true } } } },
    },
  });
  if (!row || row.deletedAt || row.role !== QUESTION_ROLE) return false;
  const memory = row.memory;
  if (!memory || memory.deletedAt || memory.isEncrypted || !isPrivateQuestionPlace(memory) || !memory.userId || !memory.user || memory.user.deletedAt) return false;
  // #9074's rule for a person's own memory holds for the asker too: a session of another App reaches nothing of this App's (SECOND F1).
  if (refusedBySessionApp(ctx, memory)) return false;
  const parsed = questionDataSchema.safeParse(row.data);
  if (!parsed.success) return false;
  const asked = parsed.data.askedBy;

  const identities = await identitiesOf(ctx.db, ctx.userId);
  if (asked.workerId) {
    // The worker that asked, in any of its sessions, or the person it works for acting as themselves: never another worker.
    if (sessionWorker != null && sessionWorker !== asked.workerId) return false;
    const worker = await ctx.db.worker.findUnique({ where: { id: asked.workerId }, select: { retiredAt: true, heldByUserId: true } });
    if (!worker || worker.retiredAt || !worker.heldByUserId || !identities.has(worker.heldByUserId)) return false;
  } else {
    // A person who asked directly: themselves, never one of their workers.
    if (sessionWorker != null || !asked.userId || !identities.has(asked.userId)) return false;
  }
  // The asker and the member are both members of the App now: the question lives in the member's memory IN that App (SECOND F2).
  return (await isAppMemberOfMemory(ctx.db, row.memoryId, ctx.userId)) && isAppMemberOfMemory(ctx.db, row.memoryId, memory.userId);
}
