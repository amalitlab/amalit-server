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
      + 'The server does not start, and nothing was changed. Start a server that has every recorded module (table installed_modules).',
    );
    this.name = 'MissingInstalledModulesError';
  }
}

/**
 * Compares the record with `names`, the modules this server has, and adds those not recorded yet. Refuses, before any
 * write, when the record names a module that is not in `names`. Call it before any route or job exists.
 *
 * Servers that start together may both find a module missing from the record: the second insert skips the row the first one wrote.
 * The read and the write are two statements: on an empty database, a server with fewer modules that starts in the same
 * moment as a full one can pass once, and is refused at its next start. A database in use has its rows from the migration.
 */
export async function recordInstalledModules(db: Pick<PrismaClient, 'installedModule'>, names: readonly string[]): Promise<void> {
  const recorded = new Set((await db.installedModule.findMany({ select: { name: true } })).map((row) => row.name));
  const missing = [...recorded].filter((name) => !names.includes(name)).sort();
  if (missing.length > 0) throw new MissingInstalledModulesError(missing);
  const added = names.filter((name) => !recorded.has(name));
  if (added.length > 0) await db.installedModule.createMany({ data: added.map((name) => ({ name })), skipDuplicates: true });
}
