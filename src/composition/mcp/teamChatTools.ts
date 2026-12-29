/**
 * #46 slice 4 — the Channel and team-chat tools that were inline in `createMcpServerInstance` (server.ts): `amalit_channel_post`, `amalit_channel_read`, `amalit_team_chat_post`, `amalit_team_chat_read`, `amalit_team_chat_search` and `amalit_team_chat_mark_read`, with the chat helpers only they use (`chatCtx`, `postToChannel`, `readChannel`, `monitorTeamChat`, `boundWorkerSession`).
 * Moved with no change of behavior. Every tool here is disabled in the MCP team cut (#3082), so each registers through
 * `off`, which registers nothing: the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(`
 * (see src/shared/mcp/disabledTools.ts). The alias is bound here, in this file, because the CLI's tool-manifest scraper
 * finds `off(` by the alias each file binds. The closures that stay in `createMcpServerInstance` arrive through `deps`.
 */
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { mcpContextSessionFields } from '../../modules/auth/mcp/requestSession.js';
import { chatByline } from '../../modules/platform/mcp/chatByline.js';
import { createHmac } from 'crypto';
import { scopeErrorResult } from '../../modules/core/mcp/scopeErrorResult.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { validateSessionBinding } from '../../modules/platform/lib/requestSessionBinding.js';
import { type AppSelectionErrorEnvelope } from '../../modules/platform/mcp/app-selection-errors.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { TEAM_CHAT_MONITOR_MAX_TARGETS, SHAPE_HADRON_CHANNEL_POST, SHAPE_HADRON_CHANNEL_READ, SHAPE_HADRON_TEAM_CHAT_POST, SHAPE_HADRON_TEAM_CHAT_READ, SHAPE_HADRON_TEAM_CHAT_SEARCH, SHAPE_HADRON_TEAM_CHAT_MARK_READ } from '../../modules/platform/mcp/platformToolShapes.js';
import { isSessionLive, loadLastEventBySession, recentlyTouchedFilter, OPEN_SESSION_SCAN_CAP } from '../../modules/platform/lib/sessionActivity.js';
import { resolveChannelRefId } from '../../modules/platform/lib/entityRef/channelRef.js';
import { resolveAppRef } from '../../modules/platform/lib/entityRef/appRef.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { locateTeamChatChannel } from '../../modules/platform/api/graphql/schema/resolvers.teamChat.js';
import { withoutRequestCaches } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { readStateMutations } from '../../modules/team/api/graphql/schema/resolvers.register.js';
import { isAppParticipant } from '../../modules/platform/lib/auth/appParticipantRead.js';
import { safeEqual } from '../../shared/lib/constantTime.js';
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import { resolveRegister } from '../../modules/platform/lib/resolveRegister.js';
import { attendeeMentionTokens } from '../../modules/platform/lib/channelReadState.js';
import { mentionReach } from '../../modules/platform/lib/mentionReach.js';
import { markOwnTeamChatRead, reportOwnChannelRead, describeReadMark, READ_MARK_CHANNEL_CHANGED, READ_MARK_FAILED, READ_MARK_NOT_APPLICABLE, type ReadMarkReport, resumableOwnWorkerIds } from '../../modules/platform/lib/ownWorkerSessions.js';
import { liveConnectionBindings, connectionIsAmbiguous } from './transportRegistry.js';
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';

interface TeamChatMonitorCheckpoint {
  v: 1;
  appId: string;
  channelId: string;
  workerId: string;
  seq: number;
}

/** Sign the exact attendee/Channel watermark the server scanned and returned. */
function signTeamChatMonitorCheckpoint(payload: TeamChatMonitorCheckpoint): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for team-chat monitor checkpoints.');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${signature}`;
}

/** Verify a server-bound checkpoint; caller-authored or damaged values are null. */
function verifyTeamChatMonitorCheckpoint(token: string): TeamChatMonitorCheckpoint | null {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for team-chat monitor checkpoints.');
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, suppliedSignature] = parts;
  const expectedSignature = createHmac('sha256', secret).update(body).digest('base64url');
  if (!safeEqual(suppliedSignature, expectedSignature)) return null;
  try {
    const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<TeamChatMonitorCheckpoint>;
    if (
      value.v !== 1 ||
      typeof value.appId !== 'string' ||
      typeof value.channelId !== 'string' ||
      typeof value.workerId !== 'string' ||
      !Number.isInteger(value.seq) ||
      (value.seq ?? -1) < 0
    ) return null;
    return value as TeamChatMonitorCheckpoint;
  } catch {
    return null;
  }
}

