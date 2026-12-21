/**
 * #6309 (slice 1), the draft rule cor:agt:140:06 (Proposed): the two writes behind the login expiry warning.
 *
 *  - `reportAccountLoginExpiry`: a caller with write access to the App's team space reports one login's expiry. A host
 *    key may not (cor:agt:070:04: it writes only a context reset's checkpoint, and a host-keyed upload needs its own
 *    ruling). The report judges the login at once; the sweep judges every stored expiry on its own schedule.
 *  - `setAccountOwner`: whoever manages the App names the account's owner, a live worker of the App or a participant.
 *
 * Only the first writes the expiry and only the second the owner. Every refusal that could tell a stranger something
 * answers the one `APP_NOT_FOUND`.
 */
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { requireMemoryWriteAccess } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { taskError, resolveTaskWorkerId } from '../../../../proj/api/graphql/schema/resolvers.agentTask.js';
import { appKeyCaller } from '../../../../platform/lib/appKeyScopes/scopes.js';
import { isAppRefResolutionFailure } from '../../../../../shared/lib/entityRef/appRefResolutionFailure.js';
import { resolveAppRef } from '../../../../platform/lib/entityRef/appRef.js';
import { resolveAppTeamSpaceMemoryIds } from '../../../../platform/api/graphql/schema/resolvers.helpers.app.js';
import { isAppParticipant } from '../../../../platform/lib/auth/appParticipantRead.js';
import { resolveUserRef } from '../../../../auth/lib/entityRef/userRef.js';
import { GraphQLError } from 'graphql';
import { withAuthorizedTx } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { AUTHORIZATION_DENIED_CODE } from '../../../../auth/lib/auth/authorizationDenied.js';
import type { AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { EntityNotFoundError } from '../../../../../shared/lib/entityRef/entityNotFound.js';
import { UrnNotQualifiedError, UrnParseError } from '../../../../../shared/lib/urn.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { pageTake } from '../../../../../shared/api/graphql/pageBounds.js';
import { keyEverHeldHostOperate } from '../../../lib/hostOperations/hostKey.js';
import { asSetupManager } from './resolvers.hostAssignment.js';
import { judgeAccountLogin, lockAccountLogins, lockAccountLoginsAndCheckRoom, WARN_24_MS } from '../../../lib/accountLogin/accountLogin.js';

const appNotFound = () => taskError('APP_NOT_FOUND', 'App not found.');
const badInput = (message: string) => taskError('BAD_USER_INPUT', message);

/** The families whose logins have an expiry (the glm account has an API key and none). */
const FAMILIES = new Set(['claude', 'codex']);
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._ \-/]{0,119}$/;

type Identity = { label: string; host: string; family: string };
type ReportInput = Identity & { appRef: string; expiresAt: Date | string };
type OwnerInput = Identity & { appRef: string; ownerWorkerRef?: string | null; ownerUserRef?: string | null };

function identityOf(input: Identity): Identity {
  const label = typeof input.label === 'string' ? input.label.trim() : '';
  const host = typeof input.host === 'string' ? input.host.trim() : '';
  const family = typeof input.family === 'string' ? input.family.trim().toLowerCase() : '';
  if (!TOKEN.test(label)) throw badInput('label must be 1 to 120 characters: letters, digits, space and . _ - /, starting with a letter or digit.');
  if (!TOKEN.test(host)) throw badInput('host must be 1 to 120 characters: letters, digits, space and . _ - /, starting with a letter or digit.');
  if (!FAMILIES.has(family)) throw badInput('family must be claude or codex: only those logins have an expiry.');
  return { label, host, family };
}

async function resolveApp(ctx: Context, appRef: string) {
  let id: string;
  try {
    ({ id } = await resolveAppRef(ctx.db, appRef));
  } catch (e) {
    if (isAppRefResolutionFailure(e)) throw appNotFound();
    throw e;
  }
  const app = await ctx.db.app.findUnique({
    where: { id },
    select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true },
  });
  if (!app || app.deletedAt) throw appNotFound();
  return app;
}

const project = (r: { label: string; host: string; family: string; loginExpiresAt: Date | null; ownerWorkerId: string | null; ownerUserId: string | null; warned24At: Date | null; warned6At: Date | null }) => ({
  label: r.label, host: r.host, family: r.family, loginExpiresAt: r.loginExpiresAt,
  ownerWorkerId: r.ownerWorkerId, ownerUserId: r.ownerUserId, warned24At: r.warned24At, warned6At: r.warned6At,
});

