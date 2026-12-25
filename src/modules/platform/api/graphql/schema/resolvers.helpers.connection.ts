/**
 * Resolver helpers for an organization's mailbox and calendar connections.
 *
 * Moved verbatim out of `core/api/graphql/schema/resolvers.helpers.ts` (#6153): no file of `auth`, `core` or `shared` uses
 * them, and connections are `platform`'s.
 */
import { GraphQLError } from 'graphql';
import type { Context, ContextBase } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { scopeForOperation } from '../../../lib/emailOperationScopes.js';
import { runEmailOperation, type ToolCalendarEvent, type ToolDriveFile } from '../../../lib/emailClient.js';
import { requireOrgRole } from '../../../lib/auth/appParticipantRead.js';

/**
 * `requireEmailConnection`'s answer for a missing, deleted or malformed connection id. On the wire it is byte-identical
 * to the gate's denial (`authorizationDenied()`: `Forbidden`, typed `FORBIDDEN`), so absence and another user's
 * connection answer alike and the gate is no existence oracle (#2782, ruling A in team chat #55219, as
 * hadron-internal#18 ruled for `testExchangeConnection`). It used to be a plain `Error`, which the formatter redacts to
 * INTERNAL_SERVER_ERROR (cor:api:260:01). A caller that must still tell absence from denial matches the class.
 */
export class ConnectionNotFoundError extends GraphQLError {
  constructor() {
    super('Forbidden', { extensions: { code: 'FORBIDDEN' } });
    this.name = 'ConnectionNotFoundError';
  }
}

/**
 * Load an email connection and enforce the shared access gate for a MAIL/
 * CALENDAR OPERATION. The ONE place connection-operation authorization lives —
 * never hand-roll a per-resolver connection gate. Connection MANAGEMENT (list,
 * delete) keeps its org-ADMIN gates; those are administration, not operations.
 *
 * Two principal contexts (#396 owner-only + spec-042 Track B / #593 delegation):
 *
 * - **Interactive owner** (`ctx.appId` absent, `ctx.userId === owner`) → allowed
 *   for every operation. This is the only allow-all path.
 * - **App / headless-run context** (`ctx.appId` set) → FAIL-CLOSED: requires a
 *   live `ConnectionGrant` to this App (`ctx.appId`) whose scopes cover the
 *   operation, **even when the run is on-behalf-of the owner**. The scope table
 *   is authoritative in every autonomous context, so the mailbox stays
 *   scope-bounded regardless of `run.userId` provenance (Option B, Holger
 *   2026-07-09). An operation with no scope mapping is owner-only (a grantee can
 *   never satisfy it).
 * - Everyone else (non-owner user, App with no covering grant) → Forbidden.
 *
 * Grantee is the App install (`granteeAppId`), never the Agent — one Agent in
 * two Apps/orgs is two trust contexts. Cross-org delegation is intended: the
 * grant row is the sole authority, so NO same-org check is added here.
 */
