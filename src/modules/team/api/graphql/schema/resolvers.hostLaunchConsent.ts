// amalit-server#8996 (S5 of #1880): a person's host launch permissions (QME A). The record and its ends are platform's
// (src/modules/platform/lib/hostLaunchConsent.ts); this door adds what only `team` knows: whether the host is in the App.
//
// GIVE and WITHDRAW are person-only acts (`host-launch-consent.give`, `.withdraw`): a worker session in any shape, a run,
// an impersonation and an App key are refused with `Forbidden`. A person gives it only for an App whose workers they may
// hold and a host that is in it; one permission per host of one App. A withdrawal is final and ends the sessions started
// under it. READ: the caller's own permissions, given and withdrawn; anyone not a person as themselves reads none.
//
// No refusal repeats the caller's App reference, host id or permission id (#5168).

import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import { taskError } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { notPersonShape, requirePersonOnlyAct } from '../../../../auth/lib/auth/personAsThemselves.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveAppRef } from '../../../../platform/lib/entityRef/appRef.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import {
  countOwnHostLaunchConsents, giveHostLaunchConsent, listOwnHostLaunchConsents, withdrawHostLaunchConsent, type HostLaunchConsentRow,
} from '../../../../platform/lib/hostLaunchConsent.js';
import { HOST_ID_PATTERN } from '../../../lib/hostOperations/types.js';

const appNotFound = () => taskError('APP_NOT_FOUND', 'App not found.');
const hostNotInApp = () => taskError('HOST_NOT_FOUND', 'No such host in this App.');
const consentNotFound = () => taskError('HOST_LAUNCH_CONSENT_NOT_FOUND', 'No such host launch permission of yours.');
const badArgs = (message: string) => taskError('BAD_HOST_LAUNCH_CONSENT_ARGS', message);

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/** What the read and the writes answer: the permission, the App by id and URN only, never the App object (#552). */
async function shown(db: Context['db'], row: HostLaunchConsentRow & { app?: { urn: string } }) {
  const urn = row.app?.urn ?? (await db.app.findUnique({ where: { id: row.appId }, select: { urn: true } }))?.urn ?? null;
  return {
    id: row.id, appId: row.appId, appUrn: urn, hostId: row.hostId,
    givenAt: row.givenAt, withdrawnAt: row.withdrawnAt, withdrawnReason: row.withdrawnReason,
  };
}

export const hostLaunchConsentMutations = {
  /** Give host `hostId` of the App permission to start the workers the caller holds. A live one is answered as it is. */
  giveHostLaunchConsent: async (_: unknown, { input }: { input: { appRef: string; hostId: string } }, ctx: Context) => {
    const hostId = typeof input?.hostId === 'string' ? input.hostId.trim() : '';
    if (!HOST_ID_PATTERN.test(hostId)) throw badArgs('hostId is a host token: letters, digits, ".", "_", ":" or "-", up to 128 characters.');
    const userId = await requirePersonOnlyAct(ctx, 'host-launch-consent.give', authorizationDenied);
    let appId: string;
    try {
      ({ id: appId } = await resolveAppRef(ctx.db, String(input.appRef ?? '')));
    } catch (e) {
      if (isAppRefResolutionFailure(e)) throw appNotFound();
      throw e;
    }
    const app = await ctx.db.app.findUnique({ where: { id: appId }, select: { id: true, organizationId: true, ownerUserId: true } });
    if (!app) throw appNotFound();
    // Under the App's anchors and the person's, as a launch bind holds them: a loss of the App (which ends permissions under
    // them exclusively) commits wholly before or after this giving.
    const anchors = [
      { kind: 'app' as const, id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
      { kind: 'user' as const, id: userId },
    ];
    const row = await withAuthorizedTx(
      ctx, anchors,
      async (txCtx) => { await requirePersonOnlyAct(txCtx, 'host-launch-consent.give', authorizationDenied); },
      async (tx, txCtx) => {
        const current = await tx.app.findUnique({ where: { id: app.id }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true } });
        if (!current || current.deletedAt || current.uninstalledAt) throw appNotFound();
        // The host row held FOR SHARE: a removal (which ends the host's permissions) waits, or committed first and is seen.
        const [host] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM agent_team_hosts WHERE app_id = ${app.id} AND host_id = ${hostId} AND removed_at IS NULL FOR SHARE`;
        // One answer for an App the caller cannot hold workers of, whether or not they can see it.
        const given = await giveHostLaunchConsent(tx, txCtx, current, hostId);
        if (!given) throw appNotFound();
        if (!host) throw hostNotInApp();
        return given;
      },
    );
    return shown(ctx.db, row);
  },

  /** Take a permission of the caller's back: final. Ends the sessions started under it and their credentials. */
  withdrawHostLaunchConsent: async (_: unknown, { id }: { id: string }, ctx: Context) => {
    const userId = await requirePersonOnlyAct(ctx, 'host-launch-consent.withdraw', authorizationDenied);
    if (typeof id !== 'string' || id === '') throw consentNotFound();
    // READ COMMITTED, set explicitly: a redemption that held the permission first and committed is seen by the reads after
    // the lock, so its credential and session end here too.
    const done = await ctx.db.$transaction((tx) => withdrawHostLaunchConsent(tx, id, userId), { isolationLevel: 'ReadCommitted' });
    if (done) {
      for (const sessionId of done.endedSessionIds) sessionKeyCache.evict(sessionId);
      return shown(ctx.db, done.row);
    }
    // Already withdrawn: answered as it stands, unchanged. Another person's or unknown: one answer.
    const own = await ctx.db.hostLaunchConsent.findFirst({ where: { id, holderUserId: userId } });
    if (!own) throw consentNotFound();
    return shown(ctx.db, own);
  },
};

export const hostLaunchConsentQueries = {
  /** The caller's own host launch permissions, given and withdrawn, newest first. Anyone else: an empty list. */
  myHostLaunchConsents: async (_: unknown, { limit }: { limit?: number | null }, ctx: Context) => {
    if (!ctx.userId || (await notPersonShape(ctx)) !== null) return [];
    const take = Math.min(Math.max(Number.isInteger(limit) ? (limit as number) : DEFAULT_LIMIT, 0), MAX_LIMIT);
    if (take === 0) return [];
    const rows = await listOwnHostLaunchConsents(ctx.db, ctx.userId, take);
    return Promise.all(rows.map((r) => shown(ctx.db, r)));
  },

  /**
   * #9341 (#2213 S5, cor:api:120:04): `myHostLaunchConsents` as a page. The same gate (anyone who is not a person acting as
   * themselves reads an empty page with total 0), the same rows in the same order, the withdrawn ones included, with the
   * real total. The default is 20 here (the list's is 100) and the cap 200 (the list's is 500).
   */
  myHostLaunchConsentsPage: async (_: unknown, a: { limit?: number | null; offset?: number | null }, ctx: Context) => {
    const { take, skip } = pageArgs(a);
    if (!ctx.userId || (await notPersonShape(ctx)) !== null) return pageEnvelope([], 0, skip);
    const [total, rows] = await Promise.all([
      countOwnHostLaunchConsents(ctx.db, ctx.userId),
      take === 0 ? Promise.resolve([]) : listOwnHostLaunchConsents(ctx.db, ctx.userId, take, skip),
    ]);
    return pageEnvelope(await Promise.all(rows.map((r) => shown(ctx.db, r))), total, skip);
  },
};