export const accountLoginMutations = {
  reportAccountLoginExpiry: async (_: unknown, { input }: { input: ReportInput }, ctx: Context) => {
    if (!input) throw badInput('input is required.');
    // A host key first, whatever else the input is: it learns nothing about the App or the account.
    const key = appKeyCaller(ctx);
    if (key && (await keyEverHeldHostOperate(ctx.db, key.appKeyId))) {
      throw taskError('ACCOUNT_LOGIN_NOT_PERMITTED', 'A host key cannot report a login expiry.');
    }
    if (ctx.impersonation) throw appNotFound();
    const id = identityOf(input);
    const expiresAt = new Date(input.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) throw badInput('expiresAt must be a date and time.');
    const app = await resolveApp(ctx, input.appRef);
    // #6856: the caller's access and the App's state are judged INSIDE the transaction that stores the report, under the
    // App's authority anchors (a revoker or an uninstall holds them exclusively until it commits), on the transaction's
    // own context. The gate is the report's own (write access to the team space, cor:agt:140 V10), not
    // `asSetupManager`'s. Refusals keep their order: APP_NOT_FOUND (a stranger, a missing App and a caller who lost
    // access during the wait alike), APP_UNINSTALLED, then the limit of 200, taken after the authority locks as in
    // `setAccountOwner`. The anchors are those of `inTaskWriteTx`.
    const anchors: AuthorityAnchor[] = [
      { kind: 'app', id: app.id },
      ...(app.organizationId ? [{ kind: 'org' as const, id: app.organizationId }] : []),
      ...(app.ownerUserId ? [{ kind: 'user' as const, id: app.ownerUserId }] : []),
    ];
    const now = new Date();
    // A renewed login (an expiry beyond 24 hours) clears both warnings, so the new expiry can warn again. Any other
    // report leaves the state: a second report at 22 hours posts nothing.
    const renewed = expiresAt.getTime() - now.getTime() > WARN_24_MS;
    let row: Prisma.AccountLoginGetPayload<object>;
    try {
      row = await withAuthorizedTx(
        ctx,
        anchors,
        async (txCtx) => {
          const fresh = await txCtx.db.app.findUnique({ where: { id: app.id }, select: { deletedAt: true, uninstalledAt: true, organizationId: true, ownerUserId: true } });
          // A gone App, or one whose owner moved since the anchors were taken (they are held for the old owner): refused as a stranger.
          if (!fresh || fresh.deletedAt || fresh.organizationId !== app.organizationId || fresh.ownerUserId !== app.ownerUserId) throw appNotFound();
          // The team space is read again: a memory added or removed during the wait changes who may write.
          let may = false;
          for (const memoryId of await resolveAppTeamSpaceMemoryIds(txCtx.db, app.id)) {
            try {
              await requireMemoryWriteAccess(txCtx as Context, memoryId);
              may = true;
              break;
            } catch (e) {
              // Only the gate's own refusal means 'not here'; a database fault or a bug must surface.
              if (!(e instanceof GraphQLError)) throw e;
            }
          }
          if (!may) throw appNotFound();
          // After the gate: only a caller who may write learns the App is uninstalled.
          if (fresh.uninstalledAt) throw taskError('APP_UNINSTALLED', 'This App is uninstalled.');
        },
        async (tx) => {
          // #6688: a create past the cap is refused under the per-App lock; an update of a login that exists never is.
          await lockAccountLoginsAndCheckRoom(tx, app.id, id);
          return tx.accountLogin.upsert({
            where: { appId_label_host_family: { appId: app.id, ...id } },
            create: { id: generateId(), appId: app.id, ...id, loginExpiresAt: expiresAt, reportedAt: now },
            update: { loginExpiresAt: expiresAt, reportedAt: now, updatedAt: now, ...(renewed ? { warned24At: null, warned6At: null } : {}) },
          });
        },
        // The gate above judges an uninstalled App itself (APP_UNINSTALLED), so the anchor check must not refuse it first.
        { allowInactiveApp: true },
      );
    } catch (e) {
      // A deleted caller or organization: the anchors' own denial is a stranger's answer.
      if (e instanceof GraphQLError && e.extensions?.code === AUTHORIZATION_DENIED_CODE) throw appNotFound();
      throw e;
    }
    try {
      await judgeAccountLogin(ctx.db as never, row.id, now);
    } catch (err) {
      console.error('[account-login-expiry] judging after a report failed:', err);
    }
    return project((await ctx.db.accountLogin.findUnique({ where: { id: row.id } })) ?? row);
  },

  setAccountOwner: async (_: unknown, { input }: { input: OwnerInput }, ctx: Context) => {
    if (!input) throw badInput('input is required.');
    const id = identityOf(input);
    for (const ref of [input.ownerWorkerRef, input.ownerUserRef]) {
      if (typeof ref === 'string' && ref.trim() === '') throw badInput('An owner reference must not be empty: omit it to clear the owner.');
    }
    if (input.ownerWorkerRef && input.ownerUserRef) throw badInput('Name at most one owner: a worker or a person.');
    const { result } = await asSetupManager(ctx, input.appRef, null, async (tx, txCtx, app) => {
      let ownerWorkerId: string | null = null;
      let ownerUserId: string | null = null;
      if (input.ownerWorkerRef) {
        ownerWorkerId = await resolveTaskWorkerId(txCtx, app.id, input.ownerWorkerRef);
        const live = ownerWorkerId ? await tx.worker.findFirst({ where: { id: ownerWorkerId, appId: app.id, retiredAt: null }, select: { id: true } }) : null;
        if (!live) throw taskError('WORKER_NOT_FOUND', 'Worker not found.');
      } else if (input.ownerUserRef) {
        try {
          ({ id: ownerUserId } = await resolveUserRef(tx, input.ownerUserRef));
        } catch (e) {
          if (!(e instanceof EntityNotFoundError || e instanceof UrnNotQualifiedError || e instanceof UrnParseError)) throw e;
          throw taskError('USER_NOT_FOUND', 'User not found.');
        }
        if (!(await isAppParticipant({ ...txCtx, db: tx, userId: ownerUserId } as Context, app))) throw taskError('USER_NOT_FOUND', 'User not found.');
      }
      const now = new Date();
      await lockAccountLoginsAndCheckRoom(tx, app.id, id);
      return tx.accountLogin.upsert({
        where: { appId_label_host_family: { appId: app.id, ...id } },
        create: { id: generateId(), appId: app.id, ...id, ownerWorkerId, ownerUserId, reportedAt: null },
        update: { ownerWorkerId, ownerUserId, updatedAt: now },
      });
    });
    return project(result);
  },

  /**
   * #6688 (V93, Proposed): remove one login of the App, by its label, host and family. Whoever manages the App, the
   * gate of `setAccountOwner`: a participant who may not manage it is refused, a stranger gets APP_NOT_FOUND and an App
   * key is refused. A login that is not stored is ACCOUNT_LOGIN_NOT_FOUND. Nothing is ever removed automatically.
   */
  removeAccountLogin: async (_: unknown, { input }: { input: Identity & { appRef: string } }, ctx: Context) => {
    if (!input) throw badInput('input is required.');
    const id = identityOf(input);
    const { result } = await asSetupManager(ctx, input.appRef, null, async (tx, _txCtx, app) => {
      // Under the App's login lock, and a single atomic delete that returns the row it removed, so what is returned is
      // what was deleted, never an earlier snapshot, and a login a concurrent writer just moved is not misreported.
      await lockAccountLogins(tx, app.id);
      const row = await tx.accountLogin.delete({ where: { appId_label_host_family: { appId: app.id, ...id } } }).catch((e: unknown) => {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') throw taskError('ACCOUNT_LOGIN_NOT_FOUND', 'Account login not found.');
        throw e;
      });
      return row;
    });
    return project(result);
  },
};

