/**
 * #46 slice 2 — the session tools, moved out of `createMcpServerInstance` (server.ts) with no change of behavior:
 * `amalit_start_session` and `amalit_end_session`.
 *
 * Like the selection tools (selectionTools.ts) they stay in `src/composition/mcp/` because they close over helpers only
 * `createMcpServerInstance` holds: the App-scope gate (`requireAppScope`), the session-App adoption and restore, and the bind
 * receipt shared with the worker-resume tools. Those stay in server.ts and arrive through deps; nothing here is reassigned.
 * Registration order is part of the tool surface, so the two tools are two register functions, each called where its tool
 * was registered (the resume and suspend tools sit between them).
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { MCP_WORKER_BINDING_UNSUPPORTED } from '../../shared/mcp/disabledTools.js';
import { mcpContextSessionFields } from '../../modules/auth/mcp/requestSession.js';
import { familyNote } from '../../modules/platform/lib/family.js';
import { writeResumeClaim } from '../../modules/platform/lib/resumeClaims.js';
import { appPrincipalSessionWriteAllowed } from '../../modules/platform/lib/sessionOwnership.js';
import { generateId } from '../../shared/lib/id.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { type AppSelectionErrorEnvelope } from '../../modules/platform/mcp/app-selection-errors.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_START_SESSION, SHAPE_HADRON_END_SESSION } from '../../modules/platform/mcp/platformToolShapes.js';
import { AgentNotFoundError } from '../../shared/lib/entityRef/errors.js';
import { writeSessionHandoff, endSessionFirstWins, resolveStartSessionAppRef } from '../../modules/platform/api/graphql/schema/resolvers.mutation.session.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import { collapseLineBreaks } from '../../shared/lib/collapseLineBreaks.js';

/** What both session tools read from `createMcpServerInstance`: the caller and its App-scope helpers. */
interface SessionBase {
  auth: AuthContext;
  requireAppScope: () => AppSelectionErrorEnvelope | null;
  adoptAppFromSession: (sessionRef?: string | null) => Promise<boolean>;
}

/**
 * #6070: `amalit_start_session`'s refusal when its `app` argument and the session the request names (X-Amalit-Session,
 * sessionless) are in different Apps (cor:acl:020:01: two references that disagree are refused with both named).
 */
export const SESSION_APP_CONFLICT = 'session_app_conflict';

