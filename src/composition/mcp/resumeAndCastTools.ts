/**
 * #46 slice 4 — the resume-claim and cast tools that were inline in `createMcpServerInstance` (server.ts): `amalit_create_resume_claim`, `amalit_resume_session` and `amalit_cast_worker`.
 * Moved with no change of behavior. Every tool here is disabled in the MCP team cut (#3082), so each registers through
 * `off`, which registers nothing: the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(`
 * (see src/shared/mcp/disabledTools.ts). The alias is bound here, in this file, because the CLI's tool-manifest scraper
 * finds `off(` by the alias each file binds. The closures that stay in `createMcpServerInstance` arrive through `deps`.
 */
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { mcpContextSessionFields, mcpDelegatedPrincipal } from '../../modules/auth/mcp/requestSession.js';
import { type ResumeCandidate } from '../../modules/platform/lib/resumeClaims.js';
import { workerPortalUrl } from './selectionTools.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { type AppSelectionErrorEnvelope } from '../../modules/platform/mcp/app-selection-errors.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_CREATE_RESUME_CLAIM, SHAPE_HADRON_RESUME_SESSION, SHAPE_HADRON_CAST_WORKER } from '../../modules/platform/mcp/platformToolShapes.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { GraphQLError as ScopeGraphQLError } from 'graphql';
import { collapseLineBreaks } from '../../shared/lib/collapseLineBreaks.js';
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';

