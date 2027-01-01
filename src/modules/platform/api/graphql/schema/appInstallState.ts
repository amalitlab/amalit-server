/**
 * #3774 — `uninstallApp` / `reinstallApp` (hrn:node:hadronmemory.com:specs:cor:dmo:050:21; Holger R1-R3, 2026-11-09).
 *
 * R1: the gate is `deleteApp`'s, the SAME call (`requireAppLifecycleAccess`, #6717), re-checked inside the transaction.
 * R2: a reinstall clears the stamp on the SAME row and is refused `APP_URN_IN_USE` while another installed App holds the
 *     handle (`apps_urn_active_uniq WHERE uninstalled_at IS NULL`); it never creates a row.
 * R3: an uninstall ends every open dark-worker episode of the App's workers at the uninstall time, in the same transaction.
 *
 * #1880 S2b: an uninstall also ends every live worker session credential of the App, so a reinstall revives none.
 *
 * NO EXISTENCE ORACLE: a missing App and a caller who fails the gate get the one `authorizationDenied()`; only a caller who
 * passes the gate learns the App's state (deleted, handle taken). The lock order is deleteApp's (app/org/user anchors, then
 * `apps FOR UPDATE`), and the state is judged AFTER the lock.
 */
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { AmbiguousLegacyUrnError, AppNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { isId } from '../../../../../shared/lib/entityRef/shape.js';
import { resolveAppRef } from '../../../lib/entityRef/appRef.js';
import { refHasUnstorableChars } from '../../../../../shared/lib/entityRef/refNamesNothing.js';
import { normalizeUrnForLookup, parseUrnInput } from '../../../../../shared/lib/urn.js';
import { findLiveUrnAliasTargets } from '../../../../core/lib/urnAlias.js';
import { listUnfilteredAppInstallations } from '../../../lib/appInstallations.js';
import { reconcileAppInstallWorkers } from '../../../lib/installWorkers.js';
import { clearInstallGrantReport, collectInstallGrantReport, emptyInstallGrantReport, writeInstallGrantRequests, type InstallGrantReportContext } from '../../../lib/grants/installRequests.js';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { APP_INCLUDE, requireAppRead, type Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireAppLifecycleAccess } from './appManageAccess.js';
import { endCredentialsOfApp } from '../../../lib/workerSessionCredential.js';
import { recordAppAdmission } from './resolvers.helpers.app.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';

type AppRow = { id: string; organizationId: string | null; ownerUserId: string | null };

/**
 * The App a ref names, whatever its state; null when none. An ID names that row. A URN names the INSTALLED App that holds it
 * and, when none does, the one uninstalled, undeleted App with it (two or more: ambiguous, name one by id). Both calls share
 * this rule, so a repeat by URN reaches the same App as the first call did (the installed holder, once reinstalled) and a
 * historical uninstalled App with the same handle is never retargeted while an installed holder exists.
 */
async function locate(ctx: Context, ref: string): Promise<AppRow | null> {
  const select = { id: true, organizationId: true, ownerUserId: true } as const;
  if (isId(ref)) return ctx.db.app.findUnique({ where: { id: ref }, select });
  try {
    const { id } = await resolveAppRef(ctx.db, ref);
    return await ctx.db.app.findUnique({ where: { id }, select });
  } catch (e) {
    if (!isAppRefResolutionFailure(e)) throw e;
  }
  // #2975 §10 / Baylor P2 on #4948: a ref carrying a NUL or lone surrogate was pre-rejected by
  // resolveAppRef above (names nothing), and the tolerant parse + lookup below would hand that
  // code point to Postgres — a DRIVER fault, not the one denial. It names nothing here too.
  if (refHasUnstorableChars(ref)) return null;
  const urn = normalizeUrnForLookup(parseUrnInput(ref).value);
  const rows = await ctx.db.app.findMany({ where: { urn, uninstalledAt: { not: null }, deletedAt: null }, select, take: 2 });
  return rows.length === 1 ? rows[0]! : null;
}

/** Returns the id of the App it acted on. */
async function setInstalledApp(ctx: InstallGrantReportContext, ref: string, install: boolean): Promise<string> {
  const found = await locate(ctx, ref);
  if (!found) throw authorizationDenied();
  const app = await ctx.db.app.findUniqueOrThrow({ where: { id: found.id } });
  await requireAppLifecycleAccess(ctx, app);
  try {
    await withAuthorizedTx(
      ctx,
      [
        { kind: 'app', id: app.id },
        ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
        ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
      ],
      async (txCtx) => {
        const current = await txCtx.db.app.findUniqueOrThrow({ where: { id: app.id } });
        if (current.organizationId !== app.organizationId || current.ownerUserId !== app.ownerUserId) {
          throw new Error('App ownership changed; retry');
        }
        await requireAppLifecycleAccess(txCtx, current);
      },
      async (tx, txCtx) => {
        // #5547: a retried transaction starts its report again.
        clearInstallGrantReport(ctx.installGrantReportCollector);
        const current = await tx.app.findUniqueOrThrow({ where: { id: app.id } });
        // Judged after the lock. A deleted App is never revived or touched (no undelete, cor:dmo:050:21).
        if (current.deletedAt) {
          throw new GraphQLError('This App is deleted.', { extensions: { code: 'APP_DELETED', appId: app.id } });
        }
        if (install) {
          if (!current.uninstalledAt) return; // already installed: a no-op
          const holder = await tx.app.findFirst({ where: { urn: current.urn, uninstalledAt: null, NOT: { id: current.id } }, select: { id: true } });
          if (holder) throw urnInUse(current.id, current.urn);
          await tx.app.update({ where: { id: current.id }, data: { uninstalledAt: null, updatedBy: ctx.userId ?? null } });
          // #8878 (#6382 W5, cor:dmo:050:21): no Worker was retired by the uninstall; the edges published or removed since reached no
          // reconcile (the writers judge live Apps), so each pair's Workers are brought in step with its witnesses now.
          await reconcileAppInstallWorkers(tx, { appId: current.id, byUserId: ctx.userId ?? null });
          // #5547 (cor:acl:140:01): the import edges published while the App was uninstalled become installed by this clear, so their
          // agents are owed their grant requests. A DERIVED installation carries the EARLIEST of its edges' times (the parent's too), so an
          // agent that was derived before the uninstall keeps that time however many edges it gained since, and is not new. Stated
          // limit: "before" is the uninstall's application-clock stamp against the edge row's database time (transaction start), so an
          // edge whose transaction began before the uninstall and committed after it reads as older and is not written for (an owed
          // request left unwritten); the opposite skew (an edge stamped after the uninstall that was already installed by it) could be
          // written a request it already had, so "never a twin" is not claimed.
          // No marker of the uninstall's own membership exists to judge it any other way.
          //
          // #6753 (cor:acl:140:01, cor:dmo:050:06/:07): a LICENCE installs too. An imported agent counts as installed from the LATEST of its
          // import, its importer's install and its licence (several importers: the earliest result, which is the later of the derived time
          // and the licence time, as the licence is one for all of them). The licence time counts only for an agent of ANOTHER organization:
          // an own-organization agent is usable without a licence row (`orgAgentLicenseUsable`), so a row added during the uninstall must not
          // make it look new. A usable row was never reactivated (cor:dmo:050:07), so its own start is its install time here. The clock limit
          // above applies to the licence time as well: the uninstall's application-clock stamp against the row's database `createdAt` (and its
          // application-clock `activatedAt`).
          const since = current.uninstalledAt;
          const derived = (await listUnfilteredAppInstallations(tx as never, current.id)).filter((i) => i.installationKind === 'DERIVED');
          const foreign = derived.filter((i) => i.agent.organizationId !== current.organizationId).map((i) => i.agentId);
          const licences = current.organizationId && foreign.length > 0
            ? await tx.agentOrgGrant.findMany({ where: { orgId: current.organizationId, agentId: { in: foreign } }, select: { agentId: true, createdAt: true, activatedAt: true } })
            : [];
          const licenceStart = new Map(licences.map((l) => [l.agentId, Math.max(l.createdAt.getTime(), l.activatedAt?.getTime() ?? 0)]));
          const owed = derived
            .filter((i) => Math.max(i.createdAt.getTime(), licenceStart.get(i.agentId) ?? 0) > since.getTime())
            .map((i) => i.agentId);
          if (owed.length > 0) {
            const requests = await writeInstallGrantRequests(tx, { appId: current.id, agentIds: owed, triggeredByUserId: ctx.userId ?? null });
            // Only what a person managing this App may read reaches the caller's report (cor:acl:140:05): the filter never drops a
            // write. A collection that FAILS (a throw here) aborts the reinstall and rolls it back, as it does on the other install
            // doors, which also collect inside their transaction (#6845).
            await collectInstallGrantReport({ ...txCtx, installGrantReportCollector: ctx.installGrantReportCollector }, requests);
          }
          return;
        }
        if (current.uninstalledAt) return; // already uninstalled: no second stamp
        const now = new Date();
        await tx.app.updateMany({ where: { id: current.id, uninstalledAt: null, deletedAt: null }, data: { uninstalledAt: now, updatedBy: ctx.userId ?? null } });
        // R3: end the App's open dark-worker episodes at the uninstall time (never before the open: the row's CHECK).
        const open = await tx.darkWorkerEpisode.findMany({ where: { appId: current.id, endedAt: null }, select: { id: true, openedAt: true } });
        for (const e of open) {
          await tx.darkWorkerEpisode.updateMany({ where: { id: e.id, endedAt: null }, data: { endedAt: e.openedAt > now ? e.openedAt : now } });
        }
        await endCredentialsOfApp(tx, current.id);
      },
      // READ COMMITTED: endCredentialsOfApp must see what committed while this waited.
      { lockMode: 'exclusive', isolationLevel: 'ReadCommitted', allowInactiveApp: true, afterLock: async (tx) => { await tx.$queryRaw`SELECT id FROM apps WHERE id = ${app.id} FOR UPDATE`; } },
    );
  } catch (e) {
    // A create that took the handle between the check and the write trips the partial unique index.
    if (install && e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && String(e.meta?.target ?? '').includes('urn')) {
      const urn = (await ctx.db.app.findUnique({ where: { id: app.id }, select: { urn: true } }))?.urn ?? null;
      throw urnInUse(app.id, urn);
    }
    throw e;
  }
  return app.id;
}

const setInstalled = async (ctx: Context, ref: string, install: boolean): Promise<true> => {
  await setInstalledApp(ctx, ref, install);
  return true;
};

const urnInUse = (appId: string, urn: string | null): GraphQLError =>
  new GraphQLError('Another installed App holds this App\'s handle; reinstall refused.', { extensions: { code: 'APP_URN_IN_USE', appId, urn } });

export const uninstallApp = (ctx: Context, ref: string) => setInstalled(ctx, ref, false);
export const reinstallApp = (ctx: Context, ref: string) => setInstalled(ctx, ref, true);

/**
 * #5547 (cor:acl:140:01): `reinstallApp`'s successor. Same gate and writes; also returns the install report of the pairs it newly installed.
 * The App comes back only to a caller who may READ it, by the read door's own gate (`Query.app`: `requireAppRead`, then the admission it
 * records): a platform admin who reinstalls a person's App (#6717, hrn:node:hadronmemory.com:specs:cor:dmo:050:21) cannot read it, so
 * `app` is null for them and nothing of the App's identity travels back through the payload. It is also null when the App was
 * deleted after the commit (#6845), and the report still travels.
 */
export async function reinstallAppWithGrantReport(ctx: Context, ref: string) {
  const grantRequests = emptyInstallGrantReport();
  const id = await setInstalledApp({ ...ctx, installGrantReportCollector: grantRequests }, ref, true);
  // #6845: an App deleted between the commit and this read comes back as `app: null` WITH the report, whether the delete was
  // soft (`deleteApp` keeps the row, `deletedAt` set, and `requireAppRead` does not look at it) or hard (the row is gone: account
  // erasure, a reclaimed URN). The caller cannot tell the two apart, which is intended (cor:dmo:050:21: a deleted App is never revived).
  const row = await ctx.db.app.findUnique({ where: { id }, include: APP_INCLUDE });
  if (!row || row.deletedAt) return { app: null, grantRequests };
  try {
    const admission = await requireAppRead(ctx, row);
    return { app: admission ? recordAppAdmission(ctx, { ...row }, admission) : row, grantRequests };
  } catch (e) {
    if (e instanceof GraphQLError && e.extensions?.code === 'FORBIDDEN') return { app: null, grantRequests };
    throw e;
  }
}

/**
 * #3975 — what `deleteApp`'s ref names, for the gate to judge. By id: that row in ANY state (so the gate, not the lookup,
 * answers a refused caller, and the state refusal follows it). By URN: the INSTALLED, undeleted App that holds it (what
 * `resolveAppRef` reaches). `none` when nothing does; a URN with no installed holder reads as `none`, so an uninstalled App
 * is reached by id only (#3974's FIT). `ambiguous` carries EVERY live claimant of a legacy URN: the caller learns of the
 * ambiguity only when the gate admits them on all of them (never one, which would show another tenant's App exists).
 */
export type DeleteTarget =
  | { kind: 'none' }
  | { kind: 'app'; app: AppFull }
  | { kind: 'ambiguous'; ref: string; candidates: AppFull[] };
type AppFull = NonNullable<Awaited<ReturnType<Context['db']['app']['findUnique']>>>;

export async function locateForDelete(ctx: Context, ref: string): Promise<DeleteTarget> {
  const byId = async (id: string): Promise<DeleteTarget> => {
    const app = await ctx.db.app.findUnique({ where: { id } });
    return app ? { kind: 'app', app } : { kind: 'none' };
  };
  if (isId(ref)) return byId(ref);
  try {
    return await byId((await resolveAppRef(ctx.db, ref)).id);
  } catch (e) {
    if (e instanceof AppNotFoundError) return { kind: 'none' };
    if (!(e instanceof AmbiguousLegacyUrnError)) throw e;
  }
  // Every live claimant, read the way resolveAppRef reads them (the legacy column and the rename map), uncapped by its take: 2.
  const urn = normalizeUrnForLookup(parseUrnInput(ref).value);
  const live = (ids: string[]) => ctx.db.app.findMany({ where: { id: { in: ids }, uninstalledAt: null, deletedAt: null } });
  const [legacy, aliased] = await Promise.all([
    ctx.db.app.findMany({ where: { legacyUrn: urn, uninstalledAt: null, deletedAt: null } }),
    findLiveUrnAliasTargets(ctx.db, 'APP', urn, live, { all: true }),
  ]);
  const byKey = new Map([...legacy, ...aliased].map((a) => [a.id, a]));
  return { kind: 'ambiguous', ref, candidates: [...byKey.values()] };
}