export function registerStartSessionTool(
  server: McpServer,
  deps: SessionBase & {
    namedSessionId: string | undefined;
    restoreSelectedApp: () => void;
    bindReceipt: (session: { id: string; appId: string | null; workerId: string | null; agentId: string | null; llmModel?: string | null }, mcpCtx: Context) => Promise<string>;
  },
): void {
  const { auth, requireAppScope, namedSessionId, restoreSelectedApp, bindReceipt } = deps;
  /** #7430: the refusal of a bind to an Agent, the same for one that does not exist, one hidden and one not installed. */
  const AGENT_NOT_BINDABLE_TEXT =
    '[AGENT_NOT_FOUND] No Agent you may bind to matches. You may bind to an Agent installed in the session\'s App or one ' +
    'you manage. The session\'s App is the one `app` names (an App id or URN), else the selected one. Nothing was changed.';

  // ── amalit_start_session ──────────────────────────────────────────────────────

  server.tool(
    'amalit_start_session',
    'Start a session: a record of this stint that later tool calls can name for attribution. Pass `agent` to work as an Agent in this chat (#7430, cor:agt:020:03): the answer carries the Agent\'s boot prompt, which you adopt for the rest of the session, and names its tasks and processes; every write that names the session is credited to you and the Agent. Any number of chats may be bound to one Agent. You may bind to an Agent installed in the session\'s App or one you manage; any other answers AGENT_NOT_FOUND, exactly like one that does not exist. Pass `workerRef` instead to work as a named worker, a WORKER SESSION, as the CLI\'s bind does: a worker has one live session, so a taken one refuses WORKER_TAKEN. With neither it is a plain session, credited to nobody but you. Your CHAT SESSION (the Claude Desktop window, the Claude Code session, the IDE chat) is not this session; ending the chat does not end it, so end it with amalit_end_session. Starting a session PINS its App as the active App for this session, so no amalit_set_active_app is needed afterwards. Pass `app` (an App id or qualified URN) to name the App in this call (#6070): it outranks a selection, which on a sessionless connection lasts only for the request that made it. A host\'s launchGrant is refused with MCP_WORKER_BINDING_UNSUPPORTED before anything is read or written.',
    SHAPE_HADRON_START_SESSION,
    async ({ description, app: givenApp, agent: givenAgent, type, repo, branch, prNumber, customerId, language, llmModel, family, accountLabel, parentSessionId, prevSessionId, workerRef: givenWorkerRef, reportsTo, force, launchGrant }) => {
      // #3082 (V7 R2), narrowed by #7430: a launch grant is the host's, and MCP does not redeem one. The FIRST statement, so
      // the answer is the same whether the grant exists and nothing is read or consumed. It counts even when empty, because
      // the resolver keys on `!= null`.
      if (launchGrant != null) {
        return {
          ...refusalResult(
            `[${MCP_WORKER_BINDING_UNSUPPORTED}] MCP does not redeem a launch grant. The host redeems it with the CLI: ` +
              '`amalit team session start --as <worker> --tool <tool>`. Nothing was changed.',
          ),
          structuredContent: { error: { code: MCP_WORKER_BINDING_UNSUPPORTED, message: 'MCP does not redeem a launch grant.' } },
        };
      }
      // A blank reference reads as absent, as the resolver reads it.
      const agentArg = givenAgent?.trim() || undefined;
      const workerArg = givenWorkerRef?.trim() || undefined;
      restoreSelectedApp();
      // #6070 (cor:acl:020:01 step 0): an App named in the call needs no selection, and outranks one. It is judged by the
      // resolver's appRef gate below (the participation gate as the caller stands now; an App key only its own App), so
      // skipping the selection check here admits nothing the GraphQL door does not. A blank argument reads as absent.
      const appArg = givenApp != null && givenApp.trim() !== '' ? givenApp.trim() : undefined;
      // Spec 026 / D-2026-05-21-003 strict tool: a PLAIN session needs its App named or selected. A bind does not: a worker
      // belongs to one App (#1005, #1597), and an Agent the caller manages binds in no App (#7430). An Agent that only an
      // install would admit is refused by the bind gate, with the hint below.
      if (!appArg && !agentArg && !workerArg) {
        const appScopeError = requireAppScope();
        // #6070: the ambiguity refusal says the in-call argument exists, so a caller whose selection cannot outlive its
        // request (sessionless, no stored selection) is not left with only the route that cannot work for it.
        if (appScopeError) {
          return {
            ...appScopeError,
            content: appScopeError.content.map((c, i) => (i === 0
              ? { ...c, text: `${c.text} amalit_start_session also takes \`app\` (an App id or URN) to name the App in this call.` }
              : c)),
          };
        }
      }

      // #940: delegate to the GraphQL resolver (findings:node-write-surface-
      // invariants — MCP tools delegate, never re-implement), so the worker
      // binding runs the ONE gated path: App-membership checks, WORKER_RETIRED,
      // SESSION_WORKER_NOT_IN_APP, and the WORKER_TAKEN informed-takeover
      // refusal (cor:agt:020:03) are all the server's, and this surface can
      // never drift from the GraphQL one. The direct db.session.create this
      // replaces predated the worker model; the resolver stamps the same
      // appId/userId attribution (#931) from the same ctx fields.
      // Hoisted so the briefing lookup below resolves Worker.prompt under the
      // SAME principal that started the session — the prompt is gated, and
      // re-deriving a context risks the two diverging.
      const mcpCtx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        workerCredential: auth.workerCredential,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        // #7430: the bind gate judges these. Dropped, an App key would read as nobody and a support view as its target.
        appKeyId: auth.appKeyId ?? undefined,
        impersonation: auth.impersonation ?? undefined,
      };
      try {
        // #6070 (cor:acl:020:01: two references that disagree are refused with both named, never silently picked): a
        // session this sessionless request NAMES (X-Amalit-Session) is a reference that carries its App. An `app`
        // naming another App is refused before anything is written. Judged AFTER the argument's own gate, so an App the
        // caller cannot reach answers the one unknown-App refusal and is never named back.
        if (appArg && namedSessionId) {
          const argAppId = await resolveStartSessionAppRef(mcpCtx, appArg);
          const named = await db.session.findUnique({ where: { id: namedSessionId }, select: { id: true, handle: true, appId: true } });
          if (named?.appId && named.appId !== argAppId) {
            const apps = await db.app.findMany({ where: { id: { in: [argAppId, named.appId] } }, select: { id: true, urn: true } });
            const urnOf = (id: string) => apps.find((a) => a.id === id)?.urn ?? id;
            const namedLabel = named.handle ? `${named.id} (${named.handle})` : named.id;
            return {
              ...refusalResult(
                `[${SESSION_APP_CONFLICT}] The app argument names ${urnOf(argAppId)}, but this request also names session ` +
                  `${namedLabel}, which is in ${urnOf(named.appId)}. Name one App: drop \`app\` to start in the named session's App, ` +
                  'or send this call without the session name to start in the App you named. Nothing was written.',
              ),
              structuredContent: { error: { code: SESSION_APP_CONFLICT, message: 'The app argument and the named session name different Apps.' } },
            };
          }
        }
        const session = await resolvers.Mutation.startSession(
          {},
          {
            input: {
              id: generateId(),
              appRef: appArg,
              agentRef: agentArg,
              workerRef: workerArg,
              type: type ?? undefined,
              plan: description,
              repo: repo ?? undefined,
              branch: branch ?? undefined,
              prNumber: prNumber ?? undefined,
              customerId: customerId ?? undefined,
              language: language ?? undefined,
              llmModel: llmModel ?? undefined,
              family: family ?? undefined,
              accountLabel: accountLabel ?? undefined,
              parentSessionId: parentSessionId ?? undefined,
              prevSessionId: prevSessionId ?? undefined,
              reportsTo: reportsTo ?? undefined,
              force: force ?? undefined,
            },
            agentBindGate: true,
          },
          mcpCtx,
        );

        const receipt = await bindReceipt(session, mcpCtx);
        // #5857: the friendly handle the server minted, so a chat on a sessionless connection can name this session
        // (`session`, or the X-Amalit-Session header) without carrying the id.
        const handleLine = (session as { handle?: string | null }).handle
          ? `\nHandle: ${(session as { handle?: string | null }).handle} (the id or this handle names the session in \`session\`)`
          : '';
        // #10032: a family the platform does not know is still accepted; this line says so (the known list is a constant).
        const familyLine = familyNote((session as { family?: string | null }).family);
        return textResult(`Session started: ${session.id}${handleLine}\n> ${collapseLineBreaks(description)}${receipt}${familyLine ? `\nNote: ${familyLine}` : ''}`);
      } catch (e) {
        // #7430: ONE answer for every Agent the caller may not bind to, whatever the reason or the form of the reference.
        // The hint is part of the constant, so it says nothing about the Agent named.
        if (e instanceof AgentNotFoundError) return refusalResult(AGENT_NOT_BINDABLE_TEXT);
        const code = (agentArg || workerArg) && e instanceof ScopeGraphQLError ? String(e.extensions?.code ?? '') : '';
        return toolErrorResult(e, () => `Error${code ? ` [${code}]` : ''}: ${e instanceof Error ? e.message : 'session start failed'}`, 'amalit_start_session');
      }
    },
  );
}

