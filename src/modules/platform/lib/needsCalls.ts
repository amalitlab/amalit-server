/**
 * What `platform`'s App key scopes, team-chat post, task-match instruction and worker check status ask of the module
 * above, through `platform`'s slots (`../needs.ts`, "Five more slots of `team`"; hadron-server#6884).
 *
 * As in `workerWriteNeeds.ts`: each call has the name and the arguments of the function that answers it, so its
 * callers call it exactly as they called `team`'s function before the slot. The caller's context and transaction are
 * handed on as they are. A call asks its slot each time; nothing is kept between calls.
 */
import { platformNeeds } from '../needs.js';
import type { ActionAnswersNeed, HostKeyUseReadsNeed, PendingChecksNeed, PostStampsNeed, TeamHostsNeed } from '../needs.js';

export const isLiveTeamHost: TeamHostsNeed['isLiveTeamHost'] = async (tx, appId, hostId) =>
  (await platformNeeds.use('teamHosts')()).isLiveTeamHost(tx, appId, hostId);

export const appKeyHostUses: HostKeyUseReadsNeed['appKeyHostUses'] = async (key, a, ctx) =>
  (await platformNeeds.use('hostKeyUseReads')()).appKeyHostUses(key, a, ctx);
export const appKeyHostUsesPage: HostKeyUseReadsNeed['appKeyHostUsesPage'] = async (key, args, ctx) =>
  (await platformNeeds.use('hostKeyUseReads')()).appKeyHostUsesPage(key, args, ctx);

export const lockStampAuthority: PostStampsNeed['lockStampAuthority'] = async (ctx, tx, app, beforeCallerRows) =>
  (await platformNeeds.use('postStamps')()).lockStampAuthority(ctx, tx, app, beforeCallerRows);
export const wakeStampsFor: PostStampsNeed['wakeStampsFor'] = async (ctx, tx, app, authorWorkerId, mentions, held) =>
  (await platformNeeds.use('postStamps')()).wakeStampsFor(ctx, tx, app, authorWorkerId, mentions, held);

export const askingAgentId: ActionAnswersNeed['askingAgentId'] = async (c, appId, agentRef) =>
  (await platformNeeds.use('actionAnswers')()).askingAgentId(c, appId, agentRef);
export const resolveActionAnswer: ActionAnswersNeed['resolveActionAnswer'] = async (ctx, appId, code, agentId) =>
  (await platformNeeds.use('actionAnswers')()).resolveActionAnswer(ctx, appId, code, agentId);

export const loadPendingReasons: PendingChecksNeed['loadPendingReasons'] = async (db, appId, workerIds, now) =>
  (await platformNeeds.use('pendingChecks')()).loadPendingReasons(db, appId, workerIds, now);
