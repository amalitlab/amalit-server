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
import { generateId } from '../../../../../shared/lib/id.js';
import { keyEverHeldHostOperate } from '../../../lib/hostOperations/hostKey.js';
import { asSetupManager } from './resolvers.hostAssignment.js';
import { judgeAccountLogin, WARN_24_MS } from '../../../lib/accountLogin/accountLogin.js';

const appNotFound = () => taskError('APP_NOT_FOUND', 'App not found.');
const badInput = (message: string) => taskError('BAD_USER_INPUT', message);

/** The families whose logins have an expiry (the glm account has an API key and none). */
const FAMILIES = new Set(['claude', 'codex']);
export const MAX_ACCOUNT_LOGINS_PER_APP = 200;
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

async function assertRoomForLogin(db: Pick<Context['db'], 'accountLogin'>, appId: string, id: Identity) {
  if (await db.accountLogin.findUnique({ where: { appId_label_host_family: { appId, ...id } }, select: { id: true } })) return;
  if ((await db.accountLogin.count({ where: { appId } })) >= MAX_ACCOUNT_LOGINS_PER_APP) {
    throw taskError('ACCOUNT_LOGIN_LIMIT', `An App keeps at most ${MAX_ACCOUNT_LOGINS_PER_APP} account logins.`);
  }
}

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
    // Write access to the App's team space, the usage collector's own gate (cor:agt:140 V10); a stranger and a
    // missing App are told the same.
    const memoryIds = await resolveAppTeamSpaceMemoryIds(ctx.db, app.id);
    let may = false;
    for (const memoryId of memoryIds) {
      try {
        await requireMemoryWriteAccess(ctx, memoryId);
        may = true;
        break;
      } catch { /* the next memory */ }
    }
    if (!may) throw appNotFound();
    // After the gate: only a caller who may write learns the App is uninstalled.
    if (app.uninstalledAt) throw taskError('APP_UNINSTALLED', 'This App is uninstalled.');
    await assertRoomForLogin(ctx.db, app.id, id);
    const now = new Date();
    // A renewed login (an expiry beyond 24 hours) clears both warnings, so the new expiry can warn again. Any other
    // report leaves the state: a second report at 22 hours posts nothing.
    const renewed = expiresAt.getTime() - now.getTime() > WARN_24_MS;
    const row = await ctx.db.accountLogin.upsert({
      where: { appId_label_host_family: { appId: app.id, ...id } },
      create: { id: generateId(), appId: app.id, ...id, loginExpiresAt: expiresAt, reportedAt: now },
      update: { loginExpiresAt: expiresAt, reportedAt: now, updatedAt: now, ...(renewed ? { warned24At: null, warned6At: null } : {}) },
    });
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
        } catch {
          throw taskError('USER_NOT_FOUND', 'User not found.');
        }
        if (!(await isAppParticipant({ ...txCtx, db: tx, userId: ownerUserId } as Context, app))) throw taskError('USER_NOT_FOUND', 'User not found.');
      }
      await assertRoomForLogin(tx, app.id, id);
      const now = new Date();
      return tx.accountLogin.upsert({
        where: { appId_label_host_family: { appId: app.id, ...id } },
        create: { id: generateId(), appId: app.id, ...id, ownerWorkerId, ownerUserId },
        update: { ownerWorkerId, ownerUserId, updatedAt: now },
      });
    });
    return project(result);
  },
};
