/**
 * #46 slice 4 — the Worker roster tools that were inline in `createMcpServerInstance` (server.ts): `amalit_list_workers`, `amalit_get_worker`, `amalit_delete_worker`, `amalit_update_worker`, `amalit_change_worker_agent` and `amalit_set_worker_reports_to`.
 * Moved with no change of behavior. Every tool here is disabled in the MCP team cut (#3082), so each registers through
 * `off`, which registers nothing: the handlers, shapes and imports stay, and turning one back on is `off(` to `server.tool(`
 * (see src/shared/mcp/disabledTools.ts). The alias is bound here, in this file, because the CLI's tool-manifest scraper
 * finds `off(` by the alias each file binds. The closures that stay in `createMcpServerInstance` arrive through `deps`.
 */
import { offTeamTool } from '../../shared/mcp/disabledTools.js';
import { mcpContextSessionFields, mcpRequestSessionContext } from '../../modules/auth/mcp/requestSession.js';
import { GraphQLError } from 'graphql';
import { normalizeUrnForLookup, hasSchemePrefix } from '../../shared/lib/urn.js';
import { composeWorkerUrn } from '../../shared/lib/entityRef/workerUrn.js';
import { workerPortalUrl } from './selectionTools.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { validateSessionBinding } from '../../modules/platform/lib/requestSessionBinding.js';
import { type AppSelectionErrorEnvelope } from '../../modules/platform/mcp/app-selection-errors.js';
import { refusalResult, toolErrorResult } from '../../modules/core/mcp/toolError.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_LIST_WORKERS, SHAPE_HADRON_GET_WORKER, SHAPE_HADRON_DELETE_WORKER, SHAPE_HADRON_UPDATE_WORKER, SHAPE_HADRON_CHANGE_WORKER_AGENT, SHAPE_HADRON_SET_WORKER_REPORTS_TO } from '../../modules/platform/mcp/platformToolShapes.js';
import { isSessionLive, loadLastEventBySession, recentlyTouchedFilter, OPEN_SESSION_SCAN_CAP } from '../../modules/platform/lib/sessionActivity.js';
import { isId } from '../../shared/lib/entityRef/shape.js';
import { renderWorkerContinuity, type RenderableContinuity } from '../../modules/team/lib/workerHandoff.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { composeWorkerPrompt, describeServedWorker, loadAppWorkerActivity, loadAppWorkerCheckStatuses, maySeeWorkerInternals } from '../../modules/platform/api/graphql/schema/resolvers.worker.js';
import { renderCheckStatusLong, renderCheckStatusShort, type WorkerCheckStatus } from '../../modules/platform/lib/workerCheckStatus.js';
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';

