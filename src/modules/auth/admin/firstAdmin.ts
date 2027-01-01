/**
 * Host-side first platform administrator (issue #7194; the `script` option, ruled 2026-12-19).
 *
 * A fresh `hadron-server` has users with the default platform role `[READER]`, and `updateUserRoles` needs an ADMIN,
 * so nobody can make the first one through the API. This is the operator's way in: run on the host, as the database
 * owner, once. With `admin:mint-token` it takes a portal-less server to its first administrator (sign in once or seed,
 * promote, mint a key).
 *
 * **What it does.** It sets ONE user's platform roles to `[ADMIN]` and nothing else: no organization membership, no
 * App, no key (cor:dmo:040:01: a platform role is a property of the person, not of an organization membership). `ADMIN`,
 * not `OWNER`: every gate that admits a platform administrator accepts either, and an ADMIN can name an OWNER afterwards.
 *
 * **When it refuses**, writing nothing: a user that is NOT soft-deleted already holds OWNER or ADMIN (the message names
 * neither; the way on is `updateUserRoles`); the email matches no user (the script never creates one: the person must
 * sign in once first); the user is soft-deleted; the user is a BILLING service user (BILLING stands alone, #5012 ruling
 * 10.1, and a service user is not a person).
 *
 * **A soft-deleted administrator does not count.** That follows cor:dmo:010:04 (a removed user is not-found from
 * then on), and no spec rules on this script, so it is NOT a ruling (stated in #7194): on a server whose every administrator was deleted the script works again. If a deleted
 * administrator should block it, that is Holger's decision and the change is the `deletedAt: null` in the count below.
 *
 * **One transaction, under a lock.** The check and the write are one transaction. It takes a transaction-scoped advisory
 * lock on a constant key FIRST, counts the administrators under it, then takes the target user's authority anchor
 * (`updateUserRoles` takes the same one) and its row `FOR UPDATE`, and judges the row it will replace under those locks.
 * Two concurrent runs therefore cannot make two first administrators. The lock serializes runs of this script only;
 * no other path grants the first administrator (`updateUserRoles` needs an existing one, which this script refuses on), and
 * it never takes the constant key, so the two cannot cycle.
 *
 * **Audit.** The existing `user.roles.changed` line (`logUserRolesChanged`) with `actor=host-script`, written once
 * after the commit, so a refusal or a rollback writes none. `users.updated_by` is `host-script` too: a script run has no
 * signed-in actor, and an operator name typed as an argument could not be verified.
 *
 * **Who runs it.** The operator, on the host, with the owner credential: `MIGRATE_DATABASE_URL` when set (the
 * owner/serve split), else `DATABASE_URL` (single-role installs, local dev). This issue authorizes no production run; a
 * run on a production host needs its own register grant. The CLI wrapper is `scripts/admin-first-admin.ts`.
 */
import { Prisma, type PrismaClient } from '../../../generated/prisma/index.js';
import { escapePrismaLikePattern } from '../../../shared/integrations/db/likePattern.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';
import { logUserRolesChanged } from '../lib/auth/userRolesChanged.js';

/** Thrown for any caller error: a bad argument or a refusal. Its message is safe to print. */
export class FirstAdminError extends Error {}

/** The constant key of the advisory lock every run takes first (`pg_advisory_xact_lock(hashtext(key))`). Exported for the pin that holds it. */
export const FIRST_ADMIN_LOCK_KEY = 'first-platform-admin';

/** The audit actor and the `updated_by` of a host-script role change (#5012 gate ruling 10.4). */
export const FIRST_ADMIN_ACTOR = 'host-script';

export interface FirstAdminArgs {
  email?: string;
  help: boolean;
}

/** Parse `admin:first-admin`'s arguments (`--email <address>` or `--email=<address>`, `-h`). Lives here so it runs under vitest. */
export function parseFirstAdminArgs(argv: string[]): FirstAdminArgs {
  let email: string | undefined;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    if (key !== '--email') throw new FirstAdminError(`Unknown argument: ${arg}`);
    if (email !== undefined) throw new FirstAdminError('--email was given twice.');
    if (eq >= 0) {
      email = arg.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) throw new FirstAdminError('Missing value for --email.');
      email = next;
      i++;
    }
  }
  if (!help && email === undefined) throw new FirstAdminError('Specify --email <address>.');
  return { email, help };
}

export interface FirstAdminResult {
  user: { id: string };
  before: string[];
  after: string[];
}

/** Make the user with this email the first platform administrator, or refuse. See the file header for the contract. */
export async function promoteFirstAdmin(db: PrismaClient, input: { email: string }): Promise<FirstAdminResult> {
  const email = (input.email ?? '').trim();
  if (email.length === 0) throw new FirstAdminError('Specify --email <address>.');

  const result = await db.$transaction(
    async (tx) => {
      // First, so every later read is judged after any rival run has committed or rolled back.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${FIRST_ADMIN_LOCK_KEY}))`;
      const existing = await tx.user.count({ where: { deletedAt: null, roles: { hasSome: ['OWNER', 'ADMIN'] } } });
      if (existing > 0) {
        throw new FirstAdminError(
          'A platform administrator already exists; this script only makes the first one. Use updateUserRoles to change roles.',
        );
      }

      // Which person the address names (cor:api:140:00, the rule `resolveUserRefOrEmail` applies): the address as written
      // first (the unique index on users.email is case-sensitive); else the one live account that matches with case
      // ignored, where `%`, `_` and a backslash are ordinary characters (the match is ILIKE, so the address is escaped, or
      // `a_b@x.test` would also promote `aXb@x.test`); two live accounts differing only by case are refused. A deleted
      // account is not-found (cor:dmo:010:04), so it neither matches nor makes the match ambiguous.
      const exact = await tx.user.findFirst({ where: { email, deletedAt: null }, select: { id: true } });
      let found = exact;
      if (!found) {
        const matches = await tx.user.findMany({
          where: { email: { equals: escapePrismaLikePattern(email), mode: 'insensitive' }, deletedAt: null },
          select: { id: true },
          take: 2,
        });
        if (matches.length > 1) {
          throw new FirstAdminError('More than one user has this email, differing only by letter case; refusing to choose one.');
        }
        found = matches[0] ?? null;
      }
      const unknown = () =>
        new FirstAdminError('No user has this email. They must sign in once first; this script never creates a user.');
      if (!found) throw unknown();

      // The target's authority anchor (the one updateUserRoles takes), then its row, then judge the row we replace.
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: found.id }], 'exclusive');
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${found.id} FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: found.id }, select: { id: true, roles: true, deletedAt: true } });
      if (!user || user.deletedAt) throw unknown();
      if (user.roles.includes('BILLING')) {
        throw new FirstAdminError('This user is a BILLING service user, not a person; refusing to make it an administrator.');
      }

      await tx.user.update({ where: { id: user.id }, data: { roles: ['ADMIN'], updatedBy: FIRST_ADMIN_ACTOR } });
      return { user: { id: user.id }, before: user.roles as string[], after: ['ADMIN'] };
    },
    // The lock wait is part of the transaction: a rival run holds the lock for a moment, so allow a wait well past the 5s default.
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 15_000, timeout: 60_000 },
  );

  // After the commit, so a refusal or a rollback writes no line.
  logUserRolesChanged({ actor: FIRST_ADMIN_ACTOR, target: result.user.id, before: result.before, after: result.after });
  return result;
}
