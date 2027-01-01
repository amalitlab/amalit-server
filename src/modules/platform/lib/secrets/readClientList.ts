/** #3998: client metadata is grant-derived; sealed attribution never authorizes a current person. */
import { Prisma } from '../../../../generated/prisma/index.js';
import type { Context, ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { pageArgs, pageEnvelope } from '../../../../shared/api/graphql/pageBounds.js';
import { boundWorkerId } from '../../../../shared/lib/boundWorker.js';
import { currentActor } from '../../../../shared/lib/requestActor.js';
import { isRunPrincipal } from '../../../auth/lib/auth/runPrincipal.js';
import { grantLiveSql, GRANT_DB_NOW } from '../grants/live.js';
import { appsManaged, liveAppSql } from './access.js';
import { deadGrantState } from './readClientReveal.js';
import { secretRevealUrl } from '../../../auth/lib/signing/ceremonyUrl.js';

type Args = { limit?: number | null; offset?: number | null; activeOnly?: boolean };

/**
 * #9421 item 5: a caller that can NEVER be a person (no user, an App key, impersonation, a run principal). The one predicate for
 * `currentPerson` and for the early empty answer of `mySecretReadClients` and its page, so a redaction path cannot drift between them.
 */
export function neverAPerson(ctx: ContextBase): boolean {
  return !ctx.userId || !!ctx.appKeyId || !!ctx.impersonation || isRunPrincipal(ctx);
}

/** A user id in an authenticated context does not turn an App key or an erased account into a person. */
async function currentPerson(ctx: ContextBase): Promise<string | null> {
  if (neverAPerson(ctx)) return null;
  return (await ctx.db.user.findFirst({ where: { id: ctx.userId, deletedAt: null }, select: { id: true } }))?.id ?? null;
}

/**
 * The state of a client that has no stored end: null while live, else the grant's own cause (revoked, pending, spent, expired,
 * not started), the same order the reveal door answers in. ISSUER_GONE names only a grant nothing else has ended.
 */
function endStateOf(r: Parameters<typeof deadGrantState>[0] & { live: boolean; now: Date; issuerUserId: string | null }): string | null {
  if (r.live) return null;
  const state = deadGrantState(r, r.now);
  return state === 'ENDED' && r.issuerUserId === null ? 'ISSUER_GONE' : state;
}

/**
 * #4545 (hrn:node:hadronmemory.com:specs:cor:sec:060:02): the reveal page link goes only to the person holder, in their own
 * session. The holder test is the reveal page's own (`revealAs`): the grant's userId is that person, with no worker and no agent.
 * `viewerPersonUserId` is the id of the person viewing in their own session; null means there is no eligible person viewer (a
 * worker session, or an agent-bound session: the link is for the person in their own session, Rook's §10 note on #4580). An App key, an impersonation, a run or an erased account never
 * gets this far (`currentPerson`), and a viewer who does not hold the client (an issuer, a manager) gets null, so the field
 * reaches nobody who could not already see the row.
 */
function revealUrlFor(r: { id: string; holderUserId: string | null; holderWorkerId: string | null; holderAgentId: string | null }, viewerPersonUserId: string | null): string | null {
  return viewerPersonUserId !== null && r.holderUserId === viewerPersonUserId && r.holderWorkerId === null && r.holderAgentId === null ? secretRevealUrl(r.id) : null;
}

/**
 * Who counts as a client's issuer NOW: the grant's issuer link, and for a grant not yet activated, which has no issuer, the
 * person who asked for it. Both links follow an account merge and are nulled by erasure; the client row's own issuer is sealed
 * history and is never read here. Counting the requester is BUILT AS, NOT RULED (#4567): cor:sec:060:01 speaks only of issuers.
 */
const currentIssuerSql = Prisma.sql`(CASE WHEN g.activated_at IS NULL THEN g.requested_by_user_id ELSE g.issuer_user_id END)`;

interface PageWindow { take: number; skip: number; activeOnly: boolean }
type ReadClientRow = {
  id: string; fullId: boolean; grantId: string; secretId: string; secretName: string; selfIssued: boolean; issuedToOwnWorker: boolean | null;
  endReason: string | null; createdAt: Date; startsAt: Date | null; expiresAt: Date | null; maxUses: number | null;
  useCount: number; activatedAt: Date | null; revokedAt: Date | null; holderDepartedAt: Date | null;
  issuerUserId: string | null; destroyOnEnd: boolean; live: boolean; now: Date;
  holderUserId: string | null; holderWorkerId: string | null; holderAgentId: string | null;
};

/**
 * One page per group of clients, by group, in ONE statement: each total is counted over the very rows its page is cut from,
 * and liveness is judged at one instant. Audience and liveness are SQL predicates, so they hold before anything is paged.
 * `from` adds what the audience needs to the tables c, g and a; `group` is the key a page belongs to. A group with no visible
 * client is absent. A take of zero is count-only.
 */
async function pages(ctx: ContextBase, { take, skip, activeOnly }: PageWindow, q: { from: Prisma.Sql; group: Prisma.Sql; audience: Prisma.Sql; fullId: Prisma.Sql }, viewerPersonUserId: string | null) {
  const live = Prisma.sql`(c.ended_at IS NULL AND g.issuer_user_id IS NOT NULL AND ${grantLiveSql('g', Prisma.sql`clock.now`)})`;
  const rows = await ctx.db.$queryRaw<Array<{ page: string; total: number } & (ReadClientRow | { id: null })>>(Prisma.sql`
    WITH clock AS MATERIALIZED (SELECT ${GRANT_DB_NOW} AS now),
    matched AS MATERIALIZED (
      SELECT c.id, ${q.group} AS page, ${q.fullId} AS full_id, ${live} AS live,
        row_number() OVER (PARTITION BY ${q.group} ORDER BY c.created_at DESC, c.id DESC) AS n
      FROM clock, secret_read_clients c JOIN grants g ON g.id = c.grant_id AND g.app_id = c.app_id JOIN apps a ON a.id = c.app_id ${q.from}
      WHERE ${liveAppSql('a')} AND ${q.audience} AND (${!activeOnly} OR ${live})),
    shown AS (
      SELECT m.page AS of_page, m.n, m.live, clock.now, m.full_id AS "fullId", c.id, c.grant_id AS "grantId", c.secret_id AS "secretId",
        c.secret_name AS "secretName", c.self_issued AS "selfIssued", c.issued_to_own_worker AS "issuedToOwnWorker",
        c.end_reason AS "endReason", c.created_at AS "createdAt", g.starts_at AS "startsAt", g.expires_at AS "expiresAt",
        g.max_uses AS "maxUses", g.use_count AS "useCount", g.activated_at AS "activatedAt", g.revoked_at AS "revokedAt",
        g.holder_departed_at AS "holderDepartedAt", ${currentIssuerSql} AS "issuerUserId",
        (g.action_values->>'auto-delete' = 'delete') AS "destroyOnEnd",
        g.user_id AS "holderUserId", g.worker_id AS "holderWorkerId", g.agent_id AS "holderAgentId"
      FROM clock, matched m JOIN secret_read_clients c ON c.id = m.id JOIN grants g ON g.id = c.grant_id
      WHERE m.n > ${skip} AND m.n <= ${skip + take})
    SELECT t.page, t.total, s.*
    FROM (SELECT page, count(*)::int AS total FROM matched GROUP BY page) t LEFT JOIN shown s ON s.of_page = t.page
    ORDER BY t.page, s.n`);
  const byPage = new Map<string, { total: number; items: ReturnType<typeof projectClient>[] }>();
  for (const r of rows) {
    const page = byPage.get(r.page) ?? { total: r.total, items: [] };
    if (r.id !== null) page.items.push(projectClient(r, viewerPersonUserId));
    byPage.set(r.page, page);
  }
  return byPage;
}

function projectClient(r: ReadClientRow, viewerPersonUserId: string | null) {
  return {
    clientId: r.fullId ? r.id : null, clientPrefix: r.id.slice(0, 8), grantId: r.grantId, secretId: r.secretId,
    secretName: r.secretName, selfIssued: r.selfIssued, issuedToOwnWorker: r.issuedToOwnWorker, createdAt: r.createdAt,
    startsAt: r.startsAt, expiresAt: r.expiresAt, maxReads: r.maxUses, readCount: r.useCount, destroyOnEnd: !!r.destroyOnEnd,
    endReason: r.endReason ?? endStateOf(r),
    revealUrl: r.fullId ? revealUrlFor(r, viewerPersonUserId) : null,
  };
}

/** Who is looking: the request's bound worker and agent, if any. Taken when the read is ASKED, never inside a batch's flush. */
export interface ReadClientViewer { workerId: string | null; agentId: string | null }
export function readClientViewer(): ReadClientViewer {
  return { workerId: boundWorkerId(), agentId: currentActor().agentId ?? null };
}

/** The person viewer the reveal link may go to: the caller in their own session, never a worker- or agent-bound one (#4545). */
function personViewer(userId: string, viewer: ReadClientViewer): string | null {
  return viewer.workerId || viewer.agentId ? null : userId;
}

/**
 * The caller's own clients, one page with its total: a bound worker sees its own holder rows; an unbound person sees current
 * issuer or person-holder rows. Both `mySecretReadClients` and `mySecretReadClientsPage` (#9341) read through this, so they
 * cannot differ in audience, liveness or order. The caller who can never be a person has an empty page, with no read.
 */
async function myClientsPage(ctx: Context, args: Args) {
  const viewer = readClientViewer();
  const userId = await currentPerson(ctx);
  const window = pageArgs(args);
  if (!userId) return pageEnvelope<ReturnType<typeof projectClient>>([], 0, window.skip);
  const audience = viewer.workerId ? Prisma.sql`g.worker_id = ${viewer.workerId}` : Prisma.sql`(${currentIssuerSql} = ${userId} OR g.user_id = ${userId})`;
  const found = await pages(ctx, { ...window, activeOnly: !!args.activeOnly },
    { from: Prisma.empty, group: Prisma.sql`'mine'::text`, audience, fullId: Prisma.sql`true` }, personViewer(userId, viewer));
  const page = found.get('mine');
  return pageEnvelope(page?.items ?? [], page?.total ?? 0, window.skip);
}

export async function myReadClients(ctx: Context, args: Args) {
  return (await myClientsPage(ctx, args)).items;
}

/** #9341: `myReadClients` with the real total; `activeOnly` is not offered on the page. */
export function myReadClientsPage(ctx: Context, args: Args) {
  return myClientsPage(ctx, args);
}

/** One `Secret.readClients` read: the App secret, the page asked for, and who asked. */
export interface ReadClientPageRequest extends PageWindow, ReadClientViewer { secretId: string; appId: string }

/**
 * `Secret.readClients` for every secret one request raised together (#4567): issuers see their rows; managers see all, with
 * full ids only for the current issuer or holder. The person and the managed Apps are read once, and each distinct window and
 * viewer is one statement, whatever the number of secrets. The manager flag is judged per App. Answers in the order asked.
 */
export async function readClientPages(ctx: ContextBase, requests: readonly ReadClientPageRequest[]) {
  const userId = await currentPerson(ctx);
  if (!userId) return requests.map(() => pageEnvelope<ReturnType<typeof projectClient>>([], 0, 0));
  const managed = await appsManaged(ctx, [...new Set(requests.map((r) => r.appId))]);
  const windowOf = (r: ReadClientPageRequest) => JSON.stringify([r.take, r.skip, r.activeOnly, r.workerId, r.agentId]);
  const windows = new Map<string, ReadClientPageRequest[]>();
  for (const r of requests) windows.set(windowOf(r), [...(windows.get(windowOf(r)) ?? []), r]);
  const found = new Map<string, Awaited<ReturnType<typeof pages>>>();
  for (const [key, asked] of windows) {
    const viewer = asked[0];
    const fullId = viewer.workerId ? Prisma.sql`(g.worker_id = ${viewer.workerId})` : Prisma.sql`(${currentIssuerSql} = ${userId} OR g.user_id = ${userId})`;
    // The App is joined too: a client's secret belongs to the client's App, and the index leads with the App.
    const from = Prisma.sql`JOIN unnest(${asked.map((r) => r.secretId)}::text[], ${asked.map((r) => r.appId)}::text[], ${asked.map((r) => managed.has(r.appId))}::boolean[])
      AS asked(secret_id, app_id, manager) ON asked.secret_id = c.secret_id AND asked.app_id = c.app_id`;
    found.set(key, await pages(ctx, viewer, { from, group: Prisma.sql`c.secret_id`, audience: Prisma.sql`(asked.manager OR ${currentIssuerSql} = ${userId})`, fullId }, personViewer(userId, viewer)));
  }
  return requests.map((r) => {
    const page = found.get(windowOf(r))?.get(r.secretId);
    return pageEnvelope(page?.items ?? [], page?.total ?? 0, r.skip);
  });
}