export function registerWorkerRosterTools(
  server: McpServer,
  deps: {
    auth: AuthContext;
    heartbeatSession: (sessionRef?: string | null) => Promise<void>;
    adoptAppFromSession: (sessionRef?: string | null) => Promise<boolean>;
    requireAppScope: () => AppSelectionErrorEnvelope | null;
    explicitActingSessionId: (sessionRef?: string | null) => Promise<string | undefined>;
  },
): void {
  const { auth, heartbeatSession, adoptAppFromSession, requireAppScope, explicitActingSessionId } = deps;
  const off = offTeamTool(server); // #3082: every tool in this module is disabled

  // ── amalit_list_workers ───────────────────────────────────────────────────────

/**
 * Compact relative age for the roster — "3d ago" (hadron-cli#487).
 *
 * Coarse on purpose: a coordinator is asking "has anyone touched this in a
 * while?", and minute-precision on a two-week-old session invites a reader to
 * treat it as presence. Rounds DOWN, so it never overstates recency.
 */
function ageOf(at: Date, now: Date = new Date()): string {
  const mins = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

  off(
    'amalit_list_workers',
    'List the team App\'s workers — its named staff (#997). THE roster read: use it when you need to work as a teammate but do not know the names, since amalit_start_session\'s workerRef takes a name. Returns each worker\'s name, URN, role, WHO HOLDS IT, whether a session is live, and whether it is retired. #1050: a name is HELD by a person until released — a held name is not yours to take however idle it looks, and the remedy is to cast your own worker, never to end someone\'s session. An UNHELD worker is held by whoever binds it next. "session live" is a separate fact and only ever a question about your own worker. Retired workers are excluded unless includeRetired — their names are free again for another worker, but their slugs and URNs stay with them.',
    SHAPE_HADRON_LIST_WORKERS,
    async ({ includeRetired, limit, offset, session, app }) => {
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      // App default mirrors amalit_cast_worker / amalit_record_work:
      // requireAppScope() runs BEFORE reading auth.appId so the omit-app flow
      // honors amalit_set_active_app.
      let appRef = app;
      if (!appRef) {
        // #1009: the roster read is what an agent reaches for FIRST after
        // losing its bearings, so it must be recoverable from a session too.
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult('No App context — pass the app parameter or select one with amalit_set_active_app.');
        }
      }
      const ctx: Context = {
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
        // Delegate to the GraphQL resolver (findings:node-write-surface-
        // invariants — MCP tools delegate, never re-implement), so the staff
        // read gate is literally the same code path GraphQL runs and cannot
        // drift. No authorization logic lives here.
        const page = await resolvers.Query.workers(
          {},
          { appRef, includeRetired: includeRetired ?? null, limit: limit ?? null, offset: offset ?? null },
          ctx,
        );
        // An empty PAGE is not an empty ROSTER (PR #1000 review, Codex P2):
        // `limit: 0` is the resolver's count-only mode, and an offset past the
        // end also yields no items while `total` stays positive. Telling either
        // caller to go cast a worker would be plainly wrong.
        if (page.total === 0) {
          return textResult(
            includeRetired
              ? 'This App has no workers. Cast one with amalit_cast_worker.'
              : 'This App has no active workers. Cast one with amalit_cast_worker, or pass includeRetired to see retired castings.',
          );
        }
        if (page.items.length === 0) {
          return textResult(
            `${page.total} worker(s) in this App, none on this page — offset ${offset ?? 0}` +
              `${limit === 0 ? ' with limit 0 (count only)' : ''}.`,
          );
        }
        // "Taken right now" + "last driven", in ONE load for the whole page
        // rather than per worker: cor:agt:020:03 derives liveness from active
        // sessions, and this is the same signal amalit_start_session refuses
        // WORKER_TAKEN on. It names only THAT a worker is taken, never who is
        // driving it — the driver's identity stays behind the takeover refusal,
        // which is a deliberate act rather than a listing.
        //
        // Shared with `Worker.hasLiveSession` / `Worker.lastActiveAt` since
        // hadron-cli#487 (`loadAppWorkerActivity`), rather than the copy of the
        // predicate that used to live here. Two roster surfaces reading the
        // same fact must not be able to disagree about it, and the MCP roster
        // and the GraphQL one are read by the same coordinator minutes apart.
        const activity = await loadAppWorkerActivity(ctx, page.items[0].appId);
        // #2138 §3.4 — the same per-App derivation as Worker.checkStatus and the roster.
        const checks = await loadAppWorkerCheckStatuses(ctx, page.items[0].appId);
        // The App's URN once for the PAGE, not once per worker (PR #1000
        // review, Copilot): every worker here belongs to the SAME App, so
        // calling the `Worker.urn` field resolver per item repeated one
        // identical App lookup up to the 200-item page cap — concurrently,
        // which is how you saturate a pool. Composed from the shared value with
        // the same helper the field resolver uses, so the spelling cannot
        // drift; an App URN the fixed arity can't take degrades to no URN
        // rather than throwing, exactly as the field resolver does.
        const rosterApp = await db.app.findUnique({
          where: { id: page.items[0].appId },
          select: { urn: true },
        });
        const workerUrn = (slug: string): string | null => {
          if (!rosterApp) return null;
          try {
            return composeWorkerUrn(normalizeUrnForLookup(rosterApp.urn), slug);
          } catch {
            return null;
          }
        };

        // The role AGENT's name, resolved ONCE PER DISTINCT AGENT rather than
        // per worker (a team commonly casts several workers onto one role
        // agent). Goes through the `Worker.agent` field resolver, which applies
        // the Agent's OWN read gate and masks to null on deny — the Worker read
        // gate is wider than the Agent's, and #552 is precisely about not
        // letting the wider gate hand out the narrower entity. Only the NAME is
        // projected; the Agent object never reaches the caller.
        // Holder display names for the whole PAGE in one query, same reasoning
        // as the App URN above. Only a NAME is projected — the roster shows
        // whose a name is, never anything else about them.
        const holderIds = [
          ...new Set(
            page.items
              .map((w: { heldByUserId: string | null }) => w.heldByUserId)
              .filter((id: string | null): id is string => !!id),
          ),
        ];
        const holders = new Map<string, string>();
        if (holderIds.length > 0) {
          for (const u of await db.user.findMany({
            where: { id: { in: holderIds } },
            select: { id: true, handle: true, githubUsername: true },
          })) {
            holders.set(u.id, u.handle ?? u.githubUsername ?? u.id);
          }
        }
        const holderName = (id: string): string => holders.get(id) ?? id;

        const agentNames = new Map<string, Promise<string | null>>();
        const agentNameFor = (agentId: string): Promise<string | null> => {
          let pending = agentNames.get(agentId);
          if (!pending) {
            pending = (async () => {
              const agent = await resolvers.Worker.agent({ agentId } as never, {}, ctx);
              return (agent as { name?: string } | null)?.name ?? null;
            })();
            agentNames.set(agentId, pending);
          }
          return pending;
        };

        const lines = await Promise.all(
          page.items.map(async (w: {
            id: string; name: string | null; slug: string; role: string | null;
            agentId: string; retiredAt: Date | null;
            heldByUserId: string | null; appId: string; reportsToWorkerId: string | null; explicitNoTeam: boolean;
          }) => {
            const urn = workerUrn(w.slug);
            const agentName = await agentNameFor(w.agentId);
            // Retirement and liveness are INDEPENDENT (PR #1000 review,
            // Copilot): `retireWorker` only stamps `retiredAt`, so a retired
            // worker can still hold an unended session, and collapsing the two
            // into one ternary dropped the taken/free state that
            // `includeRetired` promises.
            // #1050 — HELD and TAKEN are different facts and the roster must
            // not blur them, which is the whole of hadron-cli#487. HELD says
            // whose name it is and is what decides whether you may bind;
            // taken/free says whether a session is live right now, which is
            // only ever a question about your OWN worker. Held-by-someone-else
            // reads as unavailable regardless of liveness — that is the point:
            // an idle held worker is not up for adjudication.
            const flags: string[] = [];
            const placement = await resolvers.Worker.teamPlacement(w, {}, ctx);
            if (placement !== null) flags.push(`team placement ${placement}`);
            if (w.retiredAt) flags.push('RETIRED');
            if (w.heldByUserId && w.heldByUserId !== auth.userId) {
              flags.push(`held by ${holderName(w.heldByUserId)}`);
            } else if (w.heldByUserId) {
              flags.push('held by YOU');
            } else {
              flags.push('unheld — binding it holds it');
            }
            const act = activity.get(w.id);
            flags.push(act?.hasLiveSession ? 'session live' : 'no live session');
            // hadron-cli#487: "cast but never driven" is the state a
            // coordinator most needs and no surface showed — ten issues went to
            // a worker whose whole history was two sessions under three
            // minutes, rendered exactly like one worked yesterday.
            //
            // The AGE matters as much as the never-case, and omitting it was
            // the same defect one step in (PR #1086 review, Codex P2): a worker
            // last driven in March and one driven an hour ago both read "no
            // live session", while the timestamp sat computed and unrendered.
            // Rendered only when there is no live session — during one, "live"
            // is the answer and an age beside it invites reading the age as
            // presence, which is #1034's confusion in a new place.
            if (!act?.lastActiveAt) flags.push('never driven');
            else if (!act.hasLiveSession) flags.push(`last recorded activity ${ageOf(act.lastActiveAt)}`);
            // #2138 §3.4 — after the activity facts, which it is read beside.
            const check = checks.get(w.id);
            if (check) flags.push(renderCheckStatusShort(check));
            // #1026 — built from the SAME page-shared URN above, so the roster
            // costs no extra lookup per worker (the PR #1000 rule that pulled
            // the App URN out of the per-item path in the first place).
            const url = workerPortalUrl(urn);
            return (
              `- ${w.name ?? urn ?? w.slug}${w.role ? ` (${w.role})` : ''} — ${flags.join(', ')}` +
              (agentName ? `\n    agent: ${agentName}` : '') +
              (urn ? `\n    ${urn}` : '') +
              (url ? `\n    URL: ${url}` : '')
            );
          }),
        );
        return textResult(
          `${page.items.length} of ${page.total} worker(s):\n${lines.join('\n')}\n\n` +
            'Work as one with amalit_start_session(description: "<task>", workerRef: "<name>") — it returns that worker\'s boot briefing.',
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'listing workers failed'}`, 'amalit_list_workers');
      }
    },
  );

  // ── amalit_get_worker ─────────────────────────────────────────────────────────

  off(
    'amalit_get_worker',
    'Read ONE worker, including its resolved BOOT BRIEFING (#1015). THE recovery read: amalit_start_session returns the briefing once, at bind time, and the briefing must never be cached — so an agent whose context was compacted has no copy and no legitimate way back to it. This is that way. It reserves nothing and mints nothing, so recovering costs neither a second session nor a force-takeover of yourself (both of which corrupt the provenance record the Worker model exists to produce). workerRef takes the same three forms as amalit_start_session — the worker\'s NAME ("Iris"), its URN (hrn:worker:<root>:<app-slug>:<slug>), or its id; an id or URN names its own App, a bare NAME needs one selected (or passed as app/session). Re-read this whenever you are unsure you are still working as the worker you bound.',
    SHAPE_HADRON_GET_WORKER,
    async ({ workerRef, app, session }) => {
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      // createTestableMcpServer bypasses zod — normalize defensively so the
      // test surface and production agree on malformed input.
      const trimmed = typeof workerRef === 'string' ? workerRef.trim() : '';
      if (trimmed === '') return textResult('Pass workerRef — a worker name, URN, or id.');

      // The NAME form is the only one that needs App context — a name is unique
      // only WITHIN an App (#990), while an id or URN names exactly one worker
      // and therefore exactly one App. Same shape test, and the same reasoning,
      // as amalit_start_session's #1005 branch: demanding a prior
      // amalit_set_active_app for a self-describing ref asks the caller to
      // state what the argument already settles.
      const refNamesItsApp = isId(trimmed) || hasSchemePrefix(trimmed);

      let appRef = app;
      if (!refNamesItsApp && !appRef) {
        // #1016's other half: the session is the durable anchor that survives a
        // transparent MCP reconnect, so try it before declaring the caller's
        // App set ambiguous.
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult(
            `"${trimmed}" is a worker name, which is only unique within an App — pass app, pass your session, or select one with amalit_set_active_app. A worker id or URN needs none of that.`,
          );
        }
      }

      // hadron-internal#122: a pure App key reads its binding for this call, as the other hand-built contexts do.
      const sessionFields = mcpContextSessionFields(auth);
      const ctx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        workerCredential: auth.workerCredential,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...sessionFields,
        // hadron-internal#122: a refused binding stays unbound; no explicit session is looked up behind it.
        sessionId: sessionFields.sessionBindingRefused === true ? undefined : sessionFields.sessionId ?? (await explicitActingSessionId(session)),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      };
      try {
        // Delegate to the GraphQL resolver (findings:node-write-surface-
        // invariants — MCP tools delegate, never re-implement): the staff read
        // gate, the name-form gate ordering, and the WORKER_NOT_FOUND collapse
        // are all literally the code GraphQL runs. No authorization here.
        const worker = await resolvers.Query.worker(
          {},
          { ref: trimmed, appRef: refNamesItsApp ? null : appRef },
          ctx,
        );
        if (!worker) return refusalResult('Worker not found');

        // Resolved through the SAME field resolvers GraphQL serves, so this
        // surface and the briefing amalit_start_session prints cannot drift —
        // and `prompt` self-guards behind the worker read gate, so routing
        // through it cannot widen access. Rendering live is the whole point:
        // a copied briefing goes stale silently the moment a role agent's
        // template changes, which is why the contract forbids caching it.
        // #1090: one composition supplies the text AND its freshness facts —
        // the stamps below describe exactly this rendering.
        const [briefing, workerUrn, agent, continuity, signature, trailer, renderedSignature, renderedTrailer, checkStatus] = await Promise.all([
          composeWorkerPrompt(ctx, worker),
          resolvers.Worker.urn(worker, {}, ctx),
          resolvers.Worker.agent(worker, {}, ctx),
          // #1029: this tool IS the post-compaction recovery read, so it must
          // carry the handoff for the same reason the bind does — an agent that
          // lost its context lost the handoff with it, and is the least likely
          // reader to know one exists.
          resolvers.Worker.continuity(worker, {}, ctx),
          resolvers.Worker.signature(worker, {}, ctx),
          resolvers.Worker.trailer(worker, {}, ctx),
          // #2969: the filled lines, through the same field resolvers GraphQL serves.
          resolvers.Worker.renderedSignature(worker, {}, ctx),
          resolvers.Worker.renderedTrailer(worker, {}, ctx),
          // #2138 §3.4 — gated like hasLiveSession; null on deny.
          resolvers.Worker.checkStatus(worker, {}, ctx) as Promise<WorkerCheckStatus | null>,
        ]);
        // #2045: the boot-prompt pointer, through the SAME gated field resolvers
        // GraphQL serves (null on deny, and null when unset). A read only: R24
        // keeps every pointer WRITE off MCP.
        const [bootPromptRef, bootPromptTargetDeleted] = await Promise.all([
          resolvers.Worker.bootPromptRef(worker, {}, ctx),
          resolvers.Worker.bootPromptTargetDeleted(worker, {}, ctx),
        ]);
        const prompt = briefing.text;
        const agentName = (agent as { name?: string } | null)?.name ?? null;
        const readUrl = workerPortalUrl(workerUrn as string | null);
        const placement = await resolvers.Worker.teamPlacement(worker, {}, ctx);
        const reportingHeadId = await resolvers.Worker.reportsToWorkerId(worker, {}, ctx);

        // Liveness is derived from real rows, never a lease (cor:agt:020:03) —
        // the same predicate amalit_start_session refuses WORKER_TAKEN on, and
        // amalit_list_workers reports. It answers "is someone driving this?",
        // which is what an agent unsure of its own state needs to see.
        //
        // #1114/#1120 review (Codex P2): that parity claim was TRUE of the
        // comment and FALSE of the code the moment liveness stopped being
        // `endedAt IS NULL`. An open-but-stale session would have read as
        // "driving" here while the roster said idle and a bind succeeded —
        // three surfaces, two answers, which is precisely what cor:agt:020:11
        // exists to forbid. The predicate is the shared one now.
        //
        // #1149: whether someone is driving the worker is WORKING STATE
        // (`hasLiveSession`, cor:dmo:050:11). `Query.worker` now admits a
        // signed-in caller who may see only the profile, so the taken/free flag
        // is computed for a participant alone; everyone else gets no flag.
        const nowHere0 = new Date();
        const seesWorkingState = await maySeeWorkerInternals(ctx, worker.appId);
        const openHere = !seesWorkingState ? [] : await db.session.findMany({
          // The SAME bound as the bind path, filter AND cap (#1120 review,
          // Codex P2 — second round). The first fix here took the cap without
          // the filter, which is the mistake the filter exists to prevent:
          // `startedAt: desc` is not liveness, so past the cap an OLDER
          // session with a recent heartbeat is dropped before isSessionLive
          // is asked — and this read then says `free` while the roster and
          // the binder both say taken. The cap orders a set the filter has
          // already made small; alone it silently decides the answer.
          where: {
            workerId: worker.id, endedAt: null, deletedAt: null,
            ...recentlyTouchedFilter(nowHere0),
          },
          // Heartbeat order, matching the bind path — the cap keeps a prefix,
          // so what it is ordered by decides what survives it (#1120 review).
          orderBy: [
            { updatedAt: { sort: 'desc' as const, nulls: 'last' as const } },
            { startedAt: 'desc' as const },
          ],
          select: {
            id: true, userId: true, startedAt: true,
            type: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true,
          },
          take: OPEN_SESSION_SCAN_CAP,
        });
        const eventsHere = await loadLastEventBySession(db as never, openHere.map((r) => r.id));
        const nowHere = nowHere0;
        const liveHere = openHere.filter((r) => isSessionLive(r, eventsHere.get(r.id), nowHere));
        // TWO QUESTIONS, TWO QUERIES (#1120 review, Codex P2, twice).
        //
        // "Is anyone driving this" is about ANY live row and tolerates a cap:
        // one live session is as good as another for a taken flag. "What is MY
        // session id" tolerates neither a cap nor an ordering, because there is
        // exactly one right answer and losing it defeats the whole read — this
        // is the post-compaction recovery path.
        //
        // Selecting `mine` out of the capped set was two fixes deep and still
        // wrong: first it depended on the first row, then on surviving the
        // shared cap. Scoping the query to the caller's own sessions is what
        // actually makes the guarantee independent — and it is naturally
        // bounded, since it is one person's sessions on one worker.
        const driving = liveHere[0] ?? null;
        // #1149: the caller's own session is working state too. A departed
        // participant keeps an open row until it ends, and must not be handed
        // its id through the profile read.
        const myRows = auth.userId && seesWorkingState
          ? await db.session.findMany({
              where: {
                workerId: worker.id, endedAt: null, deletedAt: null,
                userId: auth.userId,
                ...recentlyTouchedFilter(nowHere0),
              },
              orderBy: [
                { updatedAt: { sort: 'desc' as const, nulls: 'last' as const } },
                { startedAt: 'desc' as const },
              ],
              take: OPEN_SESSION_SCAN_CAP,
              select: {
                id: true, userId: true, startedAt: true,
                type: true, updatedAt: true, autoExpiredAt: true, endedAt: true, expiresAt: true,
              },
            })
          : [];
        const myEvents = await loadLastEventBySession(db as never, myRows.map((r) => r.id));
        const mine = myRows.find((r) => isSessionLive(r, myEvents.get(r.id), nowHere)) ?? null;

        const flags: string[] = [];
        if (worker.retiredAt) flags.push('RETIRED');
        if (seesWorkingState) flags.push(driving ? 'taken' : 'free');

        return textResult(
          `**${await resolvers.Worker.displayName(worker, {}, ctx)}**${worker.role ? ` (${worker.role})` : ''}${flags.length ? ` — ${flags.join(', ')}` : ''}\n` +
            `Worker id: ${worker.id}\n` +
            (workerUrn ? `Worker URN: ${workerUrn}\n` : '') +
            // #1026: THE recovery read is also the read a worker comes to for
            // its own identity line, so the link ships beside the URN rather
            // than being assembled from it.
            (readUrl ? `URL: ${readUrl}\n` : '') +
            (placement !== null ? `Team placement: ${placement}\n` : '') +
            (reportingHeadId ? `Reports to worker: ${reportingHeadId}\n` : '') +
            (agentName ? `Role agent: ${agentName}\n` : '') +
            (checkStatus ? `${renderCheckStatusLong(checkStatus)}\n` : '') +
            // Only the caller's OWN driving session is named. Whose session it
            // is otherwise stays behind the takeover refusal, which is a
            // deliberate act rather than a listing (amalit_list_workers' rule).
            (bootPromptRef
              ? `Boot prompt pointer: ${bootPromptRef}${bootPromptTargetDeleted ? ' (TARGET DELETED: nothing can be served from it; clear or repoint it)' : ''}\n`
              : '') +
            (mine
              ? `Your active session: ${mine.id} (worker session id; pass as \`session\` to team tools; since ${mine.startedAt.toISOString()})\n`
              : '') +
            // Shown separately from the briefing, and labelled as the editable
            // part, so amalit_update_worker's replace semantics have something
            // correct to be given back.
            (signature != null ? `\nSignature template:\n${signature}\n` : '') +
            (trailer != null ? `\nTrailer template:\n${trailer}\n` : '') +
            (renderedSignature != null ? `\nRendered signature:\n${renderedSignature}\n` : '') +
            (renderedTrailer != null ? `\nRendered trailer:\n${renderedTrailer}\n` : '') +
            (prompt
              ? `\nBoot briefing — adopt this for the rest of the session:` +
                `\nrendered at: ${briefing.renderedAt.toISOString()}` +
                `\nrole Agent updated at: ${briefing.roleAgentUpdatedAt ? briefing.roleAgentUpdatedAt.toISOString() : 'not recorded'} (generic Agent row update)` +
                `\n\n${prompt}`
              : briefing.refusal
                ? `\n(No boot briefing: the boot prompt cannot be served — ${briefing.refusal}.)`
                : seesWorkingState
                  ? '\n(No boot briefing: no boot prompt is served to this worker.)'
                  : '') +
            (await describeServedWorker(ctx, worker)) +
            renderWorkerContinuity(continuity as RenderableContinuity | null),
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'reading the worker failed'}`, 'amalit_get_worker');
      }
    },
  );

  // #1162: one eligibility implementation across transports.
  off(
    'amalit_delete_worker',
    'Remove a never-used miscast only. Empty ended and released stints alone do not count as work. Any persisted reference blocks deletion (WORKER_IN_USE); retire workers with history. A concurrent change that aborts the delete answers WORKER_CHANGED_CONCURRENTLY: nothing was deleted, retrying is safe and re-checks everything, and it may succeed or be refused. You must first verify no signed commit, trailer, PR, comment, review or published artifact attributes work to this identity and explicitly confirm. Database checks cannot establish external absence; known or uncertain history means retire. This does not scan external hosts. MCP accepts no instruction argument: a worker session is headless here and needs a live signed workers.staff Grant held by the worker or its role Agent, with no wider right than its holder (#3308).',
    SHAPE_HADRON_DELETE_WORKER,
    async ({ workerRef, confirmNoExternalAttribution }) => {
      const ctx: Context = {
        db, userId: auth.userId ?? undefined,
        workerCredential: auth.workerCredential,
        appId: auth.appId ?? undefined,
        clientId: auth.clientId ?? undefined, apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
        ...mcpContextSessionFields(auth), organizationId: auth.organizationId ?? undefined,
        roles: auth.roles as Context['roles'],
      };
      try {
        await resolvers.Mutation.deleteWorker({}, { workerRef, confirmNoExternalAttribution }, ctx);
        return textResult('Deleted the verified unused miscast and its empty working memory.');
      } catch (error) {
        if (!(error instanceof GraphQLError)) throw error;
        return { ...textResult(`${error.extensions.code ?? 'ERROR'}: ${error.message}`), isError: true };
      }
    },
  );

  // ── amalit_update_worker ──────────────────────────────────────────────────────

  off(
    'amalit_update_worker',
    "Amend a worker's signature and trailer templates (#1010). A worker's boot prompt is not edited here: it is the worker's own compiled boot source, changed by compile and approve (#2712). signature and trailer edit the per-worker signing templates (App managers only. This tool takes no instruction claim, so worker-session edits remain headless and refused; instructed signature edits use GraphQL updateWorker). Omit to preserve; null is refused; blank stores empty text. The name is not changed here (GraphQL renameWorker); to change the worker's agent (and with it its role) use amalit_change_worker_agent. Refuses for a retired worker.",
    SHAPE_HADRON_UPDATE_WORKER,
    async ({ workerRef, signature, trailer, app, session }) => {
      // This tool owns `session`, so the common actor gate leaves invalid names to us.
      // Refuse before heartbeat or edits instead of falling back to the human principal.
      if (session !== undefined && !(await validateSessionBinding(db, auth, session))) {
        return { ...textResult('[session_not_bound] The named session cannot bind. Nothing was written.'), isError: true };
      }
      // #1081 — the caller just drove this session, so it is alive. The
      // touch is explicit here rather than a side effect of whichever tool
      // happens to write the Session row (see heartbeatSession).
      await heartbeatSession(session);
      // Name-vs-self-describing ref handling, identical to amalit_get_worker.
      // The MUTATION takes a worker id, so a name is resolved to one FIRST
      // through the read surface — which applies the staff READ gate; the
      // staffing gate that authorizes the edit itself then runs in the
      // resolver, on the resolved row. Neither stands in for the other.
      const trimmed = typeof workerRef === 'string' ? workerRef.trim() : '';
      if (trimmed === '') return textResult('Pass workerRef — a worker name, URN, or id.');
      const refNamesItsApp = isId(trimmed) || hasSchemePrefix(trimmed);

      let appRef = app;
      if (!refNamesItsApp && !appRef) {
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult(
            `"${trimmed}" is a worker name, which is only unique within an App — pass app, pass your session, or select one with amalit_set_active_app.`,
          );
        }
      }

      const ctx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        workerCredential: auth.workerCredential,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId, // #1868: the shared authorized tx re-checks the presented key
        appId: auth.appId ?? undefined,
        ...mcpRequestSessionContext(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      };
      try {
        const target = await resolvers.Query.worker(
          {},
          { ref: trimmed, appRef: refNamesItsApp ? null : appRef },
          ctx,
        );
        if (!target) return refusalResult('Worker not found');

        // Forward a key ONLY when the caller supplied it (PR #1019 review,
        // Copilot): the resolver distinguishes omitted-preserves by PRESENCE.
        const mutationArgs: { workerRef: string; signature?: string | null; trailer?: string | null } = {
          workerRef: target.id,
        };
        const changing = signature !== undefined || trailer !== undefined;
        if (signature !== undefined) mutationArgs.signature = signature;
        if (trailer !== undefined) mutationArgs.trailer = trailer;

        const worker = await resolvers.Mutation.updateWorker({}, mutationArgs, ctx);
        // Echo the RESOLVED prompt: what the worker will be told at its next bind.
        const prompt = await resolvers.Worker.prompt(worker, {}, ctx);
        return textResult(
          (changing ? `Updated **${await resolvers.Worker.displayName(worker, {}, ctx)}**.\n` : `**${await resolvers.Worker.displayName(worker, {}, ctx)}** — no change requested (editable fields omitted).\n`) +
            (signature !== undefined ? `\nSignature template now:\n\n${worker.signature}\n` : '') +
            (trailer !== undefined ? `\nTrailer template now:\n\n${worker.trailer}\n` : '') +
            (prompt
              ? `\nResolved boot briefing (what ${await resolvers.Worker.displayName(worker, {}, ctx)} receives at its next bind):\n\n${prompt}`
              : ''),
        );
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'updating the worker failed'}`, 'amalit_update_worker');
      }
    },
  );


  // ── amalit_change_worker_agent ────────────────────────────────────────────────

  off(
    'amalit_change_worker_agent',
    "Change the agent a worker casts (#2458, cor:dmo:050:11). The worker's role follows the new agent; it is never typed in. Name, slug, URN, signature, trailer, reporting line and all past records stay, and past sessions keep the agent and role they ran under. App managers only, acting as themselves. This tool takes no instruction claim, so a worker session stays headless and refused; instructed changes use GraphQL changeWorkerAgent. The new agent must be installed in the App, and the App must hold the grants for it and for every Agent its boot prompt includes from. A complete change: the worker's own boot-prompt pointer is cleared, the old agent's generated tickers end and the new agent's are made, and one worker.casting event is written. It takes effect at the worker's next bind: an open session finishes under the agent and role it was bound with. A refused change changes nothing.",
    SHAPE_HADRON_CHANGE_WORKER_AGENT,
    async ({ workerRef, agent, app, session }) => {
      if (session !== undefined && !(await validateSessionBinding(db, auth, session))) {
        return { ...textResult('[session_not_bound] The named session cannot bind. Nothing was written.'), isError: true };
      }
      await heartbeatSession(session);
      // Name-vs-self-describing ref handling, identical to amalit_update_worker: a NAME resolves through the read
      // surface first; the resolver then decides the manager gate on the resolved row.
      const trimmed = typeof workerRef === 'string' ? workerRef.trim() : '';
      if (trimmed === '') return textResult('Pass workerRef — a worker name, URN, or id.');
      const refNamesItsApp = isId(trimmed) || hasSchemePrefix(trimmed);
      let appRef = app;
      if (!refNamesItsApp && !appRef) {
        await adoptAppFromSession(session);
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId;
        if (!appRef) {
          return textResult(
            `"${trimmed}" is a worker name, which is only unique within an App — pass app, pass your session, or select one with amalit_set_active_app.`,
          );
        }
      }
      const ctx: Context = {
        db,
        clientId: auth.clientId ?? undefined,
        userId: auth.userId ?? undefined,
        workerCredential: auth.workerCredential,
        apiKeyId: auth.apiKeyId ?? undefined, signInId: auth.signInId,
        appId: auth.appId ?? undefined,
        ...mcpRequestSessionContext(auth),
        roles: auth.roles as Context['roles'],
        organizationId: auth.organizationId ?? undefined,
      };
      try {
        const target = await resolvers.Query.worker({}, { ref: trimmed, appRef: refNamesItsApp ? null : appRef }, ctx);
        if (!target) return refusalResult('Worker not found');
        const worker = await resolvers.Mutation.changeWorkerAgent({}, { workerRef: target.id, agentRef: agent }, ctx);
        return textResult(
          `**${await resolvers.Worker.displayName(worker, {}, ctx)}** now casts agent ${worker.agentId}${worker.role ? ` (role ${worker.role})` : ''}. ` +
            'It takes effect at the next bind.',
        );
      } catch (e) {
        // #1789: a typed refusal keeps its [code] text; anything else is a fault and gets the generic envelope.
        return toolErrorResult(e, () => `[${String((e as GraphQLError).extensions?.code ?? 'ERROR')}] ${(e as Error).message}`, 'amalit_change_worker_agent');
      }
    },
  );


  // ── amalit_set_worker_reports_to ───────────────────────────────────────────

  off(
    'amalit_set_worker_reports_to',
    "#1726 — set, hand over or clear who a worker reports to: one other, non-retired worker of the same App (never itself, never a cycle). It belongs to the casting, not to a session, so it outlasts session rotation and a dormant team; every change is a `worker.reports-to` team event. Who may change it: whoever manages the App; the worker it reports to now (handing it over or clearing it is its agreement); for a worker that reports to nobody, also a worker claiming it for itself when one person holds both, or its own holder (interim rule, pending a ruling). A worker acts through its bound session, so pass `session`. Informational: nothing is refused on the strength of it except the task authority cor:agt:050:09 gives a worker over the tasks of workers that report to it.",
    SHAPE_HADRON_SET_WORKER_REPORTS_TO,
    async ({ workerRef, reportsTo, app }) => {
      const trimmed = workerRef.trim();
      if (trimmed === '') return textResult('Pass workerRef — a worker name, URN, or id.');
      const target = typeof reportsTo === 'string' ? reportsTo.trim() : null;
      const needsApp = [trimmed, target].some((r) => r && !(isId(r) || hasSchemePrefix(r)));
      let appRef = app;
      if (needsApp && !appRef) {
        const appScopeError = requireAppScope();
        if (appScopeError) return appScopeError;
        appRef = auth.appId ?? undefined;
      }
      const ctx: Context = {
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
        const resolveRef = async (ref: string) => {
          const w = await resolvers.Query.worker({}, { ref, appRef: isId(ref) || hasSchemePrefix(ref) ? null : appRef }, ctx);
          if (!w) throw new Error('Worker not found');
          return w.id as string;
        };
        const workerId = await resolveRef(trimmed);
        const toId = target ? await resolveRef(target) : null;
        const worker = await resolvers.Mutation.setWorkerReportsTo({}, { workerRef: workerId, reportsTo: toId }, ctx);
        const to = worker.reportsToWorkerId ? await db.worker.findUnique({ where: { id: worker.reportsToWorkerId }, select: { name: true, slug: true, appId: true } }) : null;
        return textResult(to ? `**${await resolvers.Worker.displayName(worker, {}, ctx)}** now reports to **${await resolvers.Worker.displayName(to, {}, ctx)}**.` : `**${await resolvers.Worker.displayName(worker, {}, ctx)}** now has explicit no team.`);
      } catch (e) {
        return toolErrorResult(e, () => `Error: ${e instanceof Error ? e.message : 'changing who the worker reports to failed'}`, 'amalit_set_worker_reports_to');
      }
    },
  );
}
