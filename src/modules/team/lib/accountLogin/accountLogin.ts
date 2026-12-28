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
import { GraphQLError } from 'graphql';
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { ownerRolesOfApp } from '../../../platform/lib/auth/appManagement.js';
import { isAppParticipant } from '../../../platform/lib/auth/appParticipantRead.js';
import { LIVE_ORG_MEMBERSHIP } from '../../../auth/lib/auth/liveOrgMembership.js';
import { mentionTokenOf as rawMentionTokenOf, BROADCAST_MENTION_TOKENS } from '../../../platform/lib/mentionToken.js';

/** A token the append path would drop: none, or a broadcast word ('all', 'team') that would wake everyone. */
const mentionTokenOf = (name: string): string | null => {
  const t = rawMentionTokenOf(name);
  return t && !(BROADCAST_MENTION_TOKENS as readonly string[]).includes(t) ? t : null;
};

/** #6688 (V92, Proposed): the most account logins one App holds. The 200 account identities the server examines per App. */
export const MAX_ACCOUNT_LOGINS_PER_APP = 200;

export const WARN_24_MS = 24 * 3600 * 1000;
export const WARN_6_MS = 6 * 3600 * 1000;

import type { DbClient as Db } from '../../../../shared/integrations/db/dbClient.js';

/**
 * #6688: the per-App lock every write to an App's logins takes first, in its own transaction: a report, an owner change
 * and a removal. One writer at a time per App, so a login seen to exist cannot be removed, nor the room taken, between
 * the check and the write. Transaction-scoped (released at commit); the pattern of `assertAppSecretRoom`.
 */
export async function lockAccountLogins(tx: Prisma.TransactionClient, appId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`hadron:account-login-count:${appId}`}))`;
}

/**
 * #6688: take the App's login lock, then refuse a CREATE when the App already holds {@link MAX_ACCOUNT_LOGINS_PER_APP}.
 * A login that exists is never refused (an update is not a create). Because the lock is taken before the existence
 * check, a concurrent removal cannot turn a presumed update into a create past the cap. The count runs after the lock
 * wait, so it needs READ COMMITTED (the default; it sees a create that committed meanwhile). Call it inside the
 * transaction that writes the row, after the access check, and write in that same transaction.
 */
export async function lockAccountLoginsAndCheckRoom(
  tx: Prisma.TransactionClient,
  appId: string,
  identity: { label: string; host: string; family: string },
): Promise<void> {
  await lockAccountLogins(tx, appId);
  if (await tx.accountLogin.findFirst({ where: { appId, ...identity }, select: { id: true } })) return;
  if ((await tx.accountLogin.count({ where: { appId } })) >= MAX_ACCOUNT_LOGINS_PER_APP) {
    throw new GraphQLError(`An App holds at most ${MAX_ACCOUNT_LOGINS_PER_APP} account logins.`, { extensions: { code: 'ACCOUNT_LOGIN_LIMIT_REACHED' } });
  }
}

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
    // #8827: a nameless Worker has no mention token, so it is not warned by name: like an unaddressable name, it falls
    // through to the owner's user below.
    if (w?.name && mentionTokenOf(w.name)) return { workerIds: [w.id], userIds: [], names: [w.name] };
  }
  if (owner.userId) {
    const u = await db.user.findUnique({ where: { id: owner.userId }, select: { id: true, handle: true } });
    if (u && mentionTokenOf(u.handle) && (await isAppParticipant(asCtx(u.id), app))) return { workerIds: [], userIds: [u.id], names: [u.handle] };
  }
  const candidates = new Set<string>();
  if (app.ownerUserId) candidates.add(app.ownerUserId);
  for (const m of await db.appMember.findMany({ where: ownerRolesOfApp(app), select: { userId: true } })) candidates.add(m.userId);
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
  if (left <= WARN_24_MS) return login.warned24At === null && login.warned6At === null ? '24' : null;
  return null;
}

function warningBody(kind: '24' | '6', login: { label: string; host: string; family: string; loginExpiresAt: Date }, names: string[], now: Date): string {
  const lead = kind === '24' ? '24 hours' : '6 hours';
  const who = names.length > 0 ? ` Owner: ${names.map(inertName).join(', ')}.` : '';
  const subject = `the ${inertName(login.family)} account ${inertName(login.label)} on host ${inertName(login.host)}`;
  if (login.loginExpiresAt.getTime() <= now.getTime()) {
    return `Login expiry warning (already lapsed): ${subject} lapsed at ${login.loginExpiresAt.toISOString()}. Renew it now.${who}`;
  }
  return `Login expiry warning (within ${lead}): ${subject} lapses at ${login.loginExpiresAt.toISOString()}. Renew it before then.${who}`;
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
    warningBody(kind, { ...login, loginExpiresAt: expected }, recipients.names, now),
    async (tx) => {
      // Claimed in the post's own transaction: only while the same expiry and the same owner stand and this warning is
      // still unsent. The 24-hour claim also needs the 6-hour one unsent, so a login first seen late warns once, never
      // twice, and each timestamp records a post that happened.
      const n = kind === '6'
        ? await tx.accountLogin.updateMany({ where: { id: login.id, loginExpiresAt: expected, warned6At: null, ownerWorkerId: login.ownerWorkerId, ownerUserId: login.ownerUserId }, data: { warned6At: now } })
        : await tx.accountLogin.updateMany({ where: { id: login.id, loginExpiresAt: expected, warned24At: null, warned6At: null, ownerWorkerId: login.ownerWorkerId, ownerUserId: login.ownerUserId }, data: { warned24At: now } });
      return n.count === 1;
    },
    { workerIds: recipients.workerIds, userIds: recipients.userIds },
  );
  return posted ? kind : null;
}

/**
 * One sweep pass: judge every login with a warning due now, each on its own. Pages the whole due set by id, so rows that
 * can never post (no chat, an encrypted chat, an uninstalled App) cannot hold back a later row of any App.
 */
export async function sweepAccountLogins(db: PrismaClient, now = new Date()): Promise<{ judged: number; posted: number }> {
  const horizon = new Date(now.getTime() + WARN_24_MS);
  const sixHours = new Date(now.getTime() + WARN_6_MS);
  const due = {
    OR: [
      { loginExpiresAt: { lte: sixHours }, warned6At: null },
      { loginExpiresAt: { lte: horizon }, warned24At: null, warned6At: null },
    ],
  };
  let posted = 0;
  let judged = 0;
  let after: string | undefined;
  for (;;) {
    const rows = await db.accountLogin.findMany({
      where: { ...due, app: { deletedAt: null, uninstalledAt: null }, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 500,
    });
    if (rows.length === 0) break;
    for (const row of rows) {
      judged += 1;
      try {
        if (await judgeAccountLogin(db, row.id, now)) posted += 1;
      } catch (err) {
        console.error('[account-login-expiry] judging failed:', err);
      }
    }
    after = rows[rows.length - 1].id;
    if (rows.length < 500) break;
  }
  return { judged, posted };
}