export function registerEndSessionTool(
  server: McpServer,
  deps: SessionBase,
): void {
  const { auth, requireAppScope, adoptAppFromSession } = deps;
  // ── amalit_end_session ────────────────────────────────────────────────────────

  server.tool(
    'amalit_end_session',
    'End a session, and for a worker-bound one write its closing HANDOFF (#1029) — the record the next stint of this worker inherits automatically at bind. This is the CLIENT operation that ends a WORKER SESSION. The reaper can also end a session whose non-null hard expiry passes, but amalit_start_session does not set one: its worker sessions remain OPEN until this tool is called. Ending your CHAT SESSION does not end a worker session (#1034). It ends the SESSION, not any HOLD: if a person bound the worker, the name stays theirs until released (#1050) and only they can bind it again. An App-key BIND takes no hold — a fact about the bind, not a promise about the worker afterwards, since an eligible user may have forced a binding meanwhile and taken the name. Archiving the Desktop window, closing the Claude Code session, or losing the conversation any other way leaves this binding open server-side until you call this tool. While open and recently active inside its idle window, it reads LIVE and adds the WORKER_TAKEN bind block. After the idle window, that session block falls away; any human HOLD remains independent until explicit release. Call this tool deliberately when you stop working, not when the window closes — by then it is too late to write a handoff, because the context that would compose one has gone. Pass `handoff` whenever you are stopping deliberately: what landed, what is open, what is blocked, what the next driver should not repeat. Route rather than restate — point at the live artifacts instead of summarizing them, since a restatement drifts while a pointer does not. The server owns where it goes; you supply the prose. A failed handoff write REFUSES the end and leaves the session open, so retrying is safe; ending with no handoff is a deliberate choice, and the next driver is told the stint ended without one.',
    SHAPE_HADRON_END_SESSION,
    async ({ id, summary, handoff, resumeClaim, inputTokens, outputTokens, turnCount, errorCount }) => {
      // Spec 026 / D-2026-05-21-003 strict tool: paired with amalit_start_session.
      //
      // #1009: `id` IS the session, so scope is recoverable here with no new
      // argument at all. This is the tool the gap stranded most sharply — after
      // a reconnect a multi-App caller could neither continue the session nor
      // END it, leaving the worker session open and blocking another bind while
      // it still read live.
      await adoptAppFromSession(id);
      const appScopeError = requireAppScope();
      if (appScopeError) return appScopeError;

      const session = await db.session.findUnique({ where: { id } });
      if (!session) return refusalResult('Session not found.');
      // #931: same write gate as the GraphQL endSession — previously this raw
      // update was ungated, so any App-scoped caller holding a session id
      // could end another App's (or user's) session. Allowed: a PURE App-key
      // principal for its own App's sessions, or the authenticated user the
      // session is attributed to. The App branch requires the ABSENCE of a
      // userId (#932 Codex P1): for OAuth/user callers requireAppScope()
      // fills auth.appId from the user's active-App SELECTION, and that must
      // not let co-members of an App end each other's sessions.
      // #1934 (cor:agt:070:04): the App branch is the SHARED predicate the
      // GraphQL gate uses — an App key ends only user-less sessions (#11860),
      // never a host-launched one, and a key that ever held host:operate ends
      // none — so the two cannot drift again.
      const mayEnd = auth.userId
        ? session.userId === auth.userId
        : await appPrincipalSessionWriteAllowed(db, auth, session); // #1969: a host key's refusal is recorded
      if (!mayEnd) {
        return refusalResult(`Forbidden: session "${id}" belongs to a different App or user.`);
      }

      // #1956: a resume claim needs the caller's own open worker session. Judged BEFORE the handoff is written, so a
      // refused claim leaves the session open with no handoff behind it; the claim is written after the handoff.
      const claimRefused =
        !!resumeClaim &&
        (!auth.userId || !!auth.impersonation || session.userId !== auth.userId || !session.workerId || !session.appId || !!session.endedAt || !!session.deletedAt);
      if (claimRefused) {
        return textResult(
          `No resume claim was written, so the session is STILL OPEN and was not ended: a claim needs your own open worker session. ` +
            'End it without resumeClaim, or start the next stint by naming the worker.',
        );
      }

      // #1029: the handoff goes through the SAME writer the GraphQL endSession
      // uses, so the loc convention, the parent bootstrap and the session
      // stamping cannot drift between the two surfaces. This tool does its own
      // raw update rather than delegating to that resolver, which is exactly
      // how two surfaces come apart — sharing the writer is what stops it here.
      //
      // Ordering is the safety property: written BEFORE the end, so a failure
      // leaves the session open and retryable. Ending first and losing the
      // prose is unrecoverable — the context that composed it ends with the
      // stint.
      const handoffBody = handoff?.trim();
      if (handoffBody) {
        if (!session.workerId) {
          return textResult(
            `Session "${id}" is not bound to a worker, so there is no continuity sequence to write a handoff to. ` +
              'End it without one, or bind a worker next time.',
          );
        }
        const mcpCtx: Context = {
          db,
          clientId: auth.clientId ?? undefined,
          userId: auth.userId ?? undefined,
          workerCredential: auth.workerCredential,
          apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
          appId: auth.appId ?? undefined,
          ...mcpContextSessionFields(auth),
          roles: auth.roles as Context['roles'],
          organizationId: auth.organizationId ?? undefined,
        };
        try {
          await writeSessionHandoff(mcpCtx, session.id, session.workerId, handoffBody);
        } catch (e) {
          // The session-still-open guidance stays; the Cause is shown only for a typed refusal, never a fault's detail (#1789).
          const failure = toolErrorResult(e, () => e instanceof Error ? e.message : 'unknown', 'amalit_end_session:handoff');
          return {
            ...failure,
            content: [{ type: 'text' as const, text:
              `The handoff could not be written, so the session is STILL OPEN and was not ended — retry, or end without a handoff. ` +
              `Cause: ${failure.content[0].text}` }],
          };
        }
      }

      // #1956: the resume claim, after the handoff and before the end, through the same writer as the GraphQL
      // endSession. Eligibility was judged above, before the handoff.
      let claimNote = '';
      if (resumeClaim && auth.userId && session.workerId && session.appId) {
        const { expiresAt } = await writeResumeClaim(db, { sessionId: id, appId: session.appId, workerId: session.workerId, holderUserId: auth.userId });
        claimNote = `\nResume claim written: the next context recovers this worker with the CLI (\`amalit team session start\`, no --as) until ${expiresAt.toISOString()} (60 seconds, once).`;
      }

      // FIRST END WINS, through the SHARED writer the GraphQL resolver uses
      // (#1050, hardened by PR #1055 review). Two reasons it is shared rather
      // than reimplemented here: this tool having its own raw update is exactly
      // how the guard ended up on one surface last time, and the decision
      // cannot be made from the row read above — the reaper claims sessions
      // with its own atomic update, so between that read and this write a
      // session can go from live to reaped. Deciding from the stale read would
      // report a clean end for a session the server had already expired AND
      // overwrite the reaper's endedAt while leaving autoExpiredAt set.
      const closed = await endSessionFirstWins(db as unknown as Context['db'], id, {
        summary: summary ?? null,
        inputTokens: inputTokens ?? null,
        outputTokens: outputTokens ?? null,
        turnCount: turnCount ?? null,
        errorCount: errorCount ?? null,
      });

      // #1053: an ALREADY-ended session must not read as a fresh close —
      // otherwise the receipt is a second false liveness signal, in the tool
      // the guidance names as the loud one.
      return textResult(
        (!closed.endedByThisCall
          ? `Session ${id} had ALREADY ended${closed.endedAt ? ` at ${closed.endedAt.toISOString()}` : ''}` +
            ` (end reason: ${closed.endReason}).` +
            ' Metrics were updated; the original end time stands. You were not bound when you' +
            ' made this call — amalit_whoami lists what you are actually driving.'
          : // #1034: name the KIND of session that just ended. This receipt is
            // the last thing a driver reads before closing the window, and the
            // failure it is placed against is the reverse order — closing the
            // window and assuming this happened.
            `${session.workerId ? 'Worker session' : 'Session'} ended: ${id} (end reason: ${closed.endReason})`) +
          (handoffBody
            ? '\nHandoff written — the next worker session bound to this worker receives it automatically.'
            : session.workerId && closed.endedByThisCall
              ? // #1100: a worker-bound end with `summary` set and `handoff`
                // absent is almost certainly the mistake this receipt exists to
                // catch — the caller wrote a closing note into a field no
                // continuity path reads.
                //
                // Said HERE because it is the last moment the prose still
                // EXISTS. This stint can no longer take a handoff (the sequence
                // is append-only and the session has ended, so re-ending is
                // refused — pinned by a test), but the caller can still bind
                // again and end THAT session with it. Once the context goes,
                // nothing can reconstruct it.
                //
                // My first draft of this told the caller to re-end the same
                // session; the test written to pin that advice is what proved
                // it refused (PR #1135). A remedy in a message is a promise —
                // it needs a test like any other.
                //
                // Distinguished from an ordinary no-handoff end, which is a
                // legitimate choice and keeps its quieter wording.
                summary?.trim()
                ? '\n⚠ No handoff written, but a `summary` was supplied — and `summary` is display-only.' +
                  '\n  The next driver of this worker will receive NOTHING.' +
                  '\n  This stint can no longer take one: the handoff sequence is append-only and this' +
                  '\n  session has ended, so re-ending it is refused. If that prose was meant for whoever' +
                  '\n  comes next, bind the worker again and end THAT session with `handoff` — while you' +
                  '\n  still have the prose. See #1100.'
                : '\n(No handoff written. The next driver will be told this stint ended without one.)'
              : '') +
          claimNote,
      );
    },
  );
}
