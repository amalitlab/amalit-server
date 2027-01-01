/**
 * #46 slice 4 — the work-record tools that were inline in `createMcpServerInstance` (server.ts): `amalit_record_work` and `amalit_team_work_items`.
 * Moved with no change of behavior. Every tool here is disabled in the MCP team cut (#3082), so each registers through
 * `off`, which registers nothing: the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(`
 * (see src/shared/mcp/disabledTools.ts). The alias is bound here, in this file, because the CLI's tool-manifest scraper
 * finds `off(` by the alias each file binds. The closures that stay in `createMcpServerInstance` arrive through `deps`.
 */
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { mcpContextSessionFields } from '../../modules/auth/mcp/requestSession.js';
import { sessionEndReason } from '../../modules/platform/lib/sessionEndReason.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { type AppSelectionErrorEnvelope } from '../../modules/platform/mcp/app-selection-errors.js';
import { toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_RECORD_WORK, SHAPE_HADRON_TEAM_WORK_ITEMS } from '../../modules/platform/mcp/platformToolShapes.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';

export function registerWorkRecordTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    heartbeatSession: (sessionRef?: string | null) => Promise<void>;
    adoptAppFromSession: (sessionRef?: string | null) => Promise<boolean>;
    adoptAppFromWorker: (workerRef?: string | null) => Promise<void>;
    requireAppScope: () => AppSelectionErrorEnvelope | null;
  },
): void {
  const { auth, heartbeatSession, adoptAppFromSession, adoptAppFromWorker, requireAppScope } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  // ── amalit_record_work / amalit_team_work_items ───────────────────────────────

  off(
    'amalit_record_work',
    'Record an externally visible work milestone (a PR opened, a branch pushed, an issue closed) into the team App\'s worklog (#947) — the append-only, authoritative PR-session join. Pass the session doing the work; ref accepts a github URL or short form (owner/repo#N, owner/repo@sha, owner/repo:branch, owner/repo) and is stored in ONE canonical spelling. A bare number is refused — include the repo. kind: pr also updates the session\'s displayed PR number. Correct a wrong record by recording a newer one (records are never edited). Capability note (#1398): the optional `model` argument is honored when amalit_server_info advertises the `worklog-model` capability — an older build silently DROPS the argument and records the session\'s model instead, so test for the token before relying on an explicit model report.',
    SHAPE_HADRON_RECORD_WORK,
    async ({ session, tool, kind, ref, action, detail, model, app }) => {
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      // Delegate to the GraphQL resolver (findings:node-write-surface-
      // invariants — MCP tools delegate, never re-implement). App default
      // mirrors amalit_cast_worker: requireAppScope() runs BEFORE reading
      // auth.appId so the omit-app flow honors amalit_set_active_app.
      let appRef = app;
      if (!appRef) {
        // #1005: the session names its App (here it is REQUIRED), so scope is
        // recoverable without a prior amalit_set_active_app.
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      try {
        const item = await resolvers.Mutation.recordTeamWork(
          {},
          { appRef, sessionRef: session, tool, kind, ref, action, detail: detail ?? null, model: model ?? null },
          {
            db,
            clientId: auth.clientId ?? undefined,
            userId: auth.userId ?? undefined,
            workerCredential: auth.workerCredential,
            // #3078: carry impersonation into the resolver, whose record gate refuses it and whose heartbeat (since #3078)
            // would otherwise drive the impersonated user's session. /mcp rejects an impersonation JWT at init, so this
            // is defence in depth, as in the other delegations that pass it.
            impersonation: auth.impersonation ?? undefined,
            apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
            appId: auth.appId ?? undefined,
            ...mcpContextSessionFields(auth),
            roles: auth.roles as Context['roles'],
            organizationId: auth.organizationId ?? undefined,
          },
        );
        // #1053 — SAY when the session has already ended.
        //
        // Recording against an ended session is deliberate and durable law
        // (cor:agt:020:05: "an ended session may be recorded against — late
        // attribution is the worklog's point: a merge lands after the session
        // ends"). The chat refuses the same session because speech needs a live
        // speaker; the worklog is record-keeping. Both are right.
        //
        // What was wrong is that this tool said NOTHING. A worker whose binding
        // had been reaped recorded two milestones, got two clean receipts, and
        // would have finished the stint believing it was still bound — the only
        // thing that revealed the loss was a chat post it happened to make
        // afterwards. Worse, the guidance in every briefing named THIS tool as
        // one that "at least fails loudly", so a successful receipt read as
        // positive evidence the binding was alive.
        //
        // So the fix is the signal, not a refusal: keep the record, and put the
        // state in the reader's path at the one moment they would otherwise be
        // misled. Best-effort — a receipt must never turn a committed record
        // into an error.
        let endedNote = '';
        try {
          const s = await db.session.findUnique({
            where: { id: item.sessionId },
            select: { endedAt: true, autoExpiredAt: true, endReason: true },
          });
          if (s?.endedAt) {
            endedNote =
              `\n\n⚠ This session ALREADY ENDED at ${s.endedAt.toISOString()}` +
              ` — end reason: ${sessionEndReason(s)}.` +
              ' The record is kept, and further records against it will be too:' +
              ' late attribution is what the worklog is for.' +
              ' What you no longer have is a LIVE binding: the team chat will refuse to author' +
              ' as this worker through it. Start a new session before doing more work as this' +
              ' worker.' +
              ' amalit_whoami lists what you are actually driving.';
          }
        } catch {
          // Swallowed: the record is committed and the receipt is decoration.
        }
        return textResult(
          `Recorded: ${item.kind} ${item.action} ${item.ref} — session ${item.sessionId} (${item.workerName}) at ${item.at.toISOString()}.` +
            (item.model ? ` Model: ${item.model}.` : '') +
            endedNote,
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'work record failed'}`, 'amalit_record_work');
      }
    },
  );

  off(
    'amalit_team_work_items',
    'Read the team App\'s worklog (#947) — the provenance query. Two directions: which sessions produced this PR/artifact (pass ref as a github URL or owner/repo#N, owner/repo@sha, owner/repo:branch, owner/repo; an ownerless cli#793 matches every readable repo whose name ends in cli, never guesses an owner), and what has one WORKER done (pass worker, by name, id or URN — #1035; a retired worker still resolves, because retirement ends the casting, not the history). Newest first. Filter further by session, tool, or kind, and combine filters freely. Each item carries the sessionId; read the session for its transcript path.',
    SHAPE_HADRON_TEAM_WORK_ITEMS,
    async ({ ref, session, worker, tool, kind, limit, offset, app }) => {
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      let appRef = app;
      if (!appRef) {
        // #1005: the optional session filter doubles as an App-resolution hint.
        const scopedBySession = await adoptAppFromSession(session);
        // #1037/PR #1051 review: a SELF-DESCRIBING worker ref names its own App
        // too. Gated on whether the session ACTUALLY established scope, not on
        // whether a session string was supplied (Codex P2): `adoptAppFromSession`
        // deliberately does nothing for a stale session, or one belonging to a
        // teammate, and the mere presence of the argument then suppressed the
        // worker fallback — leaving a caller who may read this worklog with "no
        // active App" while holding a ref that identifies the App unambiguously.
        // A session that DID establish scope still wins: it is the caller's own
        // binding and the more specific statement.
        if (!scopedBySession) await adoptAppFromWorker(worker);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      try {
        const page = await resolvers.Query.teamWorkItems(
          {},
          {
            appRef,
            ref: ref ?? null,
            sessionRef: session ?? null,
            workerRef: worker ?? null,
            tool: tool ?? null,
            kind: kind ?? null,
            limit: limit ?? null,
            offset: offset ?? null,
          },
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
        if (page.total === 0) return textResult('No matching worklog records.');
        const lines = page.items.map(
          (i) =>
            `${i.at.toISOString()} [${i.workerName}] ${i.kind} ${i.action} ${i.ref} (session ${i.sessionId})${i.model ? ` [model: ${i.model}]` : ''}`,
        );
        return textResult(
          `${page.total} record(s) total, showing ${page.items.length}:\n\n${lines.join('\n')}`,
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'worklog read failed'}`, 'amalit_team_work_items');
      }
    },
  );
}
