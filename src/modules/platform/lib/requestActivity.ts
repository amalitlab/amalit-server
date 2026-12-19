/**
 * Does a request count as live activity of the session it is attributed to? (#1653, DY-1, DY-2; cor:agt:020:03.)
 *
 * The one judgment every writer of a usage row asks: `analytics`' recorder through its slot
 * `requestCountsAsActivity` (`analytics/needs.ts`, filled with this function by `src/composition/hooks.ts`),
 * `billing`'s LLM usage, and `platform`'s own rows and heartbeat. Until #6153 slice 09 (hadron-server#6873) it sat
 * in `analytics/lib/usageRecorder.ts`, which made `analytics` import `platform`; sessions, their owners and their
 * idle windows are `platform`'s, so the judgment is too. Moved unchanged.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import type { NodeUser } from '../../core/needs.js';
import { usageEventCountsAsActivity } from './sessionActivity.js';

/**
 * Does a request attributed to `sessionId` count as ACTIVITY? (#1653, DY-1,
 * DY-2.) Yes when the session is live and owned by this principal
 * (`usageEventCountsAsActivity`).
 *
 * For a PURE App key there is one more case. An App key cannot author team
 * chat or mark a cursor, so its attributed request is the only act it has;
 * under DY-1 that act RESUMES the key's own lapsed session, through the same
 * locked verdict every resume passes (`reviveOwnLapsedSession`: the
 * person-less session of the key's App, an unheld worker, nobody else live,
 * not dormant). A user's attributed request never resumes: a user resumes by
 * posting, reading or marking read (DA).
 *
 * Never throws; a failure reads as "does not count".
 */
export async function attributedRequestActivity(
  db: unknown,
  principal: NodeUser,
  sessionId: string | null | undefined,
  opts: {
    /**
     * The instant liveness is judged at, which the caller MUST also write as
     * the event's `createdAt` (#1660 review, local P2-1). A check and a later
     * insert are separate operations, and a session can lapse between them;
     * stamping the event at the checked instant makes "counted" mean "live at
     * the moment it was counted", whenever the row lands.
     */
    at?: Date;
    /**
     * The caller's transaction, when the event insert IS the act (#1660
     * review, local P2-2): an App-key resume then commits with the insert or
     * not at all, instead of in a transaction of its own.
     */
    tx?: unknown;
  } = {},
): Promise<boolean> {
  if (!sessionId) return false;
  const client = (opts.tx ?? db) as Partial<Pick<PrismaClient, 'session' | 'usageEvent' | '$transaction'>>;
  if (!client.session || !client.usageEvent) return false;
  try {
    if (await usageEventCountsAsActivity(client as never, principal, sessionId, opts.at)) return true;
    if (principal.userId || principal.impersonation || !principal.appId) return false;
    // Loaded on the call, as before the move: a static import would make every file that judges activity load
    // `ownWorkerSessions` and all it imports.
    const { reviveOwnLapsedSession, resumeOwnLapsedSessionInTx } = await import('./ownWorkerSessions.js');
    const ctxLike = { db: client, appId: principal.appId, roles: [] } as never;
    if (opts.tx) return await resumeOwnLapsedSessionInTx(ctxLike, opts.tx as never, sessionId);
    if (!client.$transaction) return false;
    return await reviveOwnLapsedSession(ctxLike, sessionId);
  } catch (err) {
    // Inside the caller's transaction a failure must abort it: swallowing it
    // here would let the insert commit on an aborted transaction's behalf.
    if (opts.tx) throw err;
    return false;
  }
}
