/**
 * #6309 (slice 1), the draft rule cor:agt:140:06 (Proposed): the platform warns an account's owner at 24 hours and at
 * 6 hours before its login lapses. One record per login (`account_logins`, keyed by App, label, host and family); the
 * expiry is written only by `reportAccountLoginExpiry`, the owner only by `setAccountOwner`.
 *
 * `judgeAccountLogin` is the one judgement, run on every report and by the sweep. It posts through the platform door
 * `postSystemNotice` with its claim taken in the post's own transaction, so a report and a timer pass that land together
 * post once. A warning counts as SENT only when it was posted: a chat that cannot take a post (none, or an encrypted
 * one) leaves the state unsent and a later pass retries.
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { OWNER_MEMBER_OF_LIVE_APP_OWNER } from '../../../platform/lib/auth/appManagement.js';
import { isAppParticipant } from '../../../platform/lib/auth/appParticipantRead.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { mentionTokenOf } from '../../../platform/lib/mentionToken.js';

export const WARN_24_MS = 24 * 3600 * 1000;
export const WARN_6_MS = 6 * 3600 * 1000;

type Db = PrismaClient | Prisma.TransactionClient;
type JudgedApp = { id: string; organizationId: string | null; ownerUserId: string | null };

/** The whole of a caller-supplied name, made inert in a one-line chat post: no mention, markup, link or line break. */
export function inertName(raw: string): string {
  const flat = raw.replace(/[\r\n\t]+/g, ' ').replace(/@/g, '＠').replace(/([\\`*_{}[\]()#+!|<>~:/])/g, '\\$1').trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

export type Recipients = { workerIds: string[]; userIds: string[]; names: string[] };

/**
 * Who a warning mentions (cor:agt:140:06, V90, V91). The account's owner when valid: a live worker of THIS App, or a
 * user who participates in it and has a handle. A retired worker, a worker of another App and a user who is no longer a
 * participant count as no owner. With no valid owner: people only, each a participant with a handle, never a platform
 * admin: the App's user-owner, its owner-role members and, for an organization's App, the organization's ADMINs and
 * OWNERs. An empty result is legal: the warning is still posted and mentions nobody (V91).
 */
export async function warningRecipients(db: Db, app: JudgedApp, owner: { workerId: string | null; userId: string | null }): Promise<Recipients> {
  const asCtx = (userId: string) => ({ db, userId }) as unknown as Context;
  if (owner.workerId) {
    const w = await db.worker.findFirst({ where: { id: owner.workerId, appId: app.id, retiredAt: null }, select: { id: true, name: true } });
    if (w && mentionTokenOf(w.name)) return { workerIds: [w.id], userIds: [], names: [w.name] };
  }
  if (owner.userId) {
    const u = await db.user.findUnique({ where: { id: owner.userId }, select: { id: true, handle: true } });
    if (u && mentionTokenOf(u.handle) && (await isAppParticipant(asCtx(u.id), app))) return { workerIds: [], userIds: [u.id], names: [u.handle] };
  }
  const candidates = new Set<string>();
  if (app.ownerUserId) candidates.add(app.ownerUserId);
  for (const m of await db.appMember.findMany({ where: { appId: app.id, ...OWNER_MEMBER_OF_LIVE_APP_OWNER }, select: { userId: true } })) candidates.add(m.userId);
  if (app.ownerUserId === null && app.organizationId !== null) {
    const admins = await db.orgMember.findMany({
      where: { organizationId: app.organizationId, ...LIVE_ORG_MEMBERSHIP, role: { in: ['ADMIN', 'OWNER'] } },
      select: { userId: true },
    });
    for (const m of admins) candidates.add(m.userId);
  }
  const userIds: string[] = [];
  const names: string[] = [];
  const users = await db.user.findMany({ where: { id: { in: [...candidates] } }, select: { id: true, handle: true, roles: true }, orderBy: { id: 'asc' } });
  for (const u of users) {
    if (u.roles.includes('ADMIN') || u.roles.includes('OWNER')) continue;
    if (!mentionTokenOf(u.handle) || !(await isAppParticipant(asCtx(u.id), app))) continue;
    userIds.push(u.id);
    names.push(u.handle);
  }
  return { workerIds: [], userIds, names };
}

/** The warning due for a login at `now`, or null: the 6-hour one when within 6 hours, else the 24-hour one. */
export function dueWarning(login: { loginExpiresAt: Date | null; warned24At: Date | null; warned6At: Date | null }, now: Date): '24' | '6' | null {
  if (login.loginExpiresAt === null) return null;
  const left = login.loginExpiresAt.getTime() - now.getTime();
  if (left <= WARN_6_MS) return login.warned6At === null ? '6' : null;
  if (left <= WARN_24_MS) return login.warned24At === null ? '24' : null;
  return null;
}

function warningBody(kind: '24' | '6', login: { label: string; host: string; family: string; loginExpiresAt: Date }, names: string[]): string {
  const lead = kind === '24' ? '24 hours' : '6 hours';
  const who = names.length > 0 ? ` Owner: ${names.map(inertName).join(', ')}.` : '';
  return (
    `Login expiry warning (within ${lead}): the ${inertName(login.family)} account ${inertName(login.label)} on host ` +
    `${inertName(login.host)} lapses at ${login.loginExpiresAt.toISOString()}. Renew it before then.${who}`
  );
}

/**
 * Judge one login at `now`: post the due warning, once. Returns what was posted. Never throws for a chat that cannot
 * take a post (the state stays unsent so the next pass retries).
 */
export async function judgeAccountLogin(db: PrismaClient, loginId: string, now: Date): Promise<'24' | '6' | null> {
  const login = await db.accountLogin.findUnique({ where: { id: loginId } });
  if (!login) return null;
  const kind = dueWarning(login, now);
  const expected = login.loginExpiresAt;
  if (!kind || expected === null) return null;
  const app = await db.app.findUnique({ where: { id: login.appId }, select: { id: true, organizationId: true, ownerUserId: true, deletedAt: true, uninstalledAt: true } });
  if (!app || app.deletedAt || app.uninstalledAt) return null;
  const recipients = await warningRecipients(db, app, { workerId: login.ownerWorkerId, userId: login.ownerUserId });
  // Lazy: the platform door pulls a long chain of resolvers (the same move the ticker announcement makes).
  const { postSystemNotice } = await import('../../../platform/api/graphql/schema/resolvers.teamChat.js');
  const posted = await postSystemNotice(
    db,
    app.id,
    warningBody(kind, { ...login, loginExpiresAt: expected }, recipients.names),
    async (tx) => {
      // Claimed in the post's own transaction: only while the same expiry stands and this warning is still unsent. A
      // 6-hour warning also closes the 24-hour one, so a login first seen late warns once, never twice.
      const n = kind === '6'
        ? await tx.accountLogin.updateMany({ where: { id: login.id, loginExpiresAt: expected, warned6At: null }, data: { warned6At: now, warned24At: login.warned24At ?? now } })
        : await tx.accountLogin.updateMany({ where: { id: login.id, loginExpiresAt: expected, warned24At: null, warned6At: null }, data: { warned24At: now } });
      return n.count === 1;
    },
    { workerIds: recipients.workerIds, userIds: recipients.userIds },
  );
  return posted ? kind : null;
}

/** One sweep pass: judge every login whose expiry is within 24 hours and not yet fully warned. Each login on its own. */
export async function sweepAccountLogins(db: PrismaClient, now = new Date()): Promise<{ judged: number; posted: number }> {
  const horizon = new Date(now.getTime() + WARN_24_MS);
  const rows = await db.accountLogin.findMany({
    where: { loginExpiresAt: { lte: horizon }, warned6At: null },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 500,
  });
  let posted = 0;
  for (const row of rows) {
    try {
      if (await judgeAccountLogin(db, row.id, now)) posted += 1;
    } catch (err) {
      console.error('[account-login-expiry] judging failed:', err);
    }
  }
  return { judged: rows.length, posted };
}
