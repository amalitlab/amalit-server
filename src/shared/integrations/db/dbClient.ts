/**
 * #7659 (option b of #6203): the two shapes a database handle takes. A request holds a full {@link PrismaClient}; inside
 * an interactive `$transaction` a function holds the `Prisma.TransactionClient`, which has no `$transaction`,
 * `$connect`, `$disconnect`, `$on` or `$extends`. A helper that reads or writes and may run on either takes
 * {@link DbClient}; a helper that opens its own transaction takes `PrismaClient`, and the compiler then refuses a
 * transaction handed to it.
 */
import type { Prisma, PrismaClient } from '../../../generated/prisma/index.js';

export type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * True for the full client, false for a transaction client: only the full client has `$transaction`. Tests double a
 * client with a plain object, so the check is for a function, not for the key.
 */
export function isClient(db: DbClient): db is PrismaClient {
  return typeof (db as { $transaction?: unknown }).$transaction === 'function';
}

/**
 * The full client, or a loud error: for a function that takes a {@link DbClient} and opens its own transaction only when
 * its caller did not hand it one. A caller that passes a transaction client and no transaction is a bug, not a fallback.
 */
export function requireClient(db: DbClient): PrismaClient {
  if (!isClient(db)) throw new Error('A full database client is required here; a transaction client cannot open a transaction.');
  return db;
}

/**
 * The transaction client, or a loud error: for a function that takes row locks (`FOR UPDATE` / `FOR SHARE`) and is only
 * right when its caller holds a transaction, because on a full client each lock is released when its own statement ends
 * (#7856 item 6). Where a cast to `Prisma.TransactionClient` used to assert it, this checks it.
 */
export function requireTransaction(db: DbClient): Prisma.TransactionClient {
  if (isClient(db)) throw new Error('A transaction client is required here; row locks taken on a full client are released at once.');
  return db;
}
