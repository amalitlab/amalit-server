/**
 * #46 slice 1 — the selection and identity tools, moved out of `createMcpServerInstance` (server.ts) with no change of
 * behavior: `amalit_set_active_memory`, `amalit_server_info`, `amalit_list_apps`, `amalit_set_active_app`,
 * `amalit_set_active_org`, `amalit_set_active_scope` and `amalit_whoami`.
 *
 * They stay in `src/composition/mcp/` (not a module's `mcp/` folder) because they close over per-connection state that only
 * `createMcpServerInstance` holds: the selected memory, organization and scope, the named-session writer and the App pin.
 * That state stays in server.ts; each tool reaches it through the accessors and helpers in its deps, so a read or a write
 * is the same one it was.
 *
 * Registration ORDER is part of the tool surface (the golden lists tools in registration order), so the seven tools are
 * four register functions, each called at the position its tools had: the memory selection, the server/App/org group, the
 * scope selection and `amalit_whoami`.
 */
import type { AmalitMcpServer as McpServer } from '../../shared/mcp/amalitMcpServer.js';
import { LIST_APPS_DESCRIPTION } from './appConfigText.js';
import { sessionEndReason } from '../../modules/platform/lib/sessionEndReason.js';
import { boundSessionPrivacyFilter } from '../../modules/platform/lib/auth/sessionPrivacy.js';
import { whoamiSessionFilter } from '../../modules/platform/mcp/whoamiSessionFilter.js';
import { parseUrnInput, normalizeUrnForLookup } from '../../shared/lib/urn.js';
import { composeWorkerUrn } from '../../shared/lib/entityRef/workerUrn.js';
import { safeEntityUrnV2 } from '../../shared/lib/urnEmit.js';
import { urnPrefix } from '../../shared/lib/urnScheme.js';
import { portalUrlForUrn } from '../../shared/lib/portalUrl.js';
import { switchCapabilities } from '../../modules/auth/lib/signing/surface.js';
import { db } from '../../shared/integrations/db/client.js';
import { type AuthContext } from '../../modules/auth/middleware/auth.js';
import { type SessionSelectionPatch } from '../../modules/platform/lib/mcpNamedSession.js';
import { resolveAppIdentifier, resolveUserAppsWithMeta } from '../../modules/auth/auth/user-app-resolution.js';
import { APP_SELECTION_ERROR_CODES, appSelectionError } from '../../modules/platform/mcp/app-selection-errors.js';
import { mcpLog } from './mcp-log.js';
import { refusalResult } from '../../modules/core/mcp/toolError.js';
import { cutLineOf, listOffsetRefusal, MCP_LIST_PAGE_SHAPE, pageOfList, pastEndLine } from '../../modules/core/lib/mcpListPage.js';
import { scopeNoteLine } from '../../modules/core/mcp/searchScopeNote.js';
import { textResult } from '../../shared/mcp/textResult.js';
import { SHAPE_HADRON_SET_ACTIVE_MEMORY, SHAPE_HADRON_SET_ACTIVE_SCOPE } from '../../modules/core/mcp/coreToolShapes.js';
import { SHAPE_HADRON_SET_ACTIVE_APP, SHAPE_HADRON_SET_ACTIVE_ORG, SHAPE_HADRON_WHOAMI } from '../../modules/platform/mcp/platformToolShapes.js';
import { getMemberOrgIds } from '../../modules/auth/lib/auth/memberOrgIds.js';
import { loadLastEventBySession, sessionLapsesAt } from '../../modules/platform/lib/sessionActivity.js';
import { MCP_SURFACE_CAPABILITIES, buildCommit, getDeploymentInfo, mayReadBuildCommit } from './deploymentInfo.js';
import { type Context } from '../api/graphql/schema/resolvers.js';
import { sessionCredentialAppsReached } from '../../modules/platform/lib/auth/sessionCredentialReach.js';
import { credentialIsNarrowed } from '../../modules/core/lib/auth/credentialReach.js';
import { saveActiveApp, saveActiveMemory, saveActiveOrg, saveActiveScope } from '../../modules/platform/lib/mcpSessionState.js';
import { type ActiveOrgResolution } from '../../modules/auth/lib/auth/activeOrg.js';
import { canReadScope, resolveScopeByNameInApp, type SearchScopeResolution } from '../../modules/core/lib/scopes.js';
import { resolveRegister, renderDerivedBlocks } from '../../modules/platform/lib/resolveRegister.js';
import { collapseLineBreaks } from '../../shared/lib/collapseLineBreaks.js';
import { isOrgRefResolutionFailure, resolveOrgRef } from '../../modules/auth/lib/entityRef/orgRef.js';
import { safeEmitEntityUrnV2, resolveVisibleMemoryByUrn } from '../../modules/core/mcp/urnResolution.js';

/** The per-connection inputs every selection tool reads: what `createMcpServerInstance` holds, passed in so the tools stay closures over nothing of their own. */
interface SelectionBase {
  auth: AuthContext;
  getSessionId: () => string | undefined;
  namedSessionId: string | undefined;
  clientKey: string | null;
  /** Empty, or the note a sessionless caller's selection carries (#2605). */
  requestOnlyNote: string;
  /** Writes a selection to the named session; a refusal result when it did not land, else null. */
  persistNamed: (patch: SessionSelectionPatch) => Promise<ReturnType<typeof refusalResult> | null>;
}

type CurrentActiveOrg = (namedOrgId?: string | null) => Promise<ActiveOrgResolution>;

/**
 * Tenant-editable text (an org, App or memory name) inside a line-parsed answer: control characters (CR, LF, the
 * Unicode line separators) collapse to a space so a name can never forge an extra `signed in as:` or `active memory:`
 * line, and it is cut at `max` characters. Shared by the #1412 org block, the #4290 whoami header and the whoami
 * session rows (worker name, role and App name, #4587).
 */
