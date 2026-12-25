/**
 * Host-side first platform administrator (issue #7194).
 *
 *   pnpm admin:first-admin --email you@example.com
 *
 * Makes the existing user with this email the first platform ADMIN of a fresh server, once. It refuses when an
 * administrator already exists, when the email matches no user (it never creates one: sign in once first), for a
 * soft-deleted user and for a BILLING service user. Run it on the host as the database OWNER: it reads
 * `MIGRATE_DATABASE_URL` when set, else `DATABASE_URL`, and prints which one, never its value. It never runs on its own
 * (no boot hook, no migration). The contract is in `src/modules/auth/admin/firstAdmin.ts`.
 */
// A stand-alone entry point that uses the database client loads the composition's hooks first (AGENTS.md, "Modules").
import '../src/composition/hooks.js';
import { PrismaClient } from '../src/generated/prisma/index.js';
import { FirstAdminError, parseFirstAdminArgs, promoteFirstAdmin } from '../src/modules/auth/admin/firstAdmin.js';

const USAGE = `Make an existing user the first platform administrator (issue #7194).

Usage:
  pnpm admin:first-admin --email <email>

Options:
  -h, --help        Show this help

Sets the user's platform roles to [ADMIN]; no organization membership. Refuses when a platform
OWNER or ADMIN already exists, when no user has this email (sign in once first; it never creates
a user), for a deleted user and for a BILLING service user. Run as the database owner: it uses
MIGRATE_DATABASE_URL when set, else DATABASE_URL, and says which.`;

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseFirstAdminArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(`\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  const variable = process.env.MIGRATE_DATABASE_URL ? 'MIGRATE_DATABASE_URL' : process.env.DATABASE_URL ? 'DATABASE_URL' : null;
  if (!variable) {
    console.error('Neither MIGRATE_DATABASE_URL nor DATABASE_URL is set.');
    process.exitCode = 1;
    return;
  }
  console.log(`Using ${variable}.`);

  const db = new PrismaClient({ datasourceUrl: process.env[variable] });
  try {
    const { user, before } = await promoteFirstAdmin(db, { email: parsed.email! });
    console.log(`\n✓ User ${user.id} is now a platform ADMIN. Their platform roles (${before.join(',') || 'none'}) were replaced by ADMIN.`);
    console.log(`Next: \`pnpm admin:mint-token --user-id ${user.id}\` mints a key for them if you need one.`);
  } catch (err) {
    if (err instanceof FirstAdminError) {
      console.error(`Error: ${err.message}`);
    } else {
      // Not the error itself: a connection error can carry the database host and port. Name its kind and code only.
      const e = err as { name?: string; code?: string };
      console.error(`Failed to make the first administrator (${[e?.name, e?.code].filter(Boolean).join(' ') || 'unexpected error'}); check the user's platform roles before running it again.`);
    }
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

void main();