export async function requireEmailConnection(
  ctx: ContextBase,
  connectionRef: string,
  operation: string,
): Promise<{
  id: string;
  provider: string;
  toolConnectionId: string;
  organizationId: string;
  userId: string;
  mailboxEmail: string;
}> {
  // #876 (HIGH): an ExchangeConnection is ALWAYS identity-scoped — a mailbox,
  // calendar, or Drive belonging to one person. The interactive-owner branch
  // below authorizes on `ctx.userId === connection.userId`, and its own
  // comment records the intended boundary: "org admins included → denied".
  // Under impersonation ctx.userId IS the owner, which would inverted that
  // denial into permission across eleven read surfaces (exchangeMessages,
  // exchangeFolders, calendars, calendarEvents, calendarEvent,
  // calendarSchedule, driveFiles, driveFile, driveFileExport, and the two Page siblings that read through the same gate,
  // exchangeFoldersPage and calendarsPage; #8411) — an org admin
  // reading an employee's private mail, calendar, and Drive exports. A
  // blanket deny is correct: no impersonated operation on this surface is
  // in-scope, so there is no per-operation carve-out to make.
  if (ctx.impersonation) throw authorizationDenied();
  // findFirst (not findUnique) so deletedAt filters in the query — the
  // revoked-membership pattern (PR #475). The `select` is load-bearing: it
  // keeps the legacy encrypted-token column out of the returned object, so
  // the declared type IS the runtime shape and no caller can accidentally
  // serialize a secret (AGENTS.md authorization invariants: sanitized
  // projection, never the raw row).
  const connection = await ctx.db.exchangeConnection.findFirst({
    where: { id: connectionRef, deletedAt: null },
    select: {
      id: true,
      provider: true,
      toolConnectionId: true,
      organizationId: true,
      userId: true,
      mailboxEmail: true,
    },
  });
  // Soft-deleted / non-existent connections fail first (before any auth
  // branch) so absence and denial stay indistinguishable.
  if (!connection) throw new ConnectionNotFoundError();

  if (ctx.appId) {
    // App / headless-run context — a covering grant is mandatory (fail-closed),
    // even for an on-behalf-of-owner run. Unmapped operation ⇒ owner-only ⇒ deny.
    const scope = scopeForOperation(operation);
    if (!scope) throw authorizationDenied();
    const grant = await ctx.db.connectionGrant.findFirst({
      where: {
        connectionId: connection.id,
        granteeAppId: ctx.appId,
        deletedAt: null,
        // The grantee App must still be a live install. App-key auth rejects a
        // DELETED App but NOT an uninstalled one, so an old key for a
        // soft-uninstalled App would otherwise keep authorizing via a live grant
        // — uninstalling must drop delegated authority (PR-599 review, Codex).
        granteeApp: { deletedAt: null, uninstalledAt: null },
        scopes: { has: scope },
        // Enforce expiry in the query (TOCTOU-safe). The OR is mandatory — a
        // bare `gt` would silently drop perpetual (null-expiry) grants.
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { id: true },
    });
    if (!grant) throw authorizationDenied();
  } else if (!ctx.userId || ctx.userId !== connection.userId) {
    // Pure user principal that isn't the owner (org admins included) → denied.
    throw authorizationDenied();
  }
  // else: interactive owner (no appId, userId === owner) — allowed for all ops.

  if (!connection.toolConnectionId) {
    throw new GraphQLError(
      'This mailbox connection has not been migrated to the email tool yet — reconnect the mailbox or run the token transfer.',
      { extensions: { code: 'EMAIL_CONNECTION_NOT_MIGRATED' } },
    );
  }
  return { ...connection, toolConnectionId: connection.toolConnectionId };
}

/**
 * An org's live exchange connections, for whoever may manage them: org ADMIN or
 * OWNER, or a platform admin, under `requireOrgRole` (impersonation included).
 * The ONE list predicate: `Query.exchangeConnections` refuses with its
 * FORBIDDEN, and `Organization.exchangeConnections` masks that refusal to `[]`
 * (hadron-internal#18), so the two surfaces always admit the same callers and
 * return the same rows in the same order.
 */
export async function listOrgExchangeConnections(ctx: Context, orgId: string) {
  const scope = await orgExchangeConnectionScope(ctx, orgId);
  return ctx.db.exchangeConnection.findMany(scope);
}

/**
 * The admission and the row scope of `listOrgExchangeConnections`, built once so
 * the list and `Query.exchangeConnectionsPage` (#2213) can never disagree about
 * who sees which rows. Refuses before returning a scope, so a count or a page
 * built from it is never read for a denied caller.
 */
export async function orgExchangeConnectionScope(ctx: Context, orgId: string) {
  await requireOrgRole(ctx, orgId, 'ADMIN');
  return {
    where: { organizationId: orgId, deletedAt: null },
    // The id tiebreak makes rows created in the same millisecond come back in
    // one order on every read, so the two surfaces agree row for row.
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  };
}

/**
 * Map a tool CalendarEvent (lowercase response vocabulary on the wire) to
 * the GraphQL shape (CalendarEventResponse enum values are uppercase). The
 * ONE mapper both the query and mutation resolvers use, so the wire→schema
 * translation cannot drift between the two surfaces.
 */
export function mapToolCalendarEvent(e: ToolCalendarEvent) {
  return {
    ...e,
    attendees: e.attendees.map((a) => ({ ...a, response: a.response.toUpperCase() })),
    myResponse: e.myResponse ? e.myResponse.toUpperCase() : null,
  };
}

/**
 * The one way a resolver runs a mail operation: owner-only gate, then the
 * spec-002 operation on the provider tool with the TOOL's connection id (a
 * copy-paste that passed core's row id instead would 404 only in prod —
 * tests mock the client). Extra input fields (messageId, bodyHtml,
 * idempotencyKey, …) merge over the routed connectionId.
 */
export async function runOwnedEmailOperation<T = Record<string, unknown>>(
  ctx: Context,
  connectionRef: string,
  operation: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  const connection = await requireEmailConnection(ctx, connectionRef, operation);
  // connectionId is set AFTER the spread so no input field can override the
  // routed tool connection id (PR-573 Copilot review).
  return runEmailOperation<T>(connection.provider, operation, {
    ...input,
    connectionId: connection.toolConnectionId,
  });
}

/**
 * Map a tool DriveFile (lowercase kind vocabulary on the wire) to the
 * GraphQL shape (DriveFileKind enum values are uppercase). The ONE mapper
 * every drive surface uses — the calendar-event mapper's sibling (#749).
 */
export function mapToolDriveFile(f: ToolDriveFile) {
  return { ...f, kind: f.kind.toUpperCase() };
}
