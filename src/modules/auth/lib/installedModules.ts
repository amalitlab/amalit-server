/**
 * #6899 (decision D-2026-12-05-005): the record of installed modules. The database holds one row per module that was ever
 * part of a server on it. A server that lacks a recorded module must not serve that database: the module's data would be
 * unprotected, and its work (a memory's Git mirror, for one) would stop without a word.
 *
 * `auth` owns the table because it is the lowest module that is always present. It does not know the modules: the
 * composition passes the names its server has.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';

/** The start refusal: the database records modules this server does not have. */
export class MissingInstalledModulesError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(
      `This database records installed modules that this server does not have: ${missing.join(', ')}. `
      + 'The server does not start, and nothing was changed. Start a server that has every recorded module (table installed_modules); '
      + 'after a rollback, that is the build you rolled back from. '
      + 'Only when a module is removed for good, with its data, delete its row: '
      + `DELETE FROM installed_modules WHERE name IN (${missing.map((name) => `'${name.replaceAll("'", "''")}'`).join(', ')}); the row is what protects that data.`,
    );
    this.name = 'MissingInstalledModulesError';
  }
}

/**
 * Compares the record with `names`, the modules this server has, and adds those not recorded yet. Refuses, before any
 * write, when the record names a module that is not in `names`. Call it before any route or job exists.
 *
 * Servers that start together may both find a module missing from the record: the second insert skips the row the first one wrote.
 *
 * Two limits, accepted in writing (#7717):
 * - The refusal check and the insert are two statements with no lock (F2). On an EMPTY record, a server with fewer modules that
 *   starts in the same moment as a full one can pass the check once, because both read an empty record before either writes.
 *   A database in use is not exposed: the migration wrote its rows (below). The window is one deploy of two different builds onto a
 *   new database at the same instant; the next start of the smaller build is refused.
 * - The migration `20261221090000_installed_modules` takes "in use" from a row in `users`, deleted or not (F4). A database with data
 *   but no user records nothing, so a server with fewer modules could record itself first there. The migration cannot change once
 *   merged, and a database holding data but no user has no one to lose it to; so this is accepted and not handled elsewhere.
 */
export async function recordInstalledModules(db: Pick<PrismaClient, 'installedModule'>, names: readonly string[]): Promise<void> {
  const recorded = new Set((await db.installedModule.findMany({ select: { name: true } })).map((row) => row.name));
  const missing = [...recorded].filter((name) => !names.includes(name)).sort();
  if (missing.length > 0) throw new MissingInstalledModulesError(missing);
  const added = names.filter((name) => !recorded.has(name));
  if (added.length > 0) await db.installedModule.createMany({ data: added.map((name) => ({ name })), skipDuplicates: true });
}