const encodeCursor = (r: Identity): string => Buffer.from(JSON.stringify([r.label, r.host, r.family]), 'utf8').toString('base64url');
/** The one refusal for a cursor this query did not return: not canonical base64url, not three well-formed parts. */
function decodeCursor(raw: string): Identity {
  const refuse = () => badInput('after is not a cursor this query returned.');
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw refuse();
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw refuse();
  }
  if (!Array.isArray(v) || v.length !== 3 || !v.every((x) => typeof x === 'string')) throw refuse();
  const [label, host, family] = v as [string, string, string];
  // The parts a stored login can have (the writes' own rule), and the exact encoding this query emits.
  if (!TOKEN.test(label) || !TOKEN.test(host) || !FAMILIES.has(family)) throw refuse();
  const id = { label, host, family };
  if (encodeCursor(id) !== raw) throw refuse();
  return id;
}

export const accountLoginQueries = {
  /**
   * #6688 (V94, Proposed): the App's stored account logins, paged by a cursor in label, host, family order, so a manager
   * of a full App can name one to remove. The gate of `removeAccountLogin` (`asSetupManager`), no bespoke check;
   * the fields are the ones the writes already return. `first` pages as every list does (default 20, 0 counts only,
   * over 200 served as 200).
   */
  accountLogins: async (_: unknown, args: { appRef: string; first?: number | null; after?: string | null }, ctx: Context) => {
    const take = pageTake(args.first);
    // An empty string is a cursor too (and refused), not a request for the first page.
    const after = args.after == null ? null : decodeCursor(args.after);
    const { result } = await asSetupManager(ctx, args.appRef, null, async (tx, _txCtx, app) => {
      const total = await tx.accountLogin.count({ where: { appId: app.id } });
      const rows = take === 0 ? [] : await tx.accountLogin.findMany({
        where: {
          appId: app.id,
          ...(after ? { OR: [
            { label: { gt: after.label } },
            { label: after.label, host: { gt: after.host } },
            { label: after.label, host: after.host, family: { gt: after.family } },
          ] } : {}),
        },
        orderBy: [{ label: 'asc' }, { host: 'asc' }, { family: 'asc' }],
        take: take + 1,
      });
      return { total, rows };
    });
    const page = result.rows.slice(0, take);
    const last = page[page.length - 1];
    const hasMore = result.rows.length > take;
    return { items: page.map(project), total: result.total, hasMore, nextCursor: hasMore && last ? encodeCursor(last) : null };
  },
};