export function oneLineText(name: string, max = 100): string {
  const flat = collapseLineBreaks(name);
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The portal link for a worker URN, or null (#1026).
 *
 * ONE resolver for every MCP surface that prints a worker URN — the cast
 * receipt, the bind receipt, the roster, the single read, and `amalit_whoami`.
 * The rule those surfaces now share is flat: **wherever a worker URN is
 * printed, the link that opens it is printed with it**, so an agent never has
 * to assemble `<origin>/app/u/<urn>` itself. That is the same instruction every
 * role-agent prompt already gives for node reads (#881), and #1008's identity
 * signature was the one place the platform could not honour it.
 *
 * Takes the URN the caller ALREADY has rather than re-resolving through
 * `Worker.portalUrl`: the field resolver would repeat the App lookup that
 * produced that URN, and `portalUrlForUrn` is the same pure function it ends in
 * — so this cannot drift from the GraphQL field, and costs nothing.
 *
 * Null for a null URN (an App URN the fixed arity cannot take) and for an unset
 * or malformed `FRONTEND_URL`. Callers omit the line entirely rather than emit
 * a guess: a link to the wrong host is worse than no link (lib/portalUrl.ts).
 *
 * Returns the URL rather than a formatted line because the surfaces disagree on
 * framing — the block reads print `URL: <x>` on its own line, the list reads
 * indent it under their item — and a helper that owned both shapes would take a
 * format argument to save nothing.
 */
export function workerPortalUrl(urn: string | null | undefined): string | null {
  return urn ? portalUrlForUrn(urn) : null;
}

/** A duration as "Nd Nh", "Nh Nm" or "Nm", for a human reading a deadline. */
function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

/**
 * #1617 — one open session's liveness, as `amalit_whoami` prints it: live with
 * the instant it lapses, or lapsed since when. `lapsesAt` comes from
 * `sessionLapsesAt`, the computation the post and bind gates enforce.
 */
function renderSessionLiveness(lapsesAt: Date | null, now: Date, expiresAt?: Date | null): string {
  if (expiresAt && now.getTime() >= expiresAt.getTime()) {
    return `liveness: EXPIRED at ${expiresAt.toISOString()} — its holder must start a new session for this worker; no force override is required for their own session`;
  }
  if (!lapsesAt) return 'liveness: not live';
  const delta = lapsesAt.getTime() - now.getTime();
  return delta >= 0
    ? `liveness: LIVE until ${lapsesAt.toISOString()} (${formatDuration(delta)} left) unless driven first; ` +
        (expiresAt ? `driving it may renew the idle deadline, never its hard expiry ${expiresAt.toISOString()}` :
          'any attributed read, post or mark-read through it renews it')
    : `liveness: LAPSED at ${lapsesAt.toISOString()} (${formatDuration(-delta)} ago) — nothing drove it inside its ` +
        'idle window. It is still OPEN. If you hold this worker\'s name and no other session on it is live, your next ' +
        'team-chat post, read or mark-read through it RESUMES it (#1617); otherwise start a new session for this ' +
        'worker, which ends this one as superseded';
}

export function registerActiveMemoryTool(
  server: McpServer,
  deps: SelectionBase & {
    setActiveMemoryUrn: (urn: string) => void;
  },
): void {
  const { auth, namedSessionId, clientKey, requestOnlyNote, persistNamed, setActiveMemoryUrn } = deps;
  // ── amalit_set_active_memory ──────────────────────────────────────────────────

  server.tool(
    'amalit_set_active_memory',
    'Set the active memory for this session. Subsequent tree tools will use this as the default scope. Scoped to THIS MCP connection and not persisted: if the connection is re-established (which clients do transparently, e.g. after a server restart), the selection is reset and must be set again — tools will behave as though none was ever chosen rather than erroring.',
    SHAPE_HADRON_SET_ACTIVE_MEMORY,
    async ({ memoryUrn }) => {
      // #100 #3: Memory.urn is stored bare — 'hadronmemory.com:dev' in
      // grammar v2, though pre-flip rows may still hold the v1
      // 'hadronmemory.com::dev' form, which is why resolveMemoryByUrn above
      // matches BOTH separators rather than assuming a normalized DB. Storing
      // the caller-supplied string verbatim makes every downstream
      // findFirst({urn:activeMemoryUrn}) silently miss when the caller passed
      // the canonical 'urn:memory:' form. Writes have fallback paths
      // (single-writable-memory, parent-node lookup) and so still land on
      // the right memory; reads do not. Result: writes succeed, reads see
      // an inconsistent / empty scope, which is the read-after-write
      // asymmetry reported in issue #100.
      const parsed = parseUrnInput(memoryUrn.trim());
      if (parsed.type !== 'memory' && parsed.type !== 'unknown') {
        const prefix = parsed.type === 'loc' ? 'loc:' : urnPrefix(parsed.type);
        return textResult(
          `Expected a memory URN, got '${prefix}'. Pass 'hadronmemory.com:dev' or 'ama:mem:hadronmemory.com:dev'.`,
        );
      }

      // Resolve via the shared helper — soft-delete filtering, trimming, and
      // bare-URN normalization all live in one place so every read-side
      // scoping point behaves consistently.
      // #1316: an unreadable memory takes the missing branch, not "Access denied".
      const mem = await resolveVisibleMemoryByUrn(auth, memoryUrn, 'read');
      if (!mem) {
        return refusalResult(`Memory not found. Use amalit_list_memories to see what's available.`);
      }

      // Store the bare URN from the DB row (the canonical form for downstream
      // findFirst({urn:activeMemoryUrn}) lookups).
      setActiveMemoryUrn(mem.urn);
      // #1012: persist by PK, not URN — a rename must not strand the selection.
      // This is the surface with no other remedy: unlike the App selection,
      // active-memory has no Amalit session to recover from (#1009), so before
      // this a reconnect meant re-selecting, every restart, forever.
      await saveActiveMemory(db, auth, clientKey, mem.id);
      if (namedSessionId) { const notStored = await persistNamed({ memoryId: mem.id }); if (notStored) return notStored; }

      // #187 / #190 — include the bound deployment URL + server version
      // in the success message so an agent (or a transcript reader) can
      // notice they've reached the wrong hadron-server when two
      // namespaces (`mcp__hadron__*` vs `mcp__claude_ai_Hadron__*`) are
      // bound to different deployments. Cheap to surface, hard to
      // ignore in transcripts. Full diagnostic dump lives on
      // amalit_server_info; this is the inline hint.
      const dep = getDeploymentInfo();
      return textResult(
        `Active memory set to: ${safeEmitEntityUrnV2('memory', mem.urn)} ` +
          `(server: ${dep.baseUrl}, version: ${dep.version}).` + requestOnlyNote,
      );
    },
  );
}

export function registerServerAppOrgTools(
  server: McpServer,
  deps: SelectionBase & {
    isReconnect: boolean;
    currentActiveOrg: CurrentActiveOrg;
    renderMemberOrgs: (orgIds: string[]) => Promise<string>;
    pinActiveApp: (appId: string, organizationId: string | null, reason: 'selection' | 'worker_bind' | 'session') => void;
    setActiveOrgId: (id: string | undefined) => void;
    markEngaged: () => void;
  },
): void {
  const { auth, getSessionId, namedSessionId, clientKey, requestOnlyNote, persistNamed, isReconnect, currentActiveOrg, renderMemberOrgs, pinActiveApp, setActiveOrgId, markEngaged } = deps;
  // #187 / #190 — exposes the bound deployment URL + hadron-server
  // version so an agent can answer "which server am I talking to?"
  // without needing to issue any other tool calls. Doesn't require an
  // active App, doesn't require an active memory, doesn't even require
  // read access on any memory — it returns server identity only, never
  // any per-tenant data. The one #1372 exception: an authenticated
  // caller with memberships and no resolved active org also gets their
  // OWN selectable organizations (urn + display name, the same
  // authorized candidate set amalit_set_active_org refuses with), so
  // discovery doesn't require a deliberately wrong selection.
  //
  // Auth layering — the tool itself does NOT add gating because the MCP
  // transport already requires a valid AuthContext (App Key, User API Key,
  // or JWT bearer) to reach any tool invocation. handleMcpRequest at the
  // /mcp boundary rejects requests with no auth principal via a 401 +
  // RFC 9728 protected-resource metadata. So "no tool-level auth gate" is
  // a deliberate layering choice (gate at the transport, not per-tool),
  // not an exposure. The unit test pinning the "works for unauthenticated-
  // shape caller" case bypasses the transport on purpose — it pins that a
  // future "require active App" decoration on this tool can't silently
  // break the transcript-reader use case after auth succeeds upstream.
  //
  // Intentionally does NOT include DATABASE_URL (may carry credentials).
  // If a future need arises to disambiguate two deployments that share
  // a BASE_URL but point at different DBs, the helper's docstring
  // explains how to add a path-only `dbName` field.

  server.tool(
    'amalit_server_info',
    'Returns the identity of the hadron-server this MCP session is bound to: deployment URL, server version, the commit the server was built from (`commit:`, a full SHA, or `none` when the build recorded none, when the recorded value is not a full lowercase SHA, or when the caller is not signed in; it identifies a build, never a feature), the CAPABILITY tokens this build supports, and whether this connection was re-established. Useful when a caller has two MCP namespaces wired up and needs to know which one a tool call landed on (#190), and to check a feature is actually present BEFORE relying on it — a deployment behind the docs silently ignores arguments it does not know (#1006). Test for a capability token, not a version number; if the capabilities line is missing entirely the server predates this field and should not be trusted to bind workers. No arguments. Returns plain key:value lines — plus, for an authenticated caller whose active organization is unresolved (several memberships, none selected), a `Your memberships:` block listing the selectable organizations as `- <org URN> (<display name>)` per line: the happy-path discovery surface feeding amalit_set_active_org (#1372). Does NOT require an active App or any memory access.',
    {},
    async () => {
      const dep = getDeploymentInfo();
      const lines = [
        `server: ${dep.baseUrl}`,
        `version: ${dep.version}`,
        // #5961: the build commit, for an authenticated principal only, as GraphQL's ServerInfo.commit; `none` otherwise.
        `commit: ${(mayReadBuildCommit(auth) ? buildCommit() : null) ?? 'none'}`,
        `capabilities: ${[
          ...MCP_SURFACE_CAPABILITIES,
          // #1925: the same function GET /capabilities answers from, so the two cannot disagree.
          ...switchCapabilities(),
          // #3082: `team-attention` and `team-attention-paged` are gone with the tools they described.
        ].join(', ')}`,
      ];
      // Spec 049 Phase 1: the resolved active organization and which rung of
      // the ladder chose it — the one place a caller can ASK which tenancy the
      // scope ladder (Phase 3) will run an org-scoped read against, rather than
      // inferring it from results. Phase 1 reports; nothing narrows on it yet.
      if (auth.userId && !auth.impersonation) {
        const r = await currentActiveOrg();
        if (r.kind === 'org') {
          const o = await db.organization.findUnique({ where: { id: r.organizationId }, select: { urn: true } });
          lines.push(`active organization: ${o ? safeEmitEntityUrnV2('org', o.urn) : r.organizationId} (via ${r.source})`);
        } else if (r.kind === 'user-owned') {
          lines.push('active organization: none — no memberships; the org view is your user-owned memories');
        } else {
          // #1372: name the candidates, not just the count — until here, the
          // only MCP enumeration of a caller's memberships was the
          // org_not_found refusal of a DELIBERATELY wrong selection.
          // renderMemberOrgs is the sanctioned renderer (the same authorized
          // member set amalit_set_active_org refuses with), so this lists
          // options without widening anything.
          lines.push(
            `active organization: unresolved — ${r.memberOrgIds.length} memberships and none selected; the scope ladder will refuse org-scoped reads with org_required until amalit_set_active_org or the call names one. Your memberships:\n${await renderMemberOrgs(r.memberOrgIds)}`,
          );
        }
      } else if (auth.appId && !auth.userId) {
        // A pure App key cannot call amalit_set_active_org — its organization
        // IS the credential (cor:api:100) — so it must be able to read it here
        // (Codex on PR #1158). A user-owned App has none.
        const app = await db.app.findUnique({
          where: { id: auth.appId },
          select: { organization: { select: { urn: true } } },
        });
        lines.push(
          app?.organization
            ? `active organization: ${safeEmitEntityUrnV2('org', app.organization.urn)} (via credential — the App key's own organization)`
            : 'active organization: none — this App key belongs to a user-owned App, which has no organization',
        );
      }
      // #1009: the one place an agent can ASK whether its bearings were reset,
      // rather than inferring it from a tool that stopped working.
      if (isReconnect) {
        lines.push(
          'connection: re-established (the previous MCP session ended; any active App ' +
            'or active memory selection was reset)',
        );
      }
      return textResult(lines.join('\n'));
    },
  );

  // ── amalit_list_apps (spec 026 regime c) ──────────────────────────────────────

  server.tool(
    'amalit_list_apps',
    LIST_APPS_DESCRIPTION,
    MCP_LIST_PAGE_SHAPE,
    async ({ limit, offset }) => {
      // #9340 (cor:api:120:04): an offset past the shared bound is refused before any read.
      const pastBound = listOffsetRefusal(offset);
      if (pastBound) return refusalResult(pastBound);
      // Auth gate first; only then mark the session "engaged" so an
      // unauthenticated call can't flip the flag and influence a later
      // re-authed request.
      if (!auth.userId && !auth.clientId && !auth.appId) {
        return refusalResult('Not authenticated.');
      }
      markEngaged();
      // AppKey callers (appId set, no userId) — list returns the single App
      // they're scoped to, for parity with the user-credential path.
      if (auth.appId && !auth.userId) {
        const app = await db.app.findUnique({
          where: { id: auth.appId },
          select: { id: true, urn: true, name: true },
        });
        if (!app) return textResult('No accessible apps.');
        // #9340: the App key's list is its one App; a page past it says so.
        const keyPage = pageOfList([app], limit, offset);
        if (keyPage.pastEnd) return textResult(pastEndLine(keyPage, 'apps'));
        return textResult(
          `1 accessible app:\n\n- **${safeEmitEntityUrnV2('app', app.urn)}** — ${app.name} (via App Key)`,
        );
      }

      // Reaching here means we passed the auth gate AND are not AppKey-
      // scoped. In all current auth paths, that implies auth.userId is
      // set (OAuth bearer + portal-issued user-API-key both populate
      // userId). The clientId-only-no-userId case is unreachable in
      // production today; guard defensively so a future auth path that
      // populates clientId without userId can't crash here.
      if (!auth.userId) return textResult('No accessible apps.');
      const held = await resolveUserAppsWithMeta(auth.userId, db);
      // hadron-internal#202 (cor:dmo:050:12): a worker session's credential lists only the Apps of its own App's owner.
      const apps = !credentialIsNarrowed(auth) ? held : auth.workerCredential?.id ? await sessionCredentialAppsReached(db, auth.workerCredential.id, held) : [];
      if (apps.length === 0) {
        return textResult(
          'No accessible apps. Ask an App owner to add you, or visit the Amalit portal to create one.',
        );
      }
      // #9340: one filtered list (the person's Apps, narrowed for a worker session) feeds the total and the page; the
      // order is the membership date, then the App id (`resolveUserAppsWithMeta`), so a walk of the offsets shows every App once.
      const page = pageOfList(apps, limit, offset);
      if (page.pastEnd) return textResult(pastEndLine(page, 'apps'));
      const lines = page.rows.map(
        (a) => `- **${safeEmitEntityUrnV2('app', a.urn)}** — ${a.name} (role: ${a.role})`,
      );
      const header =
        page.total === 1
          ? `1 accessible app:`
          : `${page.total} accessible apps:`;
      // The "only one App" line follows the total, never the page.
      const trailer =
        page.total === 1
          ? `\n\n(You only have one App, so amalit_set_active_app isn't required — it's already the active one by default.)`
          : '';
      const note = cutLineOf(page);
      return textResult(`${header}\n\n${lines.join('\n')}${note ? `\n${note}` : ''}${trailer}`);
    },
  );

  // ── amalit_set_active_app (spec 026 regime c) ─────────────────────────────────

  server.tool(
    'amalit_set_active_app',
    "Set the active Amalit App for this session. Subsequent tools (amalit_find_nodes, amalit_create_node, etc.) will use this as the App scope. Pass the App URN (e.g. 'hrn:app:acme-corp:notes') or an App name that matches exactly one App you have access to. Use amalit_list_apps to see options.",
    SHAPE_HADRON_SET_ACTIVE_APP,
    async ({ app }) => {
      // Auth gate first; mark engaged only on real authenticated calls.
      if (auth.appId && !auth.userId) {
        // AppKey caller — App identity is in the credential. Return an
        // error envelope (not a plain text result) so disciplined clients
        // can programmatically distinguish misuse from a successful no-op.
        return appSelectionError(
          APP_SELECTION_ERROR_CODES.APP_NOT_FOUND,
          'AppKey callers already carry App identity in the credential; amalit_set_active_app is not applicable.',
        );
      }
      if (!auth.userId) {
        return refusalResult('Not authenticated.');
      }
      markEngaged();

      const r = await resolveAppIdentifier(app, auth.userId, db);
      const sid = getSessionId();

      switch (r.kind) {
        case 'resolved': {
          // #5857: a worker-bound session's App is part of what it was bound as (the worker belongs to that App), so a
          // selection never moves it. Judged before anything is pinned or written.
          if (namedSessionId && await db.session.findFirst({ where: { id: namedSessionId, workerId: { not: null } }, select: { id: true } })) {
            return appSelectionError(
              APP_SELECTION_ERROR_CODES.APP_UNAVAILABLE,
              'A worker session\'s App is fixed by the worker it is bound to; amalit_set_active_app does not move it. Nothing was changed.',
            );
          }
          pinActiveApp(r.app.id, r.app.organizationId, 'selection');
          // #1012: remember it for this client instance, so the next reconnect
          // restores it instead of silently dropping it.
          await saveActiveApp(db, auth, clientKey, r.app.id);
          if (namedSessionId) { const notStored = await persistNamed({ appId: r.app.id }); if (notStored) return notStored; }
          mcpLog('info', 'regime_c_selection_set', {
            userId: auth.userId,
            mcpSessionId: sid,
            appId: r.app.id,
            appUrn: r.app.urn,
          });
          return textResult(
            `Active App set to: **${safeEmitEntityUrnV2('app', r.app.urn)}** (${r.app.name}). Subsequent App-scoped tools will operate against this App. Call amalit_set_active_app again with a different identifier to switch, or amalit_list_apps to see other options.` + requestOnlyNote,
          );
        }
        case 'ambiguous': {
          const candidatesText = r.candidates
            .map((c) => `  - ${safeEmitEntityUrnV2('app', c.urn)}`)
            .join('\n');
          mcpLog('warn', 'app_identifier_ambiguous', {
            userId: auth.userId,
            mcpSessionId: sid,
            submittedIdentifier: app,
            candidateCount: r.candidates.length,
          });
          return appSelectionError(
            APP_SELECTION_ERROR_CODES.APP_IDENTIFIER_AMBIGUOUS,
            `Multiple Apps match '${app}'. Try the URN form to disambiguate:\n${candidatesText}`,
          );
        }
        case 'unavailable': {
          return appSelectionError(
            APP_SELECTION_ERROR_CODES.APP_UNAVAILABLE,
            `App '${app}' is no longer available (${r.reason}). Ask the App owner to reinstall, or pick another with amalit_list_apps.`,
          );
        }
        case 'not-member': {
          return appSelectionError(
            APP_SELECTION_ERROR_CODES.APP_NOT_FOUND,
            `No accessible App matches '${app}'. Use amalit_list_apps to see what's available.`,
          );
        }
        case 'not-found': {
          return appSelectionError(
            APP_SELECTION_ERROR_CODES.APP_NOT_FOUND,
            `No accessible App matches '${app}'. Use amalit_list_apps to see what's available.`,
          );
        }
      }
    },
  );

  // ── amalit_set_active_org (spec 049 Phase 1, D-2026-09-13-003) ──────────────

  server.tool(
    'amalit_set_active_org',
    'Set — or with clear:true, drop — the active ORGANIZATION for this client (spec 049 / D-2026-09-13-003): the tenancy an org-scoped read runs against (the cor:api:100 org view), persisted per client instance like amalit_set_active_app. You need it only when you belong to SEVERAL organizations and neither the call nor an org-owned active App names one; the resolution ladder is: an org named in the call › the active App\'s organization when that App is org-owned (a personal App has none) › this selection › your single membership › no membership at all ⇒ your own user-owned memories. With two or more memberships and none of those, org-scoped reads refuse with ORG_REQUIRED and list your memberships. Selecting an organization is not a search scope and attaches nothing: the org picks the tenancy, a scope (spec 049 Phase 3) picks the view. AppKey callers carry their org in the credential and cannot use this. amalit_server_info reports the currently resolved organization and which rung chose it — and, while yours is unresolved, lists your selectable organizations (#1372).',
    SHAPE_HADRON_SET_ACTIVE_ORG,
    async ({ org, clear }) => {
      if (auth.appId && !auth.userId) {
        return appSelectionError(
          APP_SELECTION_ERROR_CODES.ORG_NOT_FOUND,
          'AppKey callers carry their organization in the credential; amalit_set_active_org is not applicable.',
        );
      }
      if (!auth.userId) return refusalResult('Not authenticated.');
      // A support view sees into ONE org already and must not re-point itself
      // (belt and braces — /mcp rejects impersonation at session init).
      if (auth.impersonation) {
        return refusalResult('Not available in an impersonation session.');
      }
      const sid = getSessionId();

      if (!org) {
        if (clear) {
          setActiveOrgId(undefined);
          await saveActiveOrg(db, auth, clientKey, null);
          if (namedSessionId) { const notStored = await persistNamed({ selectedOrganizationId: null }); if (notStored) return notStored; }
          mcpLog('info', 'active_org_cleared', { userId: auth.userId, mcpSessionId: sid });
          const now = await currentActiveOrg();
          return textResult(
            `Active organization selection cleared. ` +
              (now.kind === 'org'
                ? `The ladder now resolves to ${await renderOrgLine(now.organizationId)} (via ${now.source}).`
                : now.kind === 'user-owned'
                  ? 'You belong to no organization, so org-scoped reads use your own user-owned memories.'
                  : `You belong to ${now.memberOrgIds.length} organizations and none is selected, so the scope ladder will refuse org-scoped reads with org_required until one is named or selected:\n${await renderMemberOrgs(now.memberOrgIds)}`),
          );
        }
        return appSelectionError(
          APP_SELECTION_ERROR_CODES.ORG_NOT_FOUND,
          'Pass org (an organization URN or id you are a member of), or clear: true.',
        );
      }

      // Resolve the ref, then gate on CURRENT membership through the shared
      // ladder — the same predicate the org-scoped queries use, so a caller can
      // select exactly the orgs those queries would admit. A nonexistent org and
      // a foreign one answer identically: no existence disclosure.
      let namedOrgId: string | null = null;
      try {
        ({ id: namedOrgId } = await resolveOrgRef(db, org));
      } catch (e) {
        // #6213: the four reference failures (isOrgRefResolutionFailure) read as
        // org_not_found, the ambiguous legacy alias and a parser-refused ref
        // included: surfacing the alias told any caller that two organizations
        // carry it. A database fault still surfaces (Copilot on PR #1158).
        if (!isOrgRefResolutionFailure(e)) throw e;
        namedOrgId = null;
      }
      const r = namedOrgId
        ? await currentActiveOrg(namedOrgId)
        : ({ kind: 'required', reason: 'named_not_member', memberOrgIds: [] } as const);
      if (r.kind !== 'org') {
        mcpLog('warn', 'active_org_not_member', { userId: auth.userId, mcpSessionId: sid, submitted: org });
        const members = await getMemberOrgIds(db, auth.userId);
        return appSelectionError(
          APP_SELECTION_ERROR_CODES.ORG_NOT_FOUND,
          `No organization you are a member of matches '${org}'. Your memberships:\n${await renderMemberOrgs(members)}`,
        );
      }

      setActiveOrgId(r.organizationId);
      await saveActiveOrg(db, auth, clientKey, r.organizationId);
      if (namedSessionId) { const notStored = await persistNamed({ selectedOrganizationId: r.organizationId }); if (notStored) return notStored; }
      mcpLog('info', 'active_org_set', { userId: auth.userId, mcpSessionId: sid, organizationId: r.organizationId });

      // Say when the selection is NOT what decides — an org-owned active App
      // outranks it, and a caller who just selected B while App-pinned to A
      // would otherwise read A's results as B's.
      const effective = await currentActiveOrg();
      const outranked =
        effective.kind === 'org' && effective.organizationId !== r.organizationId
          ? ` Note: your active App is owned by ${await renderOrgLine(effective.organizationId)}, which outranks this selection while it is active — the ladder resolves to that organization until you switch or clear the App.`
          : '';
      return textResult(
        `Active organization set to ${await renderOrgLine(r.organizationId)}${requestOnlyNote ? ' for this request.' : namedSessionId ? ' and stored on your named session.' : ' and stored for this client.'} It is the ladder's third rung: a call that names an organization, or an org-owned active App, outranks it. amalit_server_info reports what currently resolves; the scope ladder (spec 049 Phase 3) is the read surface that consumes it.${outranked}${requestOnlyNote}`,
      );
    },
  );

  /** `<urn> (<name>)` for one org, for receipts. */
  async function renderOrgLine(orgId: string): Promise<string> {
    const o = await db.organization.findUnique({ where: { id: orgId }, select: { urn: true, name: true } });
    return o ? `**${safeEmitEntityUrnV2('org', o.urn)}** (${o.name})` : orgId;
  }
}

export function registerActiveScopeTool(
  server: McpServer,
  deps: SelectionBase & {
    scopeCtx: () => Context;
    mcpSearchScope: (scopeArg: string | undefined, hasExplicitSelector: boolean) => Promise<SearchScopeResolution | null>;
    setActiveScopeId: (id: string | undefined) => void;
  },
): void {
  const { auth, getSessionId, namedSessionId, clientKey, requestOnlyNote, persistNamed, scopeCtx, mcpSearchScope, setActiveScopeId } = deps;
  // ── amalit_set_active_scope (spec 049 Phase 3, D-2026-09-13-002) ────────────

  server.tool(
    'amalit_set_active_scope',
    'Set — or with clear:true, drop — the ACTIVE SCOPE for this client (spec 049): the named search scope amalit_find_nodes / amalit_search run under when the call names no scope and no memory. Rung 2 of the ladder: a scope named in the call › this › the active App (`app`, its attached memories) › the active organization (`global`) › your user-owned memories. Persisted per client instance like amalit_set_active_app and re-authorized on restore. A scope never grants: results are its memories ∩ what you may read, and every result says which scope it ran under.',
    SHAPE_HADRON_SET_ACTIVE_SCOPE,
    async ({ scope, clear }) => {
      if (!auth.userId) return refusalResult('Not authenticated — an App key\'s scope is its App.');
      if (auth.impersonation) return refusalResult('Not available in an impersonation session.');
      const ctx = scopeCtx();
      if (!scope) {
        if (!clear) return refusalResult('[bad_user_input] Pass scope (an id or a name), or clear: true.');
        setActiveScopeId(undefined);
        await saveActiveScope(db, auth, clientKey, null);
        if (namedSessionId) { const notStored = await persistNamed({ selectedScopeId: null }); if (notStored) return notStored; }
        const now = await mcpSearchScope(undefined, false).catch(() => null);
        return textResult(`Active scope cleared.${now ? ` Searches now run under: ${scopeNoteLine(now)}` : ''}`);
      }
      let row = await db.scope.findFirst({ where: { id: scope.trim(), deletedAt: null } });
      if (!row && auth.appId) {
        const r = await resolveScopeByNameInApp(ctx, scope.trim(), auth.appId);
        if (r.ambiguousAmong.length) {
          return refusalResult(`[scope_name_ambiguous] "${scope}" is owned by ${r.ambiguousAmong.length} Agents installed in this App; pass an id: ${r.ambiguousAmong.map((s) => s.id).join(', ')}.`);
        }
        row = r.winner;
      }
      if (!row || !(await canReadScope(ctx, row))) {
        return refusalResult(`[not_found] No readable scope matches${auth.appId ? '' : ' — a bare name needs an active App; pass the scope id or select an App first'}. See amalit_list_scopes.`);
      }
      setActiveScopeId(row.id);
      await saveActiveScope(db, auth, clientKey, row.id);
      if (namedSessionId) { const notStored = await persistNamed({ selectedScopeId: row.id }); if (notStored) return notStored; }
      mcpLog('info', 'active_scope_set', { userId: auth.userId, mcpSessionId: getSessionId(), scopeId: row.id });
      const now = await mcpSearchScope(undefined, false);
      return textResult(`Active scope set to "${row.name}" (id ${row.id})${requestOnlyNote ? ' for this request.' : namedSessionId ? ' and stored on your named session.' : ' and stored for this client.'}${now ? `\n${scopeNoteLine(now)}` : ''}${requestOnlyNote}`);
    },
  );
}

export function registerWhoamiTool(
  server: McpServer,
  deps: SelectionBase & {
    getActiveMemoryUrn: () => string | undefined;
    scopeCtx: () => Context;
  },
): void {
  const { auth, getActiveMemoryUrn, scopeCtx } = deps;
  // ── amalit_whoami ─────────────────────────────────────────────────────────────

  server.tool(
    'amalit_whoami',
    'Answer "what am I driving right now?" — your own OPEN sessions. Optional app and workerRef filters narrow the complete authorized set before paging; omit both for the existing view. Every successful answer opens with an `active memory:` line naming the memory selected on this connection, or `none` when none is set or it is no longer readable (#2515); a `signed in as:` line follows it naming you: your @handle and the orgs you belong to, or, for an App-key caller, its own App (#4290); the active-memory line describes the connection, not any session row, and is not a guarantee of where a write lands. Each session shows its App, when it started, and the worker it is bound to IF it is bound (#1016). Not every row is a worker session: one bound to an Agent alone names the Agent (#7430), and a plain session says "working as: nobody". A bound row was started by amalit_start_session or by the CLI, and its id passed as `session` on a core write (or sent in the X-Amalit-Session header) attributes that write to the worker or the Agent. For a BOUND row, its session id is the only handle that makes the work attributable, and nothing on the wire carries it, so a host that loses it to a context compaction loses attribution with it: come here for the id. Do NOT read a successful call as evidence your binding is alive: amalit_end_session is idempotent, so neither a live nor a dead binding makes this call fail. Call this whenever you are unsure which session you are driving, or after any context loss. With includeEnded this list also returns bound rows marked [ENDED]. Read-only, and scoped to sessions you started.',
    SHAPE_HADRON_WHOAMI,
    async ({ limit, includeEnded, app, workerRef }) => {
      // Scoped by IDENTITY, deliberately narrower than the GraphQL `sessions`
      // query's `sessionScopeFilter` — which also admits any org member, and so
      // answers "sessions I may READ" rather than "sessions I am DRIVING". The
      // question here is the latter, and the answer must not turn into a roster
      // of colleagues' activity. Two principal shapes have an honest answer:
      //
      //   - a USER caller owns the sessions attributed to them (`userId`), which
      //     is the same self branch sessionScopeFilter and amalit_end_session's
      //     write gate use; and
      //   - a PURE App-key caller (no userId) owns its App's sessions — again
      //     exactly what amalit_end_session already lets it end.
      //
      // A hybrid user+App-selection principal is judged on the USER, never the
      // selection: an active-App choice must not turn co-members' sessions into
      // "mine" (the #932 Codex P1 rule that amalit_end_session encodes).
      //
      // Impersonation is a read-only support view of someone else's work, so
      // "what am I driving" has no meaning there — and answering with the
      // target's sessions would hand a support session the ids needed to post
      // as their workers. Refused outright. Belt and braces: /mcp already
      // rejects an impersonation JWT at session init, so this is unreachable
      // today — it is here so the identity scoping stays self-sufficient rather
      // than depending on a gate two layers up (the #876 sweep's lesson:
      // ctx.userId = target fails OPEN against identity-keyed predicates, and
      // `{ userId: auth.userId }` below is exactly such a predicate).
      if (auth.impersonation) {
        return textResult(
          'Not available in an impersonation session — this answers what YOU are driving, and a support view drives nothing.',
        );
      }
      const scope = auth.userId
        ? { userId: auth.userId }
        : auth.appId
          ? { appId: auth.appId, userId: null }
          : null;
      if (!scope) return refusalResult('Not authenticated — no sessions to report.');

      // createTestableMcpServer bypasses zod — normalize defensively (a NaN
      // would reach Prisma's `take` as a raw driver error rather than a clamp).
      const take = Math.max(1, Math.min(typeof limit === 'number' && Number.isFinite(limit) ? limit : 10, 50));
      // #1133 — the count runs under the IDENTICAL where as the rows (one
      // object, used by both queries), so the truncation disclosure cannot
      // leak a session count the caller may not read: whatever scopes the
      // rows scopes the total, by construction rather than by re-statement.
      const authorizedWhere = {
        AND: [scope, boundSessionPrivacyFilter(auth)],
        deletedAt: null,
        // "Open" is `endedAt IS NULL` — the ONE active predicate the platform
        // uses everywhere (#930: the reaper stamps endedAt AND autoExpiredAt
        // together precisely so this stays a single test).
        ...(includeEnded ? {} : { endedAt: null }),
      };
      // Both reads share ONE repeatable-read snapshot (Codex P2 + Copilot on
      // the first head): as independent READ COMMITTED statements they could
      // straddle a concurrent amalit_start_session — count sees 10, the insert
      // lands, findMany then returns a DIFFERENT 10 that quietly drops the
      // oldest while total === length reports "not truncated". That is the
      // absence-as-reaped ambiguity this tool exists to kill, reopened in a
      // race window; one snapshot closes it.
      const [sessions, total, selectionProblem] = await db.$transaction(
        async (tx) => {
          const selection = await whoamiSessionFilter(tx, authorizedWhere, { app, workerRef });
          if (selection.kind !== 'matched') return [[], 0, selection.kind] as const;
          const where = selection.where;
          const rows = await tx.session.findMany({
            where,
            orderBy: { startedAt: 'desc' },
            take,
            select: {
              id: true, startedAt: true, endedAt: true, endReason: true, type: true, plan: true,
              appId: true, workerId: true, agent: { select: { id: true, name: true, urn: true } },
              // #1617: the liveness inputs, so each open row can say whether it
              // is live and when it lapses — before a post is refused, not after.
              updatedAt: true, autoExpiredAt: true, handle: true, expiresAt: true,
            },
          });
          const count = await tx.session.count({ where });
          return [rows, count, null] as const;
        },
        { isolationLevel: 'RepeatableRead' },
      );
      if (selectionProblem === 'ambiguous') {
        return { ...textResult('[ambiguous_ref] More than one match among your sessions. Specify an App or use an exact App/Worker ID or URN.'), isError: true as const };
      }
      // #2515 — this connection's active-memory selection, re-authorized now
      // through the same read gate amalit_set_active_memory uses. Read-only: a
      // gone or unreadable selection answers `none` and is neither cleared nor
      // replaced. A genuine infrastructure error propagates as a tool failure.
      const activeMemoryUrn = getActiveMemoryUrn();
      const activeMemoryLine = await (async () => {
        const mem = activeMemoryUrn ? await resolveVisibleMemoryByUrn(auth, activeMemoryUrn, 'read') : null;
        if (!mem) return 'active memory: none\n';
        const named = await db.memory.findUnique({ where: { id: mem.id }, select: { name: true } });
        return `active memory: ${safeEmitEntityUrnV2('memory', mem.urn)}${named?.name ? ` (${oneLineText(named.name)})` : ''}\n`;
      })();
      // #4290 — who this connection is signed in as, on the line AFTER the
      // `active memory:` line (cor:api:020:01 pins that one first). Only the
      // caller's OWN identity: a user's handle and live orgs (the same live
      // membership predicate the org-scoped queries use), or a pure App-key
      // caller's own App. Email is deliberately left out (personal data in an
      // answer an agent may log). Refusals returned above name no one.
      const principalLine = await (async () => {
        // An App-key credential is the App's, whatever else the context carries: it never prints a person's identity.
        if (auth.userId && !auth.appKeyId) {
          const [u, orgIds] = await Promise.all([
            db.user.findUnique({ where: { id: auth.userId }, select: { handle: true } }),
            getMemberOrgIds(db, auth.userId),
          ]);
          if (!u) return '';
          const orgWhere = { id: { in: orgIds }, deletedAt: null };
          const [orgs, orgTotal] = orgIds.length
            ? await Promise.all([
                db.organization.findMany({ where: orgWhere, select: { urn: true, name: true }, orderBy: [{ urn: 'asc' }], take: 50 }),
                db.organization.count({ where: orgWhere }),
              ])
            : [[], 0];
          const more = orgTotal > orgs.length ? ` … and ${orgTotal - orgs.length} more not shown` : '';
          return `signed in as: @${u.handle}${orgs.length ? ` — orgs: ${orgs.map((o) => `${safeEmitEntityUrnV2('org', o.urn)} (${oneLineText(o.name)})`).join(', ')}${more}` : ' — no orgs'}\n`;
        }
        if (auth.appId) {
          const a = await db.app.findUnique({ where: { id: auth.appId }, select: { urn: true, name: true } });
          return a ? `signed in as: App ${safeEmitEntityUrnV2('app', a.urn)} (${oneLineText(a.name)}) via App Key\n` : '';
        }
        return '';
      })();
      const headerLines = activeMemoryLine + principalLine;
      if (sessions.length === 0 && (app !== undefined || workerRef !== undefined)) {
        return textResult(`${headerLines}No matching session.`);
      }
      if (sessions.length === 0) {
        return textResult(
          headerLines +
          (includeEnded
            ? 'You have no sessions. Start one with amalit_start_session(description: "<task>"); add agent to work as an Agent, or workerRef to work as a named worker.'
            : 'You have no open sessions. Start one with amalit_start_session(description: "<task>"); add agent to work as an Agent, or workerRef to work as a named worker. Pass includeEnded to see recent ended ones.'),
        );
      }

      // Resolve each distinct worker and App ONCE — a caller with several open
      // sessions on one App would otherwise repeat identical lookups.
      const workerRows = new Map(
        (
          await db.worker.findMany({
            where: { id: { in: [...new Set(sessions.map((s) => s.workerId).filter((w): w is string => !!w))] } },
            select: { id: true, name: true, slug: true, role: true, appId: true },
          })
        ).map((w) => [w.id, w]),
      );
      const appRows = new Map(
        (
          await db.app.findMany({
            where: { id: { in: [...new Set(sessions.map((s) => s.appId).filter((a): a is string => !!a))] } },
            select: { id: true, name: true, urn: true },
          })
        ).map((a) => [a.id, a]),
      );

      // Spec 049 Phase 6: the register per BOUND row, rendered through the one
      // composition point and evaluated for this caller — what each worker
      // session may read and post, and where the Channels stand.
      const registerBlocks = new Map<string, string>();
      for (const workerId of new Set(sessions.map((s) => s.workerId).filter((w): w is string => !!w))) {
        // #1620: the same composer names the bound worker's own working memory. Looked up on its own, so a failed lookup
        // drops only this line (undefined omits it) and a failed register drops only the register.
        let workingMemory: string | null | undefined;
        try {
          const memoryRow = await db.worker.findUnique({ where: { id: workerId }, select: { memory: { select: { urn: true } } } });
          workingMemory = memoryRow?.memory ? safeEntityUrnV2('memory', memoryRow.memory.urn) : null;
        } catch {
          workingMemory = undefined;
        }
        let view: Awaited<ReturnType<typeof resolveRegister>> | null = null;
        try {
          view = await resolveRegister(db, { attendee: { workerId }, actor: scopeCtx() });
        } catch {
          // A register that cannot be rendered never fails the identity read.
        }
        const block = renderDerivedBlocks(view, { workingMemory });
        if (block) registerBlocks.set(workerId, block);
      }

      // #1617 — liveness was invisible until a post was refused. Same
      // derivation as the post and bind gates (`sessionLapsesAt`, which
      // `isSessionLive` is defined by), so what this shows is what they enforce.
      const nowForLiveness = new Date();
      const lastEventForLiveness = await loadLastEventBySession(
        db as never,
        sessions.filter((s) => !s.endedAt).map((s) => s.id),
      );

      const lines = sessions.map((s) => {
        const worker = s.workerId ? workerRows.get(s.workerId) : null;
        const app = s.appId ? appRows.get(s.appId) : null;
        let urn: string | null = null;
        if (worker && app) {
          try {
            urn = composeWorkerUrn(normalizeUrnForLookup(app.urn), worker.slug);
          } catch {
            // An App URN the fixed arity can't take degrades to no URN rather
            // than failing the whole read (the Worker.urn field resolver's rule).
            urn = null;
          }
        }
        // #1026 — from the URN just composed, so this row's link and its
        // identifier cannot disagree.
        const url = workerPortalUrl(urn);
        return (
          `- session ${s.id}${s.endedAt ? ' [ENDED]' : ''}${s.workerId ? ' (worker session id; pass as `session` on a write to attribute it)' : s.agent ? ' (agent session id; pass as `session` on a write to attribute it)' : ' (session id)'}\n` +
          (s.endedAt ? `    ended: ${s.endedAt.toISOString()} · end reason: ${sessionEndReason(s)}\n` : '') +
          // #5857: the server-minted handle that names this session on a sessionless connection (open sessions only).
          (!s.endedAt && s.handle ? `    handle: ${s.handle} (the id or this handle names the session in \`session\`)\n` : '') +
          // The un-bound case is the one worth calling out: it is the shape in
          // which a team-chat post silently lands under the human's name.
          (worker
            ? `    working as: ${oneLineText(worker.name ?? urn ?? worker.id)}${worker.role ? ` (${oneLineText(worker.role)})` : ''} (worker id: ${worker.id})${urn ? `\n    ${urn}` : ''}${url ? `\n    URL: ${url}` : ''}\n`
            : s.agent
              ? `    working as: Agent ${oneLineText(s.agent.name)}, with no worker (agent id: ${s.agent.id})\n    ${safeEntityUrnV2('agent', s.agent.urn)}\n`
              : '    working as: nobody — this session is NOT bound to a worker, so anything it posts is attributed to you, not a teammate.\n') +
          (app ? `    app: ${oneLineText(app.name)}\n` : '') +
          `    started: ${s.startedAt.toISOString()}${s.type ? ` · ${s.type}` : ''}` +
          (s.endedAt ? '' : `\n    ${renderSessionLiveness(sessionLapsesAt(s, lastEventForLiveness.get(s.id)), nowForLiveness, s.expiresAt)}`) +
          (s.plan ? `\n    plan: ${collapseLineBreaks(s.plan)}` : '') +
          (s.workerId && registerBlocks.has(s.workerId)
            ? `\n${registerBlocks.get(s.workerId)!.split('\n').map((l) => `    ${l}`).join('\n')}`
            : '')
        );
      });

      // #1133 — absence from this list must never be readable as "the session
      // is gone" (tasks:end-worker-session reads it as "reaped", and a reaped
      // session writes no handoff). When the list truncated, say so, and give
      // recovery guidance that is TRUE: `limit` retrieves everything only
      // while the total fits under its 50 cap — beyond that, say older rows
      // exist instead of promising a call that cannot return them.
      const truncated = total > sessions.length;
      const header = truncated
        ? total <= 50
          ? `${sessions.length} session(s) — TRUNCATED, showing the newest ${sessions.length} of ${total}; pass limit: ${total} to see them all:\n`
          : `${sessions.length} session(s) — TRUNCATED, showing the newest ${sessions.length} of ${total}; limit caps at 50, so ${total - 50} older session(s) lie beyond any single call:\n`
        : `${sessions.length} session(s):\n`;

      return textResult(
        `${headerLines}${header}${lines.join('\n')}\n\n` +
          // #1034: "session id" stays GENERAL here, because this list includes
          // unbound sessions whose own row says "working as: nobody" — calling
          // every id a worker session id would contradict the line above it and
          // invite a reader to infer a binding that does not exist. The
          // worker-session fact below is scoped to the rows it is true of.
          // #1034: every clause here is scoped to the rows it is TRUE of. This
          // list deliberately includes unbound sessions, and team chat REFUSES
          // one (SESSION_NOT_WORKER_BOUND) — so unconditional "post as the
          // worker" advice contradicts the "working as: nobody" row directly
          // above it, and promises a call that cannot succeed.
          'Pass a row that is BOUND and still OPEN as `session` on a core write to attribute it to that worker or Agent; ' +
          'an unbound row attributes nothing and an [ENDED] one is refused when passed as the `session` argument ' +
          '(an ended id in the X-Amalit-Session header is not refused: the write succeeds and is attributed to nobody). Any session id works for ' +
          'amalit_end_session. Re-fetch a worker\'s boot briefing with `amalit team worker get <name>`. ' +
          'A row with a worker id is a worker session. One created by amalit_start_session has no hard expiry and ' +
          'stays open until amalit_end_session, no matter what happened to the chat session that started ' +
          'it. A session created elsewhere with a non-null hard expiry can also be ended by the reaper ' +
          'when that deadline passes. While open and recently active ' +
          'inside its idle window, it reads LIVE and adds the WORKER_TAKEN bind block. After the idle ' +
          'window, that session block falls away; any human HOLD remains independent until explicit release.',
      );
    },
  );
}