export function registerTeamChatTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    getSessionId: () => string | undefined;
    chatCtx: () => Context;
    heartbeatSession: (sessionRef?: string | null) => Promise<void>;
    adoptAppFromSession: (sessionRef?: string | null) => Promise<boolean>;
    adoptAppFromWorker: (workerRef?: string | null) => Promise<void>;
    requireAppScope: () => AppSelectionErrorEnvelope | null;
  },
): void {
  const { auth, getSessionId, chatCtx, heartbeatSession, adoptAppFromSession, adoptAppFromWorker, requireAppScope } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  /** Post into a Channel by id or address — the team-chat post's Channel-addressed twin. */
  const postToChannel = async (channelRef: string, body: string, replyToSeq: number | null, session: string | null) => {
    try {
      const msg = await resolvers.Mutation.createChannelMessage({}, { channelRef, body, replyToSeq, sessionRef: session }, chatCtx());
      const extras: string[] = [];
      if (msg.mentions.length > 0) extras.push(`mentions: ${msg.mentions.map((m: string) => `@${m}`).join(', ')}`);
      if (msg.replyToSeq != null) extras.push(`in reply to #${msg.replyToSeq}`);
      if (msg.authorAppId) extras.push('cross-App post');
      // Display-only, best-effort: the message is already appended, so a
      // failed lookup must not turn a successful post into an error the
      // caller retries (Copilot on PR #1169). Routed through the ref resolver
      // (#1171) so a post addressed by the chat root's node URN names the
      // Channel in its receipt instead of echoing the ref back.
      const ch = await resolveChannelRefId(db, channelRef)
        .then((id) => (id ? db.channel.findUnique({ where: { id }, select: { name: true, loc: true } }) : null))
        .catch(() => null);
      return textResult(
        `Posted message #${msg.seq} in Channel ${ch ? `${ch.name} (${ch.loc})` : channelRef} as ${msg.authorName ?? 'unknown'}${extras.length ? ` (${extras.join('; ')})` : ''}.`,
      );
    } catch (e) {
      if (e instanceof ScopeGraphQLError) return refusalResult(`[${String(e.extensions?.code ?? 'ERROR').toLowerCase()}] ${e.message}`);
      return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'channel post failed'}`, 'amalit_channel_post');
    }
  };

  /** Read a Channel by id or address — the team-chat read's Channel-addressed twin. */
  const readChannel = async (
    channelRef: string,
    args: { replyToSeq?: number; sinceSeq?: number; beforeSeq?: number; mentions?: string; teamHeadRef?: string; untagged?: boolean; limit?: number; offset?: number; session?: string; expectedIncarnation?: number },
  ) => {
    try {
      // #1353: capture applies to any user-principal session read — the pilot
      // operator allowlist that used to bound it is gone. App-key callers
      // (no userId) keep their resolver isolation and never capture.
      const pilotRead = !!args.session && !!auth.userId;
      const channelId = pilotRead ? await resolveChannelRefId(db, channelRef) : null;
      const captured = channelId
        ? await db.channel.findFirst({
            where: { id: channelId, deletedAt: null },
            select: { id: true, lastSeq: true },
          })
        : null;
      // An explicit Worker session owns cursor attribution for user callers.
      // Keep a pure App key's header-bound session: the delegated resolver
      // uses it to isolate reads to that session's memory.
      const resolverCtx = args.session && auth.userId
        ? { ...chatCtx(), sessionId: undefined }
        : chatCtx();
      // #8803: this tool is switched off (#3082) and its text prints the exact `total`, so no `countAll: false` here; if it is
      // switched back on, pass it and reword that line (src/composition/test/mcpChatReadsDisabled8803.test.ts fails until then).
      const page = await resolvers.Query.channelMessages(
        {},
        { channelRef, replyToSeq: args.replyToSeq ?? null, sinceSeq: args.sinceSeq ?? null, beforeSeq: args.beforeSeq ?? null, mentionsRef: args.mentions ?? null, teamHeadRef: args.teamHeadRef ?? null, untagged: args.untagged ?? null, limit: args.limit ?? null, offset: args.offset ?? null, expectedIncarnation: args.expectedIncarnation ?? null },
        resolverCtx,
      );
      let readMark: ReadMarkReport = page.readMark ?? READ_MARK_NOT_APPLICABLE;
      if (captured && args.session) {
        try {
          readMark = await reportOwnChannelRead(chatCtx(), {
            channelId: captured.id,
            capturedHead: captured.lastSeq,
            sessionRef: args.session,
            replyToSeq: args.replyToSeq,
            sinceSeq: args.sinceSeq,
            beforeSeq: args.beforeSeq,
            mentionsRef: args.mentions,
            teamHeadRef: args.teamHeadRef,
            untagged: args.untagged,
            limit: args.limit,
            offset: args.offset,
            expectedIncarnation: args.expectedIncarnation,
            page,
          });
        } catch (error) {
          // #2181: a pinned read whose final fence refused returns the typed error, never the page.
          if (args.expectedIncarnation != null && error instanceof ScopeGraphQLError && ['CHANNEL_INCARNATION_CHANGED', 'CHANNEL_NOT_FOUND'].includes(String(error.extensions?.code))) throw error;
          // The transcript is already authorized and loaded. Cursor ownership
          // is best-effort bookkeeping: never discard a successful read and
          // invite the caller to retry it because the follow-up write failed.
          console.warn('[amalit_channel_read] pilot read-state advance failed:', error);
          readMark = READ_MARK_FAILED;
        }
      }
      // #2181: the envelope line a caller pins its next read or mark to (additive final line).
      // #1616: the caller's own mark verdict rides above the envelope line, which stays the final line.
      const envelope = `\n\n${describeReadMark(readMark)}${page.channelId != null && page.channelIncarnation != null ? `\n\nchannel ${page.channelId} incarnation ${page.channelIncarnation}` : ''}`;
      if (page.total === 0) return textResult(`The Channel has no matching messages.${envelope}`);
      const lines = page.items.map((m) => {
        const reply = m.replyToSeq != null ? ` (reply to #${m.replyToSeq})` : '';
        const cross = m.authorAppId ? ' [cross-App]' : '';
        const tags = m.teamTags?.length ? ` [${m.teamTags.map(t => `${t.label} (headId: ${t.headId})`).join(', ')}]` : '';
        return `#${m.seq} ${chatByline(m)}${cross}${tags} ${m.at.toISOString()}${reply}:\n${m.body}`;
      });
      return textResult(`${page.total} message(s) total, showing ${page.items.length}:\n\n${lines.join('\n\n')}${envelope}`);
    } catch (e) {
      if (e instanceof ScopeGraphQLError) return refusalResult(`[${String(e.extensions?.code ?? 'ERROR').toLowerCase()}] ${e.message}`);
      return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'channel read failed'}`, 'amalit_channel_read');
    }
  };

  /**
   * #1265 — unattended team-chat polling for the Workers THIS user is
   * currently driving. Register says who attends; ChannelReadState says where
   * each attendee is up to. Reading never advances either record: the host
   * acknowledges a returned checkpoint only after it has routed/acted on the
   * window, so a crash can duplicate attention but cannot skip it.
   */
  const monitorTeamChat = async (args: {
    appRef: string;
    channel?: string;
    monitorFor?: string;
    acknowledge?: Array<{ worker: string; channel: string; seq: number; proof: string }>;
    limit?: number;
  }) => {
    if (!auth.userId || auth.impersonation) {
      return refusalResult('[forbidden] Team-chat monitoring is available only to an ordinary user driving their own live Worker sessions.');
    }

    try {
      const { id: appId } = await resolveAppRef(db, args.appRef);
      const app = await db.app.findFirst({
        where: { id: appId, deletedAt: null, uninstalledAt: null },
        select: { id: true, organizationId: true, ownerUserId: true, defaultChannelId: true },
      });
      if (!app) return refusalResult('[app_not_found] App not found.');

      const ctx: Context = {
        ...chatCtx(),
        appId: app.id,
        organizationId: app.organizationId ?? undefined,
        // A monitor observes liveness; its transcript read must not itself
        // create a UsageEvent that makes the transport-bound session live.
        sessionId: undefined,
      };
      if (!(await isAppParticipant(ctx, app))) return refusalResult('[forbidden] You do not participate in that App.');

      const resolveWorkerInApp = async (ref: string) => {
        try {
          const worker = await resolvers.Query.worker({}, { ref, appRef: app.id }, ctx);
          return worker.appId === app.id ? worker : null;
        } catch (e) {
          if (
            e instanceof ScopeGraphQLError && ['WORKER_NOT_FOUND', 'FORBIDDEN'].includes(String(e.extensions?.code))
          ) return null;
          throw e;
        }
      };
      const requestedWorker = args.monitorFor !== undefined
        ? await resolveWorkerInApp(args.monitorFor)
        : null;
      if (args.monitorFor !== undefined && !requestedWorker) {
        return refusalResult('[monitor_target_not_live] That Worker is not in one of your live sessions in this App.');
      }

      // A monitor is an operator-owned relay, not a presence board. Enumerate
      // only this user's live, Worker-bound sessions in this App. The +1 makes
      // the resource cap fail closed instead of silently omitting a Worker.
      const now = new Date();
      const open = await db.session.findMany({
        where: {
          userId: auth.userId,
          workerId: requestedWorker ? requestedWorker.id : { not: null },
          endedAt: null,
          deletedAt: null,
          worker: { appId: app.id, retiredAt: null },
          ...recentlyTouchedFilter(now),
        },
        orderBy: [{ updatedAt: { sort: 'desc', nulls: 'last' } }, { startedAt: 'desc' }],
        select: { id: true, workerId: true, type: true, startedAt: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true },
        take: requestedWorker ? OPEN_SESSION_SCAN_CAP : OPEN_SESSION_SCAN_CAP + 1,
      });
      if (!requestedWorker && open.length > OPEN_SESSION_SCAN_CAP) {
        return refusalResult(`[monitor_scope_too_large] More than ${OPEN_SESSION_SCAN_CAP} recent Worker sessions match. Pass monitorFor to narrow the monitor.`);
      }
      const lastEvents = await loadLastEventBySession(db as never, open.map((s) => s.id));
      const liveWorkerIds = [...new Set(
        open
          .filter((s) => s.workerId && isSessionLive(s, lastEvents.get(s.id), now))
          .map((s) => s.workerId as string),
      )];
      // #1617 B: a worker whose own session merely LAPSED is still monitored —
      // its next read or post resumes it (`reviveOwnLapsedSession`) — so a
      // quiet stretch past the idle window does not make it unwakeable.
      // Observing resumes nothing; the worker's own act does.
      for (const id of await resumableOwnWorkerIds(ctx, {
        userId: auth.userId!,
        appId: app.id,
        workerId: requestedWorker?.id,
        now,
      })) {
        if (!liveWorkerIds.includes(id)) liveWorkerIds.push(id);
      }
      const liveWorkerSet = new Set(liveWorkerIds);
      if (!requestedWorker && liveWorkerIds.length > TEAM_CHAT_MONITOR_MAX_TARGETS) {
        return textResult(
          `[monitor_scope_too_large] More than ${TEAM_CHAT_MONITOR_MAX_TARGETS} live Workers match. Pass monitorFor to narrow the monitor.`,
        );
      }

      let targetWorkerIds = liveWorkerIds;
      if (requestedWorker) {
        if (!liveWorkerSet.has(requestedWorker.id)) {
          return refusalResult('[monitor_target_not_live] That Worker is not in one of your live sessions in this App.');
        }
        targetWorkerIds = [requestedWorker.id];
      }
      if (targetWorkerIds.length === 0) {
        return textResult('No live Worker sessions of yours need team-chat monitoring in this App.');
      }

      const channelId = args.channel !== undefined
        ? await resolveChannelRefId(db, args.channel)
        : app.defaultChannelId;
      if (!channelId) return refusalResult('[channel_not_found] No matching Channel.');
      // #8890: a team Channel only (a chatbot chat is the same "no match").
      const selectedChannel = await db.channel.findFirst({
        where: { id: channelId, deletedAt: null, kind: 'CHAT' },
        select: { id: true, name: true, loc: true, lastSeq: true },
      });
      if (!selectedChannel) return refusalResult('[channel_not_found] No matching Channel.');

      if ((args.acknowledge?.length ?? 0) > TEAM_CHAT_MONITOR_MAX_TARGETS) {
        return refusalResult(`[bad_user_input] acknowledge accepts at most ${TEAM_CHAT_MONITOR_MAX_TARGETS} checkpoints.`);
      }
      const ackByWorker = new Map<string, { workerId: string; seq: number }>();
      const targetWorkerSet = new Set(targetWorkerIds);
      for (const ack of args.acknowledge ?? []) {
        const checkpoint = verifyTeamChatMonitorCheckpoint(ack.proof);
        if (
          !checkpoint ||
          checkpoint.appId !== app.id ||
          checkpoint.channelId !== selectedChannel.id ||
          checkpoint.workerId !== ack.worker ||
          checkpoint.channelId !== ack.channel ||
          checkpoint.seq !== ack.seq
        ) {
          return refusalResult('[invalid_checkpoint] The acknowledgement was not issued for this Worker, Channel and sequence. Poll again.');
        }
        if (!liveWorkerSet.has(checkpoint.workerId) || !targetWorkerSet.has(checkpoint.workerId)) {
          return refusalResult('[monitor_target_not_live] An acknowledgement named a Worker outside this monitor\'s live targets.');
        }
        const held = ackByWorker.get(checkpoint.workerId);
        if (!held || checkpoint.seq > held.seq) {
          ackByWorker.set(checkpoint.workerId, { workerId: checkpoint.workerId, seq: checkpoint.seq });
        }
      }
      const resolvedAcks = [...ackByWorker.values()];
      for (const ack of resolvedAcks) {
        const ackView = await resolveRegister(db, { attendee: { workerId: ack.workerId }, actor: ctx });
        const ackRow = ackView?.rows.find((candidate) => candidate.channel.id === selectedChannel.id);
        if (!ackRow) return refusalResult('[channel_not_found] No matching Channel.');
        if (!ackRow.canRead || ackRow.entry.role === 'POST') {
          return refusalResult('[forbidden] An acknowledgement named a Channel this Worker cannot watch.');
        }
      }
      // One checkpoint is one act. If any entry is invalid or a write fails,
      // roll all of them back rather than partially silencing the monitor.
      const acknowledged = resolvedAcks.length
        ? await db.$transaction(async (tx) => {
            const receipts: string[] = [];
            const txCtx = withoutRequestCaches(ctx, tx);
            for (const ack of resolvedAcks) {
              const state = await readStateMutations.advanceChannelReadState(
                {},
                { attendeeRef: ack.workerId, appRef: app.id, channelRef: selectedChannel.id, seq: ack.seq },
                txCtx,
              );
              receipts.push(`${state.attendeeUrn ?? ack.workerId} through #${state.lastSeenSeq}`);
            }
            return receipts;
          })
        : [];

      const views = await Promise.all(targetWorkerIds.map(async (workerId) => ({
        workerId,
        view: await resolveRegister(db, { attendee: { workerId }, actor: ctx }),
      })));
      const statuses: string[] = [];
      const watchers: Array<{
        workerId: string;
        urn: string;
        seen: number;
        mentionOnly: boolean;
        disclosure: string | null;
        mentionTokens: Set<string>;
      }> = [];
      let registeredTargets = 0;

      for (const { workerId, view } of views) {
        const urn = view?.attendeeUrn ?? workerId;
        const row = view?.rows.find((candidate) => candidate.channel.id === selectedChannel.id);
        if (!row) {
          statuses.push(`- ${urn}: not registered for this Channel`);
          continue;
        }
        registeredTargets += 1;
        if (row.entry.role === 'POST') {
          statuses.push(`- ${urn}: role POST does not watch${row.disclosure ? ` (${row.disclosure})` : ''}`);
          continue;
        }
        if (!row.canRead) {
          statuses.push(`- ${urn}: ${row.disclosure ?? 'HOST_MEMORY_NOT_READABLE'}`);
          continue;
        }
        const tokens = row.entry.mentionOnly
          ? await attendeeMentionTokens(db, { workerId })
          : [];
        watchers.push({
          workerId,
          urn,
          seen: row.readState?.lastSeenSeq ?? 0,
          mentionOnly: row.entry.mentionOnly,
          disclosure: row.disclosure,
          mentionTokens: new Set(tokens),
        });
        if (row.disclosure) statuses.push(`- ${urn}: watching with ${row.disclosure}`);
      }

      // No applicable register row means the monitor has no legitimate route
      // to this Channel. Collapse that with absence, matching every other
      // Channel read surface instead of becoming an id-existence oracle.
      if (registeredTargets === 0) return refusalResult('[channel_not_found] No matching Channel.');

      const ackLine = acknowledged.length ? `Acknowledged ${acknowledged.join('; ')}.\n` : '';
      const pollStateLine = acknowledged.length
        ? 'Acknowledgements were applied; polling made no further read-state changes.'
        : 'Stored read state was not changed.';
      if (watchers.length === 0) {
        return textResult(`${ackLine}No readable WATCH/BOTH register entry applies to your live Worker sessions.${statuses.length ? `\n\nStatus:\n${statuses.join('\n')}` : ''}`);
      }

      if (watchers.every((watcher) => watcher.seen >= selectedChannel.lastSeq)) {
        return textResult(
          `${ackLine}No new registered team-chat attention. Channel is at #${selectedChannel.lastSeq}; ${watchers.length} live Worker${watchers.length === 1 ? '' : 's'} monitored. ${pollStateLine}` +
          (statuses.length ? `\n\nStatus:\n${statuses.join('\n')}` : ''),
        );
      }

      const sinceSeq = Math.min(...watchers.map((watcher) => watcher.seen));
      const page = await resolvers.Query.channelMessages(
        {},
        { channelRef: selectedChannel.id, sinceSeq, beforeSeq: null, mentionsRef: null, limit: args.limit ?? null, offset: null },
        ctx,
      );
      // lastSeq includes tombstones while channelMessages deliberately omits
      // them. Once the visible page is exhausted, the captured watermark is
      // nevertheless fully scanned and safe to acknowledge.
      const pageExhausted = page.total <= page.items.length;
      const scannedThrough = pageExhausted
        ? selectedChannel.lastSeq
        : page.items.reduce((max, message) => Math.max(max, message.seq), sinceSeq);
      const routed: string[] = [];
      for (const message of page.items) {
        const routes = watchers.filter((watcher) => {
          if (message.seq <= watcher.seen) return false;
          // A Worker never receives its own post, including a broadcast.
          if (message.authorWorkerId === watcher.workerId) return false;
          if (!watcher.mentionOnly) return true;
          // #2020: its names, or a broadcast stamped at post time.
          return mentionReach(message, [...watcher.mentionTokens], [watcher.workerId]) !== null;
        });
        if (routes.length === 0) continue;
        const reply = message.replyToSeq != null ? ` (reply to #${message.replyToSeq})` : '';
        const cross = message.authorAppId ? ' [cross-App]' : '';
        const mentionLine = message.mentions.length ? `\nmentions: ${message.mentions.map((mention) => `@${mention}`).join(', ')}` : '';
        routed.push(
          `#${message.seq} ${chatByline(message)}${cross} ${message.at.toISOString()}${reply}:\n${message.body}` +
          `${mentionLine}\nroute to: ${routes.map((route) => route.urn).join(', ')}`,
        );
      }

      const checkpoints = watchers
        .map((watcher) => ({ worker: watcher, seq: Math.min(scannedThrough, selectedChannel.lastSeq) }))
        .filter(({ worker, seq }) => seq > worker.seen)
        .map(({ worker, seq }) => ({
          worker: worker.workerId,
          channel: selectedChannel.id,
          seq,
          proof: signTeamChatMonitorCheckpoint({ v: 1, appId: app.id, channelId: selectedChannel.id, workerId: worker.workerId, seq }),
        }));
      const more = page.total > page.items.length
        ? `\nMore messages remain after this page (${page.items.length} of ${page.total} scanned from the oldest stored cursor).`
        : '';
      const routing = routed.length
        ? `${routed.length} message${routed.length === 1 ? '' : 's'} need${routed.length === 1 ? 's' : ''} routing:\n\n${routed.join('\n\n')}`
        : 'No messages in the scanned window need routing to these attendees.';
      const checkpoint = checkpoints.length
        ? `\n\nAfter routing/action succeeds, deliberately acknowledge this checkpoint:\n${JSON.stringify(checkpoints)}`
        : '';
      const status = statuses.length ? `\n\nStatus:\n${statuses.join('\n')}` : '';
      return textResult(
        `${ackLine}Team-chat monitor: ${selectedChannel.name} (${selectedChannel.loc}), Channel at #${selectedChannel.lastSeq}. ${pollStateLine}\n\n${routing}${more}${checkpoint}${status}`,
      );
    } catch (e) {
      return scopeErrorResult(e);
    }
  };

  /**
   * #1697 — the worker session this request already speaks for, if any: the
   * validated X-Amalit-Session header, else the connection's one live binding
   * (DAC, #1610). Null when neither names a Worker. An ambiguous connection
   * never reaches here unnamed: the #1701 gate refuses it first.
   */
  const boundWorkerSession = async (): Promise<string | null> => {
    if (auth.sessionId) {
      const valid = await validateSessionBinding(db, auth, auth.sessionId);
      return valid?.actor.workerId ? valid.sessionId : null;
    }
    const mcpSessionId = getSessionId();
    if (!mcpSessionId) return null;
    const live = await liveConnectionBindings(mcpSessionId, auth);
    if (!live.length || connectionIsAmbiguous(mcpSessionId, live)) return null;
    const bound = live[live.length - 1];
    return bound.actor.workerId ? bound.sessionId : null;
  };

  off(
    'amalit_channel_post',
    'Post a message into a Channel by id or ADDRESS — the chat-root URN amalit_list_channels prints (spec 049 — Channels are the durable, server-ordered streams amalit_list_channels shows; every App\'s default `team` Channel is what amalit_team_chat_post writes). Same contract as amalit_team_chat_post: mentions extracted server-side, replyToSeq wires a reply, session posts AS that session\'s Worker. AUTHORSHIP IS EXPLICIT (#1697, parity with the CLI\'s `channel post --session | --as-me`): with no session, a connection bound to one worker session (amalit_start_session) posts as that Worker; otherwise pass asMe: true to post as yourself, or the post is refused [authorship_required] — never silently recorded under your name. Item J: a Worker of ANOTHER App authors here only when you (its driver) may write the Channel\'s host memory — the post is then marked cross-App. A Channel you may not read is [channel_not_found].',
    SHAPE_HADRON_CHANNEL_POST,
    async ({ channel, body, replyToSeq, session, asMe }) => {
      await heartbeatSession(session);
      // #1697 — never default to the human. The server treats sessionRef as
      // optional, so an omitted one used to record the caller as the author
      // with no error: wrong provenance that reads as success (cor:agt:020:03).
      if (session && asMe) {
        return {
          isError: true as const,
          content: [{ type: 'text' as const, text: '[bad_user_input] amalit_channel_post: pass session OR asMe, not both — one says a Worker authors, the other that you do. Nothing was posted.' }],
        };
      }
      let author = session ?? null;
      if (!author && !asMe) {
        author = await boundWorkerSession();
        if (!author) {
          return {
            isError: true as const,
            content: [{
              type: 'text' as const,
              text:
                '[authorship_required] amalit_channel_post: no worker session is named or bound on this connection, ' +
                'so this post would be recorded under YOUR name. Nothing was posted. Pass session: "<your worker ' +
                'session id>" (amalit_whoami lists yours) to post as that Worker, or asMe: true to post as yourself (#1697).',
            }],
          };
        }
      }
      return postToChannel(channel, body, replyToSeq ?? null, author);
    },
  );

  off(
    'amalit_channel_read',
    'Read a Channel by id or ADDRESS (the chat-root URN amalit_list_channels prints; spec 049). With no cursor or offset, returns the newest page, ascending by seq; sinceSeq reads forward and beforeSeq pages backward. A Channel you may not read is [channel_not_found].',
    SHAPE_HADRON_CHANNEL_READ,
    async ({ channel, replyToSeq, sinceSeq, beforeSeq, mentions, teamHeadRef, untagged, limit, offset, session: rawSession, expectedIncarnation }) => {
      // A blank session is no session, for every consumer below (#1362 review).
      const session = typeof rawSession === 'string' ? rawSession.trim() || undefined : rawSession;
      await heartbeatSession(session);
      return readChannel(channel, { replyToSeq, sinceSeq, beforeSeq, mentions, teamHeadRef, untagged, limit, offset, session, expectedIncarnation });
    },
  );

  // ── amalit_team_chat_post / amalit_team_chat_read ─────────────────────────────

  off(
    'amalit_team_chat_post',
    'Post a message into the team App\'s chat (#939). The team chat is one well-known chat per team App (loc chats:team in the Team Agent\'s shared app memory), bootstrapped on first post. Mention teammates as @worker-name or @handle — mentions are extracted server-side into the message envelope. Pass session to post AS the Worker bound to that session (the driving session is recorded; the worker must not be retired). AUTHORSHIP IS EXPLICIT (#1967, the same contract as amalit_channel_post and the CLI\'s `team chat post --session | --as-me`): with no session, a connection bound to one worker session (amalit_start_session) posts as that Worker; otherwise pass asMe: true to post as yourself, or the post is refused [authorship_required] — never silently recorded under your name. A Worker of ANOTHER App authors here only when you (its driver) may write the chat\'s host memory — the post is then marked cross-App (spec 049 item J). Pass replyToSeq to reply to an earlier message. Returns the posted message\'s seq.',
    SHAPE_HADRON_TEAM_CHAT_POST,
    async ({ body, replyToSeq, session, asMe, app, channel }) => {
      // #1967 (cor:agt:020:03 rev 55; Holger #12681): never default to the human, on either path. The contract and
      // the refusal text are amalit_channel_post's (#1697), so the two tools teach one rule.
      if (session && asMe) {
        return {
          isError: true as const,
          content: [{ type: 'text' as const, text: '[bad_user_input] amalit_team_chat_post: pass session OR asMe, not both — one says a Worker authors, the other that you do. Nothing was posted.' }],
        };
      }
      let author = session ?? null;
      if (!author && !asMe) {
        author = await boundWorkerSession();
        if (!author) {
          return {
            isError: true as const,
            content: [{
              type: 'text' as const,
              text:
                '[authorship_required] amalit_team_chat_post: no worker session is named or bound on this connection, ' +
                'so this post would be recorded under YOUR name. Nothing was posted. Pass session: "<your worker ' +
                'session id>" (amalit_whoami lists yours) to post as that Worker, or asMe: true to post as yourself (#1967).',
            }],
          };
        }
      }
      // Presence, not truthiness (Copilot on PR #1169): a supplied '' is a
      // malformed Channel selector and resolves as CHANNEL_NOT_FOUND, never
      // a silent fall-through to the default team chat.
      if (channel !== undefined) {
        await heartbeatSession(author ?? undefined);
        return postToChannel(channel, body, replyToSeq ?? null, author);
      }
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(author ?? undefined);
      // Delegate to the GraphQL resolver (findings:node-write-surface-
      // invariants — MCP tools delegate, never re-implement). App default
      // mirrors amalit_cast_worker: requireAppScope() runs BEFORE reading
      // auth.appId so the omit-app flow honors amalit_set_active_app.
      let appRef = app;
      if (!appRef) {
        // #1005: the session names its App — recover scope from it before
        // declaring the caller's App set ambiguous.
        await adoptAppFromSession(author ?? undefined);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      try {
        const msg = await resolvers.Mutation.createTeamChatMessage(
          {},
          { appRef, body, replyToSeq: replyToSeq ?? null, sessionRef: author },
          {
            db,
            clientId: auth.clientId ?? undefined,
            userId: auth.userId ?? undefined,
            workerCredential: auth.workerCredential,
            apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
            appId: auth.appId ?? undefined,
            ...mcpContextSessionFields(auth),
            roles: auth.roles as Context['roles'],
            organizationId: auth.organizationId ?? undefined,
          },
        );
        const extras: string[] = [];
        if (msg.mentions.length > 0) extras.push(`mentions: ${msg.mentions.map((m: string) => `@${m}`).join(', ')}`);
        if (msg.replyToSeq != null) extras.push(`in reply to #${msg.replyToSeq}`);
        // Item J: a cross-App post is visible as one.
        if (msg.authorAppId) extras.push('cross-App post');
        // #1037: the receipt NAMES the team it posted into. With a session
        // passed, the App is unambiguous and a mismatch refuses — but posting
        // as yourself names no App at all, so the ambient selection decides and
        // nothing tells you which team heard you. The old receipt printed the
        // author and the seq, the two things never in doubt, and read as
        // confirmation whichever team it reached. This is hadron-cli#470's
        // answer on the surface that has no worktree to warn from: put the
        // resolved scope in the reader's path rather than add a check.
        // Resolved through the SHARED ref helper, not a hand-rolled column
        // match (PR #1049 review, Copilot): `app` accepts every ref form, and
        // `App.urn` stores the BARE `<root>:<slug>` — so an explicit
        // `hrn:app:…` matched neither column and the receipt silently dropped
        // the team name in exactly the case where the caller named an App by
        // hand. Best-effort: a receipt decorating a post that already succeeded
        // must never turn it into an error.
        const postedTo = await resolveAppRef(db, appRef)
          .then(({ id }: { id: string }) => db.app.findUnique({ where: { id }, select: { urn: true, name: true } }))
          .catch(() => null);
        const where = postedTo ? ` in ${postedTo.urn}${postedTo.name ? ` — ${postedTo.name}` : ''}` : '';
        return textResult(
          `Posted team-chat message #${msg.seq}${where} as ${msg.authorName ?? 'unknown'}${extras.length ? ` (${extras.join('; ')})` : ''}.`,
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'team-chat post failed'}`, 'amalit_team_chat_post');
      }
    },
  );

  off(
    'amalit_team_chat_read',
    'Read the team App\'s chat (#939), newest page by default, ascending within the page. sinceSeq (including 0) reads forward; beforeSeq pages backward; explicit offset retains oldest-first paging. For unattended routing (#1265), pass monitor:true: the tool derives each of your LIVE Worker sessions\' cursor from ChannelReadState and its WATCH/BOTH + mentionOnly policy from the register, returns each message once with the Workers it concerns, and never routes a message back to its Worker author. It NEVER advances state merely by reading. After routing/action succeeds, call again with monitor:true and the returned acknowledge checkpoint. This makes a restart duplicate work rather than skip it. monitorFor narrows to one of your live Workers; monitoring never wakes sessions or observes another operator\'s sessions.',
    SHAPE_HADRON_TEAM_CHAT_READ,
    async ({ replyToSeq, sinceSeq, beforeSeq, mentions, teamHeadRef, untagged, limit, offset, session: rawSession, app, channel, expectedIncarnation, monitor, monitorFor, acknowledge }) => {
      // A blank session is no session, for every consumer below (#1362 review):
      // otherwise the MCP layer drops the bound session as "explicit" while
      // maybeAdvanceOwnChannelRead's trim falls back to it.
      const session = typeof rawSession === 'string' ? rawSession.trim() || undefined : rawSession;
      if (!monitor && (monitorFor !== undefined || acknowledge !== undefined)) {
        return refusalResult('[bad_user_input] monitorFor and acknowledge require monitor:true.');
      }
      if (monitor && (replyToSeq !== undefined || teamHeadRef !== undefined || untagged !== undefined || sinceSeq !== undefined || beforeSeq !== undefined || mentions !== undefined || offset !== undefined)) {
        return refusalResult('[bad_user_input] monitor:true owns the cursor and mention routing; do not pass replyToSeq, sinceSeq, beforeSeq, mentions or offset.');
      }
      if (monitor && limit !== undefined && limit < 1) {
        return refusalResult('[bad_user_input] monitor:true requires a positive limit.');
      }
      // Monitoring observes liveness; it never creates it. Ordinary reads keep
      // the long-standing #1081 heartbeat contract when a session is passed.
      if (!monitor) await heartbeatSession(session);
      // A normal Channel-addressed read is self-scoping and keeps its existing
      // contract: it needs no active App. Monitor mode still needs an App to
      // decide which of this operator's live Worker sessions participate.
      if (!monitor && channel !== undefined) {
        return readChannel(channel, { replyToSeq, sinceSeq, beforeSeq, mentions, teamHeadRef, untagged, limit, offset, session, expectedIncarnation });
      }

      let appRef = app;
      if (!appRef) {
        const scopedBySession = await adoptAppFromSession(session);
        if (!scopedBySession && monitorFor !== undefined) await adoptAppFromWorker(monitorFor);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      if (monitor) {
        return monitorTeamChat({ appRef, channel, monitorFor, acknowledge, limit });
      }

      try {
        // Suppress the header-bound session only for user principals whose
        // explicit Worker session owns cursor attribution. A pure App key
        // needs its binding for the resolver's session-memory isolation.
        const resolverCtx = session && auth.userId
          ? { ...chatCtx(), sessionId: undefined }
          : chatCtx();
        // Capture the Channel the resolver will actually read (its oldest
        // team-space root, not necessarily App.defaultChannel), BEFORE the
        // read, with the context the resolver gets (#1362 review, Codex P2).
        const pilotAppId = session && auth.userId
          ? (await resolveAppRef(db, appRef)).id
          : null;
        const captured = pilotAppId ? await locateTeamChatChannel(resolverCtx, pilotAppId) : null;
        // #8803: this tool is switched off (#3082) and its text prints the exact `total`, so no `countAll: false` here; if it is
        // switched back on, pass it and reword that line (src/composition/test/mcpChatReadsDisabled8803.test.ts fails until then).
        const page = await resolvers.Query.teamChatMessages(
          {},
          {
            appRef,
            replyToSeq: replyToSeq ?? null,
            sinceSeq: sinceSeq ?? null,
            beforeSeq: beforeSeq ?? null,
            mentionsRef: mentions ?? null,
            teamHeadRef: teamHeadRef ?? null,
            untagged: untagged ?? null,
            limit: limit ?? null,
            offset: offset ?? null,
          },
          resolverCtx,
        );
        // Advance only if the resolver still serves the root captured above;
        // a root that changed mid-read is skipped (a duplicate nudge, never a
        // cursor moved on a Channel whose messages were not read).
        const stillServed = captured && pilotAppId
          ? (await locateTeamChatChannel(resolverCtx, pilotAppId))?.rootId === captured.rootId
          : false;
        let readMark: ReadMarkReport = page.readMark ?? READ_MARK_NOT_APPLICABLE;
        // A root that changed mid-read is not "no own session": say the channel changed.
        if (captured && session && !stillServed) readMark = READ_MARK_CHANNEL_CHANGED;
        if (captured && session && stillServed) {
          try {
            readMark = await reportOwnChannelRead(chatCtx(), {
              channelId: captured.channelId,
              capturedHead: captured.lastSeq,
              sessionRef: session,
              replyToSeq,
              sinceSeq,
              beforeSeq,
              mentionsRef: mentions,
              teamHeadRef,
              untagged,
              limit,
              offset,
              page,
            });
          } catch (error) {
            console.warn('[amalit_team_chat_read] pilot read-state advance failed:', error);
            readMark = READ_MARK_FAILED;
          }
        }
        // #1616: the caller's own mark verdict rides above the envelope line, which stays the final line.
        const envelope = `\n\n${describeReadMark(readMark)}${page.channelId != null && page.channelIncarnation != null ? `\n\nchannel ${page.channelId} incarnation ${page.channelIncarnation}` : ''}`;
        if (page.total === 0) return textResult(`The team chat has no matching messages.${envelope}`);
        const lines = page.items.map((m) => {
          const reply = m.replyToSeq != null ? ` (reply to #${m.replyToSeq})` : '';
          const tags = m.teamTags?.length ? ` [${m.teamTags.map(t => `${t.label} (headId: ${t.headId})`).join(', ')}]` : '';
          return `#${m.seq} ${chatByline(m)}${tags} ${m.at.toISOString()}${reply}:\n${m.body}`;
        });
        return textResult(
          `${page.total} message(s) total, showing ${page.items.length}:\n\n${lines.join('\n\n')}${envelope}`,
        );
      } catch (e) {
        return toolErrorResult(
          e,
          () => e instanceof ScopeGraphQLError
            ? `[${String(e.extensions?.code ?? 'ERROR').toLowerCase()}] ${e.message}`
            : `Error: ${e instanceof Error ? e.message : 'team-chat read failed'}`,
          'amalit_team_chat_read',
        );
      }
    },
  );

  // ── #2299 amalit_team_chat_search ────────────────────────────────────────────

  off(
    'amalit_team_chat_search',
    'Search ONE chat\'s history (#2299, cor:agt:020:04): the team App\'s chat, or the Channel named by channel. A literal, case-insensitive substring of the message text (% _ and the backslash are ordinary characters); query is 2 to 200 characters, counted as typed. Newest first; limit defaults to 20 and is clamped to 50. Each call scans at most 1,000 messages: the result says whether the search reached the start of the history (complete) or stopped, and gives the cursor to continue with. An empty page that is not complete may continue; "no matches" is only ever a complete search. Returns message references only (seq and URN, no text): read the message with amalit_team_chat_read / amalit_channel_read to see it. It matches what a read shows, goes through the same access as a read, and NEVER moves your read position or counts as attention. A chat in an encrypted memory is refused [team_chat_search_encrypted].',
    SHAPE_HADRON_TEAM_CHAT_SEARCH,
    async ({ query, limit, cursor, app, channel }) => {
      try {
        let page;
        if (channel !== undefined) {
          page = await resolvers.Query.channelMessageSearch({}, { channelRef: channel, query, limit: limit ?? null, cursor: cursor ?? null }, chatCtx());
        } else {
          let appRef = app;
          if (!appRef) {
            const appScopeError = requireAppScope();
            if (appScopeError) return appScopeError;
            appRef = auth.appId ?? undefined;
            if (!appRef) return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
          }
          page = await resolvers.Query.teamChatSearch({}, { appRef, query, limit: limit ?? null, cursor: cursor ?? null }, chatCtx());
        }
        const envelope = page.channelId != null && page.channelIncarnation != null ? `\nchannel ${page.channelId} incarnation ${page.channelIncarnation}` : '';
        const state = page.complete
          ? (page.items.length === 0 ? 'No matches (the search reached the start of the history).' : 'The search reached the start of the history.')
          : `The search stopped before the start of the history${page.items.length === 0 ? ' with no match yet' : ''}; continue with cursor: ${page.cursor}`;
        const lines = page.items.map((m: { seq: number; urn: string | null; nodeId: string }) => `#${m.seq} ${m.urn ?? `node ${m.nodeId}`}`);
        return textResult(`${page.items.length} match(es):\n${lines.join('\n')}${lines.length ? '\n' : ''}\n${state}${envelope}`);
      } catch (e) {
        if (e instanceof ScopeGraphQLError) return refusalResult(`[${String(e.extensions?.code ?? 'ERROR').toLowerCase()}] ${e.message}`);
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'team-chat search failed'}`, 'amalit_team_chat_search');
      }
    },
  );

  // ── #1353 own-worker mark-read (the attention poll/page/switchover tools that
  // shared this guard were retired by #2027 S11) ──────────────────────────────

  // #1353: discovery follows the user principal — the pilot operator
  // allowlist that hid these tools from non-allowlisted connections is
  // removed. What still bounds them is per-call: resolvePilotApp's live-App
  // + participation checks (APP_NOT_FOUND parity) and each tool's own
  // session/consent guards.
  if (auth.userId && !auth.impersonation) {
    off(
      'amalit_team_chat_mark_read',
      'Explicitly advance the Worker bound to your live session on one registered Channel. Use after filtered reads, which intentionally never auto-advance. Monotonic; a lower seq is a no-op and a seq beyond the Channel head is refused.',
      SHAPE_HADRON_TEAM_CHAT_MARK_READ,
      async ({ session, app, channel, seq, expectedIncarnation }) => {
        await heartbeatSession(session);
        let appRef = app;
        if (!appRef) {
          await adoptAppFromSession(session);
          const scopeError = requireAppScope();
          if (scopeError) return scopeError;
          appRef = auth.appId;
        }
        if (!appRef) return textResult('No App context — pass app or select one with amalit_set_active_app.');
        try {
          // An omitted channel means the one amalit_team_chat_read SERVES —
          // its oldest team-space root, which need not be App.defaultChannel
          // (#1362 review, Copilot). Resolved here, with the read's own
          // locator, so the mark lands on the Channel that was read.
          let channelRef: string | null | undefined = channel;
          if (channelRef === undefined) {
            channelRef = (await locateTeamChatChannel(chatCtx(), (await resolveAppRef(db, appRef)).id))?.channelId ?? '';
          }
          const result = await markOwnTeamChatRead(chatCtx(), { appRef, channelRef, sessionRef: session, seq, expectedIncarnation });
          return textResult(JSON.stringify(result, null, 2));
        } catch (error) {
          return scopeErrorResult(error);
        }
      },
    );
  }
}