export function registerResumeAndCastTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    bindReceipt: (session: { id: string; appId: string | null; workerId: string | null; agentId: string | null; llmModel?: string | null }, mcpCtx: Context) => Promise<string>;
    heartbeatSession: (sessionRef?: string | null) => Promise<void>;
    adoptAppFromSession: (sessionRef?: string | null) => Promise<boolean>;
    requireAppScope: () => AppSelectionErrorEnvelope | null;
  },
): void {
  const { auth, bindReceipt, heartbeatSession, adoptAppFromSession, requireAppScope } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  // ── #1956: resume claims ──────────────────────────────────────────────────────

  off(
    'amalit_create_resume_claim',
    '#1956 (cor:agt:020:03): before a deliberate context reset that KEEPS your worker session open (a shed, a /clear), write a resume claim so the fresh context recovers this worker with amalit_resume_session and no arguments — no binding file, no worker name to remember. The claim is single use, lives 60 seconds from this call, and is redeemable only by you (judged by your credential; it has no id to copy). Write it as the LAST step before the reset, after your handoff or shed note. For a rotation that ENDS the session, pass resumeClaim: true to amalit_end_session instead.',
    SHAPE_HADRON_CREATE_RESUME_CLAIM,
    async ({ session }) => {
      const mcpCtx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        impersonation: auth.impersonation ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      } satisfies Context;
      try {
        const r = await resolvers.Mutation.createResumeClaim({}, { sessionId: session }, mcpCtx);
        return textResult(
          `Resume claim written for session ${r.sessionId}. After the reset, call amalit_resume_session with no arguments ` +
            `before ${r.expiresAt.toISOString()} (60 seconds, once). Only you can redeem it.`,
        );
      } catch (e) {
        const code = e instanceof ScopeGraphQLError ? String(e.extensions?.code ?? '') : '';
        return toolErrorResult(e, () => `Error${code ? ` [${code}]` : ''}: ${e instanceof Error ? e.message : 'the claim could not be written'}`, 'amalit_create_resume_claim');
      }
    },
  );

  off(
    'amalit_resume_session',
    '#1956 (cor:agt:020:03): recover your worker binding after a context reset — call this FIRST, with no arguments, when you do not know which worker session you are. One unused resume claim of yours binds it and returns the boot briefing and handoff, exactly as amalit_start_session would: the same open session after a shed, or the worker\'s next session after a rotation that ended the last one. Several claims are LISTED (worker name, description, session id) and nothing is bound: ask the human which, then call again with session. With no claim, if exactly one of your worker sessions is live it is resumed; several are listed, never guessed. Nothing to resume refuses NOTHING_TO_RESUME and binds nothing — then ask the human which worker you are and use amalit_start_session. A claim never overrides the worker\'s current state: if the name moved, you lost the App, or another session of the worker is live, it refuses RESUME_REFUSED. This never posts or records anything as you or anyone else. #8433: this tool sends neither `host` nor `force`, so it never takes part in the cross-host guard; the GraphQL resumeSession refuses SESSION_DRIVEN_ELSEWHERE when a live open session was last driven from another host (a stop-gap, not fencing, until the per-session credential is in effect).',
    SHAPE_HADRON_RESUME_SESSION,
    async ({ session, description, llmModel, family }) => {
      const mcpCtx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
        appId: auth.appId ?? undefined,
        ...mcpContextSessionFields(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
        impersonation: auth.impersonation ?? undefined,
        ...mcpDelegatedPrincipal(auth),
        workerCredential: auth.workerCredential, // after the spread, which carries the same value (#8140)
      } satisfies Context;
      let r: Awaited<ReturnType<typeof resolvers.Mutation.resumeSession>>;
      try {
        r = await resolvers.Mutation.resumeSession(
          {},
          { input: { session: session ?? null, description: description ?? null, llmModel: llmModel ?? null, family: family ?? null, tool: 'mcp' } },
          mcpCtx,
        );
      } catch (e) {
        const code = e instanceof ScopeGraphQLError ? String(e.extensions?.code ?? '') : '';
        return toolErrorResult(e, () => `Error${code ? ` [${code}]` : ''}: ${e instanceof Error ? e.message : 'resume failed'}`, 'amalit_resume_session');
      }
      if (r.outcome === 'CHOOSE') {
        const lines = (r.candidates as ResumeCandidate[]).map(
          (c) =>
            `- ${c.workerName}: session ${c.sessionId}${c.description ? ` — ${collapseLineBreaks(c.description)}` : ''}` +
            (c.source === 'CLAIM' ? ` (resume claim, until ${c.expiresAt?.toISOString()})` : ' (live session)'),
        );
        return textResult(
          `Several workers could be yours, so nothing was bound. Ask the human which one you are, then call ` +
            `amalit_resume_session with session set to its id:\n${lines.join('\n')}`,
        );
      }
      const bound = r.session!;
      const receipt = await bindReceipt(bound, mcpCtx);
      return textResult(
        `${r.outcome === 'STARTED' ? 'Session started' : 'Session resumed'}: ${bound.id}` +
          (bound.plan ? `\n> ${collapseLineBreaks(bound.plan)}` : '') +
          receipt,
      );
    },
  );

  // ── amalit_cast_worker ────────────────────────────────────────────────────────

  off(
    'amalit_cast_worker',
    'Cast a Worker (#974, spec cor:agt:020 / cor:dmo:050:11): create a named AI team member — the casting of an agent already installed in the team App under a name ("Iris"). The agent carries the persona dressing (personaRole, and the compiled boot prompt every casting of it is served); the Worker is the local named identity that does attributable work. Pass agent to cast a specific installed agent, or role to pick the single installed agent with that personaRole. The name is REQUIRED (#1050): a name is the identity of its worker within the App while that worker is live, so it is chosen, never derived — a nameless cast refuses WORKER_NAME_REQUIRED rather than inventing a permanent identifier nobody picked. Names are unique per App, case-insensitively, among its live workers (two Apps may each have an Iris; a name a live worker holds here refuses with WORKER_NAME_TAKEN; a retired worker\'s name is free again, #8884). NFKC-normalized Unicode 16 UTS #39 skeletons (original-case and caseless) must also be distinct from the current names of live workers here: WORKER_NAME_CONFUSABLE names the colliding worker; display spelling is preserved. Returns the worker\'s id, name, URN (hrn:worker:<root>:<app-slug>:<slug>, #991) and resolved prompt — print the prompt as the worker\'s boot briefing, and pass the URN (or the id) as workerRef when starting sessions. Record the URN: it is the ref that gets you back to this worker later, until the worker is renamed (a rename re-mints the slug and the URN, and the old URN resolves to nothing). MCP accepts no instruction argument: a worker session is headless here and needs a live signed workers.staff Grant held by the worker or its role Agent, with no wider right than its holder (#3308).',
    SHAPE_HADRON_CAST_WORKER,
    async ({ role, name, agent, app, reportsTo, noTeam, session }) => {
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      // Delegate to the GraphQL resolver (findings:node-write-surface-
      // invariants — MCP tools delegate, never re-implement). Auth semantics
      // live in the resolver's gate: a hybrid user+selection principal is
      // judged on the user's own rights, a pure App-key principal is denied.
      //
      // App default (Codex review): requireAppScope() must run BEFORE reading
      // auth.appId — for OAuth callers it is what copies the session's
      // amalit_set_active_app selection into auth.appId.
      let appRef = app;
      if (!appRef) {
        // #1009: same session-as-App-hint recovery as the team tools.
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      try {
        const ctx = {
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
        const worker = await resolvers.Mutation.castWorker(
          {},
          { appRef, role: role ?? null, agentRef: agent ?? null, name: name ?? null,
            ...(reportsTo !== undefined ? { reportsTo } : {}), ...(noTeam !== undefined ? { noTeam } : {}),
          },
          ctx,
        );
        const prompt = await resolvers.Worker.prompt(worker, {}, ctx);
        // #991: emit the URN alongside the id. It is the ref a human can read
        // back later — the cast is a one-time mint, and before the URN existed
        // an MCP-only client that did not record the cuid had no way back to
        // the worker (hadron-cli#443).
        const workerUrn = (await resolvers.Worker.urn(worker, {}, ctx)) as string | null;
        // #1026: the cast is a one-time mint whose receipt is the record a
        // human keeps, so the link ships with the URN it is built from.
        const workerUrl = workerPortalUrl(workerUrn);
        const placement = await resolvers.Worker.teamPlacement(worker, {}, ctx);
        const reportingHeadId = await resolvers.Worker.reportsToWorkerId(worker, {}, ctx);
        return textResult(
          `Worker cast: **${await resolvers.Worker.displayName(worker, {}, ctx)}**${worker.role ? ` (${worker.role})` : ''}\n` +
            `Worker id: ${worker.id}\n` +
            (placement !== null ? `Team placement: ${placement}\n` : '') +
            (reportingHeadId ? `Reports to worker: ${reportingHeadId}\n` : '') +
            (workerUrn ? `Worker URN: ${workerUrn}\n` : '') +
            (workerUrl ? `URL: ${workerUrl}\n` : '') +
            `\nBoot briefing:\n\n${prompt ?? ''}`,
        );
      } catch (e) {
        if (e instanceof ScopeGraphQLError) return refusalResult(`Error: [${String(e.extensions?.code ?? 'ERROR')}] ${e.message}`);
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'worker casting failed'}`, 'amalit_cast_worker');
      }
    },
  );
}
