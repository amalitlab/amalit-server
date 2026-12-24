/**
 * #8236 (step 2, the decision recorded on that issue): where the test harness connects when `TEST_DATABASE_URL` is not set.
 *
 * On a host whose Postgres has a unix socket at `/var/run/postgresql` (orca1, where `holger` is admitted by `peer` on it) the
 * default is the one accepted socket form, `postgresql://holger@localhost/hadron_test?host=/var/run/postgresql`. It parses with
 * `new URL`, so `withDbName`, `baseDbName`, `isLocalDbHost` and the other URL callers in `dbWorkers.ts` need no change, and
 * Prisma and node-postgres both read `host=` as the socket directory. The empty-host form (`postgresql://holger@/db?...`) is not
 * accepted: `new URL` throws on it.
 *
 * Anywhere else (a machine without that socket: macOS, a dev box with Postgres on TCP only, a CI lane) the default stays the
 * TCP URL it has always been. `TEST_DATABASE_URL`, when set, wins as before, and it is the escape hatch: the socket's existence
 * does not prove that `holger` may log in over it (a socket with `peer` and no map for the OS user refuses). A host whose socket
 * exists but does not admit `holger` sets `TEST_DATABASE_URL` to its TCP URL. The file name carries the default port 5432; a
 * cluster on another port has another socket file, which this does not look for (set `TEST_DATABASE_URL` there too).
 *
 * Imports nothing above `shared`, and only `node:fs`: `vitest.config.ts` and `dbWorkers.ts` both ask it. The merge train does NOT:
 * `scripts/merge-train-test.mjs` keeps its own TCP default and refuses a `host=` parameter (`scripts/merge-train5976-boundary.test.ts`).
 */
import { statSync } from 'node:fs';

/** The directory Postgres keeps its unix socket in on a Debian-family host, and the socket file inside it. */
export const PG_SOCKET_DIR = '/var/run/postgresql';
export const PG_SOCKET_FILE = `${PG_SOCKET_DIR}/.s.PGSQL.5432`;

/** The default when there is no socket, and everywhere the socket is absent: today's TCP URL. */
export const TCP_TEST_DB_URL = 'postgresql://holger@localhost:5432/hadron_test';
/** The one accepted socket form. */
export const SOCKET_TEST_DB_URL = `postgresql://holger@localhost/hadron_test?host=${PG_SOCKET_DIR}`;

export interface DefaultTestDbUrlOptions {
  /** The environment to read `TEST_DATABASE_URL` from. Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Whether the socket file exists. Default: look at {@link PG_SOCKET_FILE}. */
  socketExists?: boolean;
}

/** `TEST_DATABASE_URL` when set; else the socket URL when the socket exists; else the TCP URL. */
export function defaultTestDbUrl(opts: DefaultTestDbUrlOptions = {}): string {
  const env = opts.env ?? process.env;
  const set = env.TEST_DATABASE_URL;
  if (set !== undefined) return set;
  return (opts.socketExists ?? socketFileExists()) ? SOCKET_TEST_DB_URL : TCP_TEST_DB_URL;
}

/** A unix socket at `path` (the shell scripts test `-S`: a regular file of that name is not a socket). */
export function socketFileExists(path: string = PG_SOCKET_FILE): boolean {
  try { return statSync(path).isSocket(); } catch { return false; }
}

/**
 * The TCP form of a harness URL, for a test that logs in as a role other than `holger` with a password (a throwaway owner, serve or
 * rewrap role). The socket form cannot do it: `peer` authentication admits the operating-system user only, so every other role is
 * refused over the socket (`Peer authentication failed for user ...`, merge train 250, #8236). A URL with no `host=` parameter is
 * returned as it is, so CI's TCP URLs and a TCP `TEST_DATABASE_URL` are untouched; a socket URL loses `host=` and takes port 5432
 * when it names none. Roles with a password reach the same cluster over TCP on loopback, by SCRAM.
 */
export function tcpFormOf(url: string): string {
  const u = new URL(url);
  if (!u.searchParams.has('host')) return url;
  u.searchParams.delete('host');
  if (u.port === '') u.port = '5432';
  return u.toString();
}
