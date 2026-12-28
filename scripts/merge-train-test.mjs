/** Test/bisect decisions for #5905. Side effects are injected: a suite runs on a built worktree, and rebuild creates a fresh subset on the same base. */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, mkdtempSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { safeDiagnostic } from './merge-train-diagnostic.mjs';
import { trainGitEnv } from './merge-train.mjs';

const UNHANDLED_REPORTER = fileURLToPath(new URL('./merge-train-unhandled-reporter.mjs', import.meta.url));

/*
 * #5976 item 4: the execution boundary. Every command the batch controls (pnpm install with its lifecycle scripts, prisma
 * generate, the typecheck and Vitest, which load the batch's own config and code) runs inside bubblewrap, never with the
 * operator's identity around it:
 * - a new user, PID, IPC and UTS namespace, killed with the train process;
 * - an empty tmpfs over /home and /run, so the operator's HOME (the git credential helper and gh token, ~/.aws, the
 *   agent account directories, every dotfile), the runtime sockets under /run/user and the SSH agent are not there to read;
 * - read-only: /usr and /etc, the Node runtime, Corepack's package-manager cache, this script (the side reporter), the
 *   repository's common git directory and the worktree's own .git file, bound over the writable worktree so the batch can
 *   neither rewrite nor replace it (every git the operator runs later in that worktree, the push included, follows it);
 * - writable: the worktree under test and the run's own temporary directory (also its /tmp and TMPDIR), which holds the
 *   run's own pnpm store, so nothing the batch writes there reaches an install outside the sandbox;
 * - no capabilities (--cap-drop ALL), an allow-listed environment (SUITE_ENV_PASSED plus what the runner sets),
 *   GIT_CONFIG_NOSYSTEM, and HOME set to the empty sandbox home, so no inherited token, socket or credential helper
 *   reaches the batch.
 * Before any of it runs, `establishBoundary` refuses when the boundary cannot be shown to hold: no bwrap, a bound path
 * that would expose a whole directory of the operator's HOME, user namespaces refused, the probe can still see the
 * operator's HOME, environment or a git credential setting (or cannot read the git configuration), or the test database
 * URL carries a password or points off this host, or its role reaches beyond the test databases (#8028). What stays reachable is the residual access, stated in
 * scripts/merge-train.md: the network namespace (the test Postgres as its local role, the package registry, every
 * loopback service and abstract unix socket of the host), and /etc and /usr read-only.
 */
export const DEFAULT_BWRAP = '/usr/bin/bwrap';
const SANDBOX_HOME = '/home/sandbox';
/** Operator variables passed into the sandbox by name: locale and time zone only. Everything else is set by the runner. */
const SUITE_ENV_PASSED = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];
/** Set by the slot wrappers outside the sandbox (test-slot clamps the fork count, hadron-server#7573). */
const SLOT_ENV = ['AMALIT_TEST_MAX_WORKERS', 'HADRON_TEST_MAX_WORKERS'];

/** The allow-listed environment of a suite command: only names from SUITE_ENV_PASSED come from the operator. */
export function suiteEnv(extra, from = process.env) {
  const env = {};
  for (const k of SUITE_ENV_PASSED) if (typeof from[k] === 'string') env[k] = from[k];
  // PATH and HOME stay the operator's for the slot wrappers, which run outside; the sandbox replaces both (sandboxArgs).
  for (const k of ['PATH', 'HOME']) if (typeof from[k] === 'string') env[k] = from[k];
  return { ...env, ...extra };
}

/**
 * The run's own pnpm store, inside the run directory: a store the batch can write must never be one an install outside
 * the sandbox links from, or a lifecycle script could plant code that later runs as the operator. It is removed with the run.
 */
export function runStoreDir(runDir) { return join(runDir, 'pnpm-store'); }

/**
 * The bwrap arguments for one worktree. Mount order matters: the tmpfs over /home is laid first and the binds inside it
 * after, so a bind is never hidden by a later tmpfs (or the reverse). `ro` and `rw` are absolute host paths, bound at the
 * same path; a path that does not exist is skipped (bwrap would refuse it), except the worktree and the run directory.
 */
export function sandboxArgs({ worktree, runDir, gitCommonDir, home = homedir(), from = process.env, nodeDir = dirname(dirname(realpathSync(process.execPath))) }) {
  const corepack = from.COREPACK_HOME || join(home, '.cache', 'node', 'corepack');
  const store = runStoreDir(runDir);
  const ro = [nodeDir, corepack, dirname(fileURLToPath(import.meta.url)), gitCommonDir].filter((p) => p && existsSync(p));
  const args = [
    '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--ro-bind', '/etc', '/etc',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/home', '--tmpfs', '/run', '--dir', SANDBOX_HOME,
  ];
  for (const p of ro) args.push('--ro-bind', p, p);
  // The run directory is also the sandbox's /tmp and TMPDIR: a short path keeps the suite's Postgres socket paths within
  // their limit (merge-train.mjs SOCKET_PATH_MAX_BYTES), and nothing else of the train's TMPDIR is visible.
  // The worktree's .git (a file naming its git directory; a directory in a plain clone) is bound read-only over the writable
  // worktree, after it: a batch that could rewrite it would point every later git of the operator in this worktree (the
  // clean-tree check, the push) at a directory and configuration of its own, outside the sandbox.
  args.push('--bind', worktree, worktree, '--ro-bind', join(worktree, '.git'), join(worktree, '.git'),
    '--bind', runDir, runDir, '--bind', runDir, '/tmp', '--setenv', 'TMPDIR', '/tmp', '--chdir', worktree,
    '--setenv', 'HOME', SANDBOX_HOME, '--setenv', 'PATH', [join(nodeDir, 'bin'), '/usr/local/bin', '/usr/bin', '/bin'].join(':'),
    // pnpm 11 reads pnpm_config_*; without it pnpm puts a store at the root of the worktree's mount, which is the worktree
    // itself inside the sandbox (seen in the #5976 smoke: the clean-tree check then refused the run).
    '--setenv', 'COREPACK_HOME', corepack, '--setenv', 'pnpm_config_store_dir', store, '--setenv', 'npm_config_store_dir', store,
    '--setenv', 'GIT_CONFIG_NOSYSTEM', '1');
  return args;
}

/**
 * The train's own test database role on orca1 (#8028): not a superuser, no CREATEROLE, a member of none of the roles that
 * reach the server's files or programs, and let in by pg_hba only to `postgres` and its own `hadron_train_test*`
 * databases. Its creation is a host step (the role, the base database, the empty template and the pg_hba lines are in
 * scripts/merge-train.md, "The test database role").
 */
/** The batch's own default URL: the train's role and base database (merge-train8028.test.ts pins the literal once). */
export const DEFAULT_TEST_DATABASE_URL = 'postgresql://hadron_train@localhost:5432/hadron_train_test';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '']);
/**
 * The query parameters a test database URL may carry (#8028). Any other one could change who the batch connects as, or
 * where, in one client and not the other (`user`, `options` with a `role`, `dbname`, `host`, a service file), so the role
 * check could judge a role the batch does not use. `connection_limit` is Prisma's; the rest change neither.
 */
const TEST_DATABASE_URL_PARAMS = new Set(['application_name', 'connect_timeout', 'connection_limit', 'sslmode']);
/** The test database URL handed to the batch: passwordless and on this host, or a reason that names no part of it. */
/** A database or role name that means the same to every client: no quoting, no expansion. */
const PLAIN_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export function testDatabaseUrl(from = process.env) {
  const raw = from.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  let url;
  try { url = new URL(raw); } catch { return { ok: false, reason: 'TEST_DATABASE_URL is not a URL' }; }
  if (url.password || ['password', 'sslpassword', 'passfile', 'sslkey'].some((k) => url.searchParams.has(k))) return { ok: false, reason: 'TEST_DATABASE_URL carries a password or a key, which the batch would read' };
  // libpq also takes the host from hostaddr, or from a service entry (service, servicefile), which may carry a password too
  // (#8083 item 2). node-postgres ignores them today; the URL is refused before a client that reads them is ever used.
  // #8127 item 3 (the train owner's nod on the issue): libpq parameters that name files (sslcert, sslrootcert, sslcrl) or pass
  // server settings (options) are refused too, for hygiene: none is a secret in the URL, but the batch has no use for them.
  if (['sslcert', 'sslrootcert', 'sslcrl', 'options'].some((k) => url.searchParams.has(k))) return { ok: false, reason: 'TEST_DATABASE_URL carries a parameter that names a file or passes server settings (sslcert, sslrootcert, sslcrl, options)' };
  if (!LOOPBACK.has(url.hostname) || ['host', 'hostaddr', 'service', 'servicefile'].some((k) => url.searchParams.has(k))) return { ok: false, reason: 'TEST_DATABASE_URL names a database host other than this one, or a parameter that can (host, hostaddr, service, servicefile)' };
  const unknown = [...new Set(url.searchParams.keys())].filter((k) => !TEST_DATABASE_URL_PARAMS.has(k));
  if (unknown.length) return { ok: false, reason: `TEST_DATABASE_URL carries ${unknown.length} query parameter${unknown.length === 1 ? '' : 's'} outside ${[...TEST_DATABASE_URL_PARAMS].join(', ')}` };
  // The role is checked by name (testRoleReach): a URL without one would leave it to each client's default.
  if (!url.username) return { ok: false, reason: 'TEST_DATABASE_URL names no role' };
  // Plain names only (BLIND F1 on #8218): psql expands a database name that holds "=" or a URI as a connection string, so
  // the check could connect as another role than the batch does; a plain name is one database and one role everywhere.
  let names;
  try { names = [decodeURIComponent(url.username), decodeURIComponent(url.pathname.replace(/^\//, ''))]; } catch { names = ['', '']; }
  if (!names.every((n) => PLAIN_NAME.test(n))) return { ok: false, reason: 'TEST_DATABASE_URL names a role or database that is not a plain name (lower-case letters, digits, underscores)' };
  return { ok: true, url: raw };
}

/**
 * The empty database the batch's schema templates are built from (#8028), handed to the suite as
 * AMALIT_TEST_EMPTY_TEMPLATE (src/shared/test/schemaTemplate.ts). pgvector is not a trusted extension, so a role that is
 * not a superuser cannot create it in a template0 copy; the host step creates this template with it already installed.
 */
export function testEmptyTemplate(from = process.env) {
  const name = from.TEST_EMPTY_TEMPLATE ?? 'hadron_train_empty';
  return PLAIN_NAME.test(name) ? { ok: true, name } : { ok: false, reason: 'TEST_EMPTY_TEMPLATE is not a plain database name (lower-case letters, digits, underscores)' };
}

/**
 * What the role can become: the attributes of every role it is a member of (itself included), since it can SET ROLE to
 * any of them, and the names of those roles. The train's role is a member of none: any membership is refused, not only
 * the predefined roles known to reach (BLIND F2 on #8218: pg_signal_backend, pg_maintain, pg_monitor and the rest each
 * reach other roles' sessions or tables). pg_database_owner is left out: it is the owner of the current database, which
 * the role is by design, and grants nothing beyond that. A superuser is a member of every role. And every grant on a
 * server parameter to the role, a role it is in or PUBLIC, but the one the host step makes (SET session_replication_role).
 */
export const ROLE_REACH_SQL = `SELECT json_build_object(
  'superuser', coalesce(bool_or(rolsuper), false),
  'createrole', coalesce(bool_or(rolcreaterole), false),
  'replication', coalesce(bool_or(rolreplication), false),
  'bypassrls', coalesce(bool_or(rolbypassrls), false),
  'memberships', coalesce(array_agg(rolname ORDER BY rolname) FILTER (WHERE rolname <> session_user AND rolname <> 'pg_database_owner'), '{}'),
  'parameters', coalesce((SELECT array_agg(DISTINCT a.parname ORDER BY a.parname) FROM pg_parameter_acl a, aclexplode(a.paracl) x
    WHERE (x.grantee = 0 OR pg_has_role(session_user, x.grantee, 'MEMBER'))
      AND NOT (a.parname = 'session_replication_role' AND x.privilege_type = 'SET')), '{}'))
FROM pg_roles WHERE pg_has_role(session_user, oid, 'MEMBER')`;

/**
 * #8028: the batch shares the host's network, so the test database role is the whole of its reach into the cluster. A
 * superuser runs programs and reads or writes files as the cluster's OS user and reaches every database; CREATEROLE could
 * grant itself more (before PostgreSQL 16, any role but a superuser); REPLICATION streams the whole cluster. The check
 * connects as the URL's role, from outside the sandbox, with no PG* variable of the operator, and refuses unless it
 * reads an answer that says none of them. Returns `{ ok: true }` or `{ ok: false, reason }`; the reason names attributes
 * and roles of PostgreSQL, never a part of the URL.
 */
export function testRoleReach(databaseUrl, { run = spawnSync, from = process.env } = {}) {
  const url = new URL(databaseUrl);
  // Connection fields as separate arguments: libpq refuses Prisma's connection_limit in a URI, and nothing else of the
  // URL (testDatabaseUrl allows only parameters that change neither the role nor the server) needs to reach psql.
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  // In the environment, not -U/-d: libpq never expands PGDATABASE as a connection string (BLIND F1 on #8218).
  const env = { PATH: from.PATH ?? '/usr/bin:/bin', PGUSER: decodeURIComponent(url.username),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres', ...(host ? { PGHOST: host } : {}), ...(url.port ? { PGPORT: url.port } : {}) };
  const args = ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-w', '-c', ROLE_REACH_SQL];
  const r = run('psql', args, { encoding: 'utf8', env, timeout: 30_000 });
  if (r.status !== 0) return { ok: false, reason: `cannot check the test database role (psql exit ${r.status ?? r.signal ?? 'unknown'})` };
  let seen;
  try { seen = JSON.parse(String(r.stdout).trim()); } catch { /* handled below */ }
  if (seen === null || typeof seen !== 'object' || Array.isArray(seen) || !Array.isArray(seen.memberships) ||
    !seen.memberships.every((n) => typeof n === 'string') || !Array.isArray(seen.parameters) || !seen.parameters.every((n) => typeof n === 'string') ||
    !['superuser', 'createrole', 'replication', 'bypassrls'].every((k) => typeof seen[k] === 'boolean')) {
    return { ok: false, reason: 'cannot check the test database role (no readable answer)' };
  }
  // A superuser is a member of every role: name a few, count the rest.
  const shown = seen.memberships.slice(0, 5).map((n) => `membership of ${n}`);
  const reach = [
    seen.superuser && 'SUPERUSER',
    seen.createrole && 'CREATEROLE',
    seen.replication && 'REPLICATION',
    seen.bypassrls && 'BYPASSRLS',
    ...shown,
    seen.memberships.length > shown.length && `${seen.memberships.length - shown.length} more membership(s)`,
    // SECURITY F2 on #8218: a parameter grant beyond SET session_replication_role (the host step's one), ALTER SYSTEM on
    // one among them, which reaches the whole cluster at its next reload.
    ...seen.parameters.map((n) => `a grant on parameter ${n}`),
  ].filter(Boolean);
  return reach.length ? { ok: false, reason: `the test database role reaches beyond the test databases: ${reach.join(', ')}` } : { ok: true };
}

/**
 * The roles the reach query would refuse, were the batch to log in as one of them (#8236): every role that can log in and
 * has one of the attributes ROLE_REACH_SQL refuses (superuser, CREATEROLE, REPLICATION, BYPASSRLS) or is a member of any
 * role, but the one the URL names. Read as that role from pg_roles, which lists every role. A role that cannot log in is
 * left out: the server refuses it whatever pg_hba says. Run against a real catalog by scripts/merge-train8236.test.ts.
 */
export const LOGIN_ROLES_SQL = `SELECT coalesce(json_agg(r.rolname ORDER BY r.rolname), '[]'::json) FROM pg_roles r
  WHERE r.rolname <> session_user AND r.rolcanlogin
    AND (r.rolsuper OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))`;
/**
 * What psql says when the server or the client refuses a login: a refusal, not an error. psql prints no SQLSTATE for a
 * connection that failed (checked on PostgreSQL 17, also with PGVERBOSITY=verbose), so this is the text of the messages:
 * the client's "no password supplied", and the server's refusals (no pg_hba entry, an explicit reject, a failed password, a
 * role that may not log in). A server that words them in another language (lc_messages) is not recognised and refuses the
 * train: a loud failure, never a pass.
 */
const LOGIN_REFUSED = /^psql: error: connection to server .* failed: (fe_sendauth: no password supplied|FATAL:  (password authentication failed for user|no pg_hba\.conf entry|pg_hba\.conf rejects connection|role ".*" is not permitted to log in|peer authentication failed for user))/;
/** No server accepts connections at this address: the batch cannot connect there either. Not a refusal of a login. */
const NOT_LISTENING = /Connection refused|Cannot assign requested address|Network is unreachable|Address family not supported/i;
/** Every loopback address the batch can connect to: libpq tries the next address of a name only when a connection fails, never after a refusal, and pg_hba judges each address on its own. */
const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1'];
/** The whole probe's time, over every role, address and database; a probe that is not done by then refuses the train. */
const LOOPBACK_PROBE_BUDGET_MS = 120_000;

/**
 * #8236 (step 3 of #8028): the check above bounds the role the URL names, but the batch shares the host's network and can
 * open a connection of its own as any role pg_hba admits from loopback without a password (on orca1 it was `holger`, a
 * superuser, by `trust`). Before the batch, try that login as each role the reach query would refuse: on both loopback
 * addresses, `127.0.0.1` and `::1`, whatever host the URL names (a rejected `::1` must not hide a `trust` on `127.0.0.1`), `psql -w` (never a prompt),
 * a bounded time, an environment of the connection fields only (no PG* variable of the operator, and the password, service,
 * certificate and Kerberos sources that libpq finds through the user's home pointed at nothing), the password-less form
 * the batch has. Refuses when any of them connects, naming up to five roles and no part of the URL. Anything but a refusal
 * for want of a password or a rule refuses too (the role list unreadable, a timeout, the server down, a message not
 * recognised): the train does not pass on a probe that did not answer. An address where nothing listens is skipped, but at
 * least one address must have answered. Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function testLoopbackLogins(databaseUrl, { run = spawnSync, from = process.env, now = Date.now } = {}) {
  let url, urlRole, urlDb;
  try {
    url = new URL(databaseUrl);
    urlRole = decodeURIComponent(url.username);
    urlDb = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres';
  } catch { return { ok: false, reason: 'cannot check which roles log in from loopback without a password (the test database URL is not readable)' }; }
  if (!urlRole) return { ok: false, reason: 'cannot check which roles log in from loopback without a password (the URL names no role)' };
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  // Both, whatever the URL names: pg_hba judges each separately and the batch picks its own (SECURITY F1 on #8396).
  const addresses = LOOPBACK_ADDRESSES;
  const started = now();
  const envFor = (user, database, address) => ({ PATH: from.PATH ?? '/usr/bin:/bin', LC_ALL: 'C', PGUSER: user, PGDATABASE: database, PGCONNECT_TIMEOUT: '5',
    PGPASSFILE: '/nonexistent/pgpass', PGSERVICEFILE: '/nonexistent/pg_service.conf', PGSYSCONFDIR: '/nonexistent',
    PGSSLCERT: '/nonexistent/postgresql.crt', PGSSLKEY: '/nonexistent/postgresql.key', PGSSLROOTCERT: '/nonexistent/root.crt', PGGSSENCMODE: 'disable',
    ...(address ? { PGHOST: address } : {}), ...(url.port ? { PGPORT: url.port } : {}) });
  const psql = (user, database, address, sql) => run('psql', ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-w', '-c', sql], { encoding: 'utf8', env: envFor(user, database, address), timeout: 15_000 });
  const listed = psql(urlRole, urlDb, host || undefined, LOGIN_ROLES_SQL);
  if (listed.status !== 0) return { ok: false, reason: `cannot check which roles log in from loopback without a password (psql exit ${listed.status ?? listed.signal ?? 'unknown'})` };
  let roles;
  try { roles = JSON.parse(String(listed.stdout).trim()); } catch { /* handled below */ }
  if (!Array.isArray(roles) || !roles.every((n) => typeof n === 'string' && n.length > 0)) return { ok: false, reason: 'cannot check which roles log in from loopback without a password (no readable answer)' };
  const admitted = [];
  let answered = false;
  for (const role of roles.filter((n) => n !== urlRole)) {
    // `postgres` and the URL's database: pg_hba may admit a role to one and not the other.
    probing: for (const address of addresses) {
      for (const database of new Set(['postgres', urlDb])) {
        if (now() - started > LOOPBACK_PROBE_BUDGET_MS) return { ok: false, reason: 'cannot check that no other role logs in from loopback without a password (the probe did not finish in time)' };
        const r = psql(role, database, address, 'SELECT 1');
        if (r.status === 0) { answered = true; admitted.push(role); break probing; }
        const err = String(r.stderr);
        if (typeof r.status === 'number' && LOGIN_REFUSED.test(err)) { answered = true; continue; }
        if (typeof r.status === 'number' && NOT_LISTENING.test(err) ) break;
        return { ok: false, reason: `cannot check that no other role logs in from loopback without a password (the probe for one role ended with psql exit ${r.status ?? r.signal ?? 'unknown'}, not a refusal)` };
      }
    }
  }
  if (roles.some((n) => n !== urlRole) && !answered) return { ok: false, reason: 'cannot check that no other role logs in from loopback without a password (no loopback address answered)' };
  if (!admitted.length) return { ok: true };
  // The names go into receipts: only a plain name is shown, any other is counted.
  const plain = admitted.filter((n) => /^[A-Za-z0-9_.$-]{1,63}$/.test(n)).slice(0, 5);
  const hidden = admitted.length - plain.length;
  const named = [plain.join(', '), hidden > 0 && `${hidden}${plain.length ? ' more' : ''} with a name not shown`].filter(Boolean).join(' and ');
  return { ok: false, reason: `the local Postgres admits ${admitted.length === 1 ? 'a role that reaches' : `${admitted.length} roles that reach`} beyond the test databases from loopback without a password: ${named}` };
}

/** Inside the sandbox: what of the operator's identity can still be seen. Prints one JSON line; names only, never values. */
export const PROBE = `
const fs = require('node:fs'), cp = require('node:child_process');
// The lists come on stdin: a HOME with many entries would not fit in one argument (E2BIG, #8083 item 7).
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const [paths, allowed] = [input.paths, new Set(input.allowed)];
// Every git setting the batch can read that carries or fetches a credential: a helper, an extra header, a URL with userinfo.
const git = cp.spawnSync('git', ['config', '--get-regexp', '^(credential\\\\.|http\\\\..*(extraheader|proxy)$|remote\\\\..*(url|proxy)$|url\\\\.|core\\\\.(sshcommand|askpass)$)'], { encoding: 'utf8' });
// 1 is "no match"; anything else (a bad config line, dubious ownership, a failed include) means the settings were not read.
const lines = git.status === 0 ? git.stdout.split('\\n').filter(Boolean) : [];
process.stdout.write(JSON.stringify({
  visible: paths.filter((forms) => forms.some((p) => { try { fs.lstatSync(p); return true; } catch { return false; } })).length,
  env: Object.keys(process.env).filter((k) => !allowed.has(k)).sort(),
  helper: lines.some((l) => /^(credential\\.|http\\..*extraheader |core\\.(sshcommand|askpass) )/i.test(l) || /:\\/\\/[^/\\s]*@/.test(l)),
  gitUnread: git.status !== 0 && git.status !== 1,
  home: process.env.HOME,
}));
`;

/**
 * Establish the boundary for this run, or say why it cannot be. Returns `{ ok: true, isolate }`, where `isolate(command,
 * args, worktree)` gives the [command, args] that run `command` inside the sandbox for that worktree, or `{ ok: false,
 * reason }`. The reason names files and variables by count or name only, never a value.
 */
export function establishBoundary({ worktree, runDir, bwrap = DEFAULT_BWRAP, home = homedir(), from = process.env, run = spawnSync, roleReach = testRoleReach, loopbackLogins = testLoopbackLogins }) {
  // #8127 item 9 (nod on the issue): the run directory is bound over the sandbox's /tmp, so a worktree under /tmp would be hidden
  // and the sandbox would fail with a reason that blames user namespaces; refuse it with its own reason instead.
  // Only the real bubblewrap mounts it: a stand-in a test names (any other `bwrap`) mounts nothing over /tmp.
  let realWorktree;
  try { realWorktree = realpathSync(worktree); } catch { realWorktree = worktree; }
  if (bwrap === DEFAULT_BWRAP && [worktree, realWorktree].some((w) => w === '/tmp' || w.startsWith('/tmp/'))) {
    return { ok: false, reason: 'no execution boundary: the worktree is under /tmp, which the sandbox replaces with the run directory; build it elsewhere (set TMPDIR to a directory outside /tmp)' };
  }
  if (!existsSync(bwrap)) return { ok: false, reason: `no execution boundary: bubblewrap is not installed at ${bwrap}` };
  // Like every git of the train: no fsmonitor and no untracked cache, as command-line configuration (#8107).
  const common = run('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', env: trainGitEnv(from) });
  const gitCommonDir = common.status === 0 ? common.stdout.trim() : '';
  if (!isAbsolute(gitCommonDir)) return { ok: false, reason: 'no execution boundary: cannot find the worktree\'s git directory' };
  const args = (wt) => sandboxArgs({ worktree: wt, runDir, gitCommonDir, home, from });
  // HOME and every bound path are judged in both spellings, as written and as real paths (#8083 item 8, SECURITY F1-F3):
  // bubblewrap mounts what a link leads to at the path as written, so either spelling of a bound path may be the one that
  // lands in, or carries, the operator's HOME.
  let realHome, bound;
  try { realHome = realpathSync(home); }
  catch { return { ok: false, reason: 'no execution boundary: cannot resolve the operator\'s home directory to its real path' }; }
  // sandboxArgs binds only paths that exist, so each bound source resolves unless it vanished in between.
  try { bound = args(worktree).flatMap((a, i, all) => (['--ro-bind', '--bind'].includes(all[i - 1] ?? '') ? [[...new Set([a, realpathSync(a)])]] : [])); }
  catch { return { ok: false, reason: 'no execution boundary: cannot resolve a bound path to its real path' }; }
  const homes = [...new Set([home, realHome])];
  const within = (base, p) => { const r = relative(base, p); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
  // A bind at HOME or one level below it (a dotdir such as ~/.local or ~/.config) would hand the batch every sibling the
  // operator keeps there, and the HOME probe below passes such a directory through, so it is refused here instead; so is
  // a bind of a directory that contains HOME.
  // #8127 item 8 (nod on the issue): a bound path whose real path is the real path of a direct entry of HOME is refused too, so
  // a HOME entry that is itself a link out, named through another link, cannot be bound unseen (#8115 SECURITY F4).
  const entryReals = new Set();
  try { for (const e of readdirSync(realHome)) { try { entryReals.add(realpathSync(join(realHome, e))); } catch { /* a dangling entry has no real path */ } } }
  catch { /* the listing below reports it */ }
  const atHome = (forms) => forms.some((b) => homes.some((h) => (within(h, b) && relative(h, b).split(sep).filter(Boolean).length < 2) || within(b, h)));
  const shallow = bound.filter((forms) => atHome(forms) || forms.some((b) => entryReals.has(b)));
  // #8280 item 4: the two refusals keep their own reasons: a path that IS (or contains) HOME or a direct entry of it, and one whose
  // real path is a direct entry's real path (a HOME entry that is a link out resolves to it). The set of refused paths is the same as before the split.
  if (shallow.length) {
    const atHomeCount = shallow.filter(atHome).length, sameRealCount = shallow.length - atHomeCount;
    const plural = (n, one, many) => `${n} bound path${n === 1 ? ' ' + one : 's ' + many}`;
    const parts = [
      atHomeCount && `${plural(atHomeCount, 'is', 'are')} the operator's home directory or a direct entry of it, or contain${atHomeCount === 1 ? 's' : ''} it`,
      sameRealCount && `${plural(sameRealCount, 'resolves', 'resolve')} to the same real path as a direct entry of the operator's home directory`,
    ].filter(Boolean);
    return { ok: false, reason: `no execution boundary: ${parts.join('; ')}` };
  }
  // Every entry of the operator's HOME must be invisible, except the directories a bind passes through on its way down.
  let entries;
  try { entries = readdirSync(realHome); }
  catch { return { ok: false, reason: 'no execution boundary: cannot list the operator\'s home directory to probe it' }; }
  const passedThrough = (forms) => bound.some((bf) => bf.some((b) => forms.some((p) => b === p || b.startsWith(`${p}${sep}`))));
  // Each entry is probed in both spellings of HOME, and counts as visible when either is (#8083 BLIND F1).
  const hidden = entries.map((e) => homes.map((h) => join(h, e))).filter((forms) => !passedThrough(forms));
  const allowed = [...new Set([...SUITE_ENV_PASSED, 'PATH', 'HOME', 'TMPDIR', 'PWD', 'COREPACK_HOME', 'pnpm_config_store_dir', 'npm_config_store_dir', 'GIT_CONFIG_NOSYSTEM', ...SLOT_ENV])];
  const probe = run(bwrap, [...args(worktree), '--', realpathSync(process.execPath), '-e', PROBE],
    { encoding: 'utf8', input: JSON.stringify({ paths: hidden, allowed }), env: suiteEnv({}, from), timeout: 60_000 });
  if (probe.status !== 0) return { ok: false, reason: `no execution boundary: the bubblewrap probe did not run (exit ${probe.status ?? probe.signal ?? 'unknown'}); user namespaces may be refused on this host` };
  let seen;
  try { seen = JSON.parse(probe.stdout); } catch { /* handled below */ }
  if (seen === null || typeof seen !== 'object' || Array.isArray(seen)) return { ok: false, reason: 'no execution boundary: the bubblewrap probe gave no readable answer' };
  const leaks = [
    seen.visible > 0 && `${seen.visible} entr${seen.visible === 1 ? 'y' : 'ies'} of the operator's home directory`,
    seen.env?.length > 0 && `environment variables ${seen.env.join(', ')}`,
    seen.helper === true && 'a git credential setting (a helper, an extra header, a proxy or URL with userinfo, an SSH command or askpass)',
    seen.gitUnread !== false && 'a git configuration the probe could not read',
    seen.home !== SANDBOX_HOME && 'the operator\'s HOME',
  ].filter(Boolean);
  if (!Array.isArray(seen.env) || typeof seen.visible !== 'number' || leaks.length) {
    return { ok: false, reason: `no execution boundary: inside the sandbox the batch could still reach ${leaks.join('; ') || 'an unknown part of the operator'}` };
  }
  // The batch shares the host's network, so the test database URL it is handed must hold no secret and name no other host.
  const db = testDatabaseUrl(from);
  if (!db.ok) return { ok: false, reason: `no execution boundary: ${db.reason}` };
  // ...and its role must reach no further than the test databases (#8028).
  const role = roleReach(db.url, { from });
  if (!role?.ok) return { ok: false, reason: `no execution boundary: ${typeof role?.reason === 'string' ? role.reason : 'cannot check the test database role'}` };
  // ...and no other role that would reach further may log in from loopback without a password (#8236).
  const logins = loopbackLogins(db.url, { from });
  if (!logins?.ok) return { ok: false, reason: `no execution boundary: ${typeof logins?.reason === 'string' ? logins.reason : 'cannot check the roles that log in from loopback'}` };
  const empty = testEmptyTemplate(from);
  if (!empty.ok) return { ok: false, reason: `no execution boundary: ${empty.reason}` };
  return { ok: true, databaseUrl: db.url, emptyTemplate: empty.name, isolate: (command, cmdArgs, wt) => [bwrap, [...args(wt), '--', command, ...cmdArgs]] };
}

/** The most of a batch-written file the operator reads: a whole-suite JSON report is tens of MB. */
export const BATCH_FILE_MAX_BYTES = 512 * 1024 * 1024;
const BATCH_FILE_CHUNK_BYTES = 1024 * 1024;
/**
 * #5976 item 4: read a file the batch wrote, or undefined (which fails closed). The batch can plant a symbolic link to an
 * operator file, a FIFO that would block the read forever, or a file too large to hold, so the read follows no link,
 * never waits, and accepts only a regular file of at most `maxBytes` (BATCH_FILE_MAX_BYTES unless a caller says less).
 * The cap counts the bytes read, in chunks to the end of the file, not the size fstat reported (#8083 items 1 and 6): a
 * file that grows after the fstat is still held to it, and the read buffer is one chunk, not the file's reported size
 * (what was read is held until the end, so a file at the cap is held in full, then once more as the string).
 * O_NOFOLLOW covers the last component only; the directories above it are the run directory, a bind point the batch
 * cannot replace.
 */
export function readBatchFile(path, maxBytes = BATCH_FILE_MAX_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('readBatchFile: maxBytes must be a non-negative integer');
  let fd;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const chunk = Buffer.allocUnsafe(Math.min(BATCH_FILE_CHUNK_BYTES, maxBytes + 1));
    const parts = [];
    let total = 0;
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      total += n;
      if (total > maxBytes) return undefined;
      parts.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(parts, total).toString('utf8');
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** A command owns only its direct child and never signals any other process. */
export function execSuiteCommand(command, args, { cwd, env, report, unhandledReportPath }) {
  // Do not accept a report or sidecar left by an earlier invocation. A cleanup failure (permissions, a directory at the
  // path) is a structured runner error, not an exception, and nothing runs after it (#6011 blind F1).
  for (const path of [report, unhandledReportPath]) {
    if (!path) continue;
    try { rmSync(path, { force: true }); }
    catch (e) { return { code: 1, cleanupError: `cannot clear ${path}: ${e instanceof Error ? e.message : String(e)}`, stderr: '' }; }
  }
  const child = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  // Both files are written by the batch, in a directory it can write: read them as a file it made, never through a link.
  const contents = report ? readBatchFile(report) : undefined;
  const unhandledReport = unhandledReportPath ? readBatchFile(unhandledReportPath) : undefined;
  // An exit status of null (signal, spawn error) is passed on as null: it is unknown, never a test failure's exit 1.
  return { code: child.status, signal: child.signal ?? undefined, report: contents, unhandledReport, stdout: child.stdout ?? '', stderr: child.stderr ?? '', error: child.error?.message };
}

/** #6482: how long a suite may go without a new result before it is reported as stalled. Chosen at 15 minutes: a whole one-PR suite took about 19 minutes on 2026-12-14, so no single file's wait comes close; `--stall-seconds` changes it. */
export const DEFAULT_STALL_SECONDS = 900;
const PROGRESS_POLL_MS = 5000;
const STALL_KILL_GRACE_MS = 10000;
const FORCE_FINISH_MS = 2000;
const STDIO_MAX_BYTES = 128 * 1024 * 1024;

/** The latest time a `Date` holds: past it `toISOString()` throws, so the record's time reads as absent (#9002). */
const MAX_DATE_MS = 8.64e15;

/** One progress record of the reporter, or undefined if it is not exactly that shape (a batch wrote it: trust nothing in it). */
export function readProgress(path) {
  const text = readBatchFile(path);
  if (text === undefined) return undefined;
  let p;
  try { p = JSON.parse(text); } catch { return undefined; }
  if (!p || p.version !== 1 || !Number.isSafeInteger(p.total) || !Number.isSafeInteger(p.finished) || !Number.isSafeInteger(p.tests) || !Array.isArray(p.open)) return undefined;
  if (p.total < 0 || p.finished < 0 || p.tests < 0) return undefined;
  const names = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 1000) : []);
  if (p.finished > p.total) return undefined;
  return { total: p.total, finished: p.finished, tests: p.tests, open: names(p.open), running: names(p.running), updatedAt: Number.isSafeInteger(p.updatedAt) && p.updatedAt > 0 && p.updatedAt <= MAX_DATE_MS ? p.updatedAt : undefined };
}

/** A file name from the batch, as printable text for one line: printable ASCII only, and short. */
export function shownName(name, worktree) {
  const prefix = worktree ? `${worktree.replace(/\/$/, '')}/` : '';
  const short = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  return short.replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
}

/**
 * #6482: `execSuiteCommand` for the suite step, as a promise, and with a watchdog. While the suite runs it reads the
 * progress file of the reporter every `pollMs`; the operator's clock, not the batch's, says when the last result came
 * in. A run with no new result for `stallMs` is stopped and returned with `stalled` set (the progress it had reached,
 * and its open files); it is never a pass, whatever the batch wrote. The watchdog keeps the boundary of #5976: it signals
 * only the command it started (SIGTERM, then SIGKILL after a grace), never another process, and what it reads is the
 * batch's file in the run directory through `readBatchFile`. Without `stallMs` it is `execSuiteCommand`.
 * `waitForFirstProgress` starts the clock only once the reporter has written (a slot wrapper may wait for a free slot first).
 */
export function execSuiteCommandWatched(command, args, { cwd, env, report, unhandledReportPath, progressPath, stallMs, pollMs = PROGRESS_POLL_MS, killGraceMs = STALL_KILL_GRACE_MS, waitForFirstProgress = false, onProgress, now = Date.now }) {
  if (!stallMs || !progressPath) return Promise.resolve(execSuiteCommand(command, args, { cwd, env, report, unhandledReportPath }));
  for (const path of [report, unhandledReportPath, progressPath]) {
    if (!path) continue;
    try { rmSync(path, { force: true }); }
    catch (e) { return Promise.resolve({ code: 1, cleanupError: `cannot clear ${path}: ${e instanceof Error ? e.message : String(e)}`, stderr: '' }); }
  }
  return new Promise((resolve) => {
    let child;
    try { child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ code: null, stdout: '', stderr: '', error: e instanceof Error ? e.message : String(e) }); return; }
    const out = [], errOut = [];
    let bytes = 0, overflow = false, stalled, spawnError, settled = false;
    const collect = (into) => (chunk) => {
      bytes += chunk.length;
      if (bytes > STDIO_MAX_BYTES) { if (!overflow) { overflow = true; child.kill('SIGKILL'); } return; }
      into.push(chunk);
    };
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(errOut));
    child.on('error', (e) => { spawnError = e; });
    let seen, signature, changedAt = now(), killTimer, forceTimer;
    const poll = () => {
      const p = readProgress(progressPath);
      if (p) {
        const sig = `${p.finished}/${p.tests}/${p.total}`;
        if (!seen || sig !== signature) { signature = sig; changedAt = now(); try { onProgress?.(p); } catch { /* a printer must not end the run */ } }
        seen = p;
      }
      const idle = now() - changedAt;
      // Before the reporter's first record the run may be a slot wait or a slow start: it gets three times the time (twelve
      // under a slot wrapper, which may wait for a free slot). A copy of the scripts whose reporter predates this one writes
      // no record, so under it a suite longer than that limit is stopped: update the scripts together.
      const limit = seen ? stallMs : stallMs * (waitForFirstProgress ? 12 : 3);
      if (!stalled && idle >= limit) {
        stalled = { idleSeconds: Math.round(idle / 1000), limitSeconds: Math.round(limit / 1000), finished: seen?.finished ?? 0, tests: seen?.tests ?? 0, total: seen?.total ?? 0, open: seen?.open ?? [], running: seen?.running ?? [], started: seen !== undefined };
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          // A descendant that outlived the child can hold its pipes open, so `close` may never come: stop waiting for it.
          forceTimer = setTimeout(() => finish(child.exitCode, child.signalCode), FORCE_FINISH_MS);
        }, killGraceMs);
      }
    };
    const timer = setInterval(poll, pollMs);
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      child.stdout.destroy(); child.stderr.destroy();
      const contents = report ? readBatchFile(report) : undefined;
      const unhandledReport = unhandledReportPath ? readBatchFile(unhandledReportPath) : undefined;
      const error = spawnError?.message ?? (overflow ? 'maxBuffer exceeded' : undefined);
      resolve({ code, signal: signal ?? undefined, report: contents, unhandledReport, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(errOut).toString('utf8'), error, ...(stalled ? { stalled } : {}) });
    };
    child.on('close', finish);
    // A stalled child that has exited is waited for a moment more, not for ever (a descendant may hold its pipes).
    // The same for a child that ended by itself: its real exit status is returned, not a stall that a leaked descendant's pipes would cause.
    child.on('exit', (code, signal) => { if (!settled) setTimeout(() => finish(code, signal), FORCE_FINISH_MS).unref(); });
  });
}

const wellFormedFailure = (f) => f && typeof f === 'object' && (f.tests === undefined || (Array.isArray(f.tests) && f.tests.every((t) => typeof t === 'string')));
/** A report is consistent: a PASS lists no failure, and every failure record is an object whose tests, if any, are strings. */
const valid = (r) => r && ['PASS', 'FAIL', 'ERROR'].includes(r.status) && Array.isArray(r.failures) &&
  r.failures.every(wellFormedFailure) && (r.status !== 'PASS' || r.failures.length === 0);
const namesFiles = (failures) => failures.length > 0 && failures.every((f) => typeof f.file === 'string' && f.file);
/**
 * The rerun must say what it ran: exactly one record per file, each with a tests array (empty for a collection
 * failure), and a record for every requested file. Extra files are allowed (a reporter may list more); skipped and
 * pending tests are left out of `tests` by runBuiltSuite, so only tests that ran count as executed.
 */
const hasRerunCoverage = (executed, requested) => Array.isArray(executed) &&
  executed.every((x) => x && typeof x.file === 'string' && x.file && Array.isArray(x.tests) && x.tests.every((t) => typeof t === 'string')) &&
  new Set(executed.map((x) => x.file)).size === executed.length &&
  requested.every((file) => executed.some((x) => x.file === file));
/** What `a` fails that `b` does not (per test, or per file for a collection failure). */
const withoutFailures = (a, b) => a.flatMap((f) => {
  const other = b.find((x) => x.file === f.file);
  if (!other) return [f];
  if (!(f.tests ?? []).length) return (other.tests ?? []).length ? [f] : [];
  const tests = f.tests.filter((name) => !(other.tests ?? []).includes(name));
  return tests.length ? [{ file: f.file, tests }] : [];
});
const sameFailures = (a, b) => {
  return a.flatMap((f) => {
    const other = b.find((x) => x.file === f.file);
    if (!other) return [];
    const names = (f.tests ?? []).filter((name) => (other.tests ?? []).includes(name));
    if (names.length) return [{ file: f.file, tests: names }];
    return !(f.tests ?? []).length && !(other.tests ?? []).length ? [{ file: f.file, tests: [] }] : [];
  });
};

/**
 * amalit-server#8136: the sentence a named bisect culprit carries (merge-train.md, "The pnpm store is the run's own"): a subset's
 * result can be skewed by what an earlier subset left in the shared store, so the blame is a hint, not a proof.
 */
export const BISECT_CULPRIT_NOTE = "One PR's blame here is a hint, not a proof: rerun that PR alone before dropping it.";

/**
 * Run a suite; rerun the failing files once. A failure that disappears is a flake; an unreadable or
 * changed failure is an error, never a green result. `rebuild` must recreate the given pinned PRs
 * from batch.base, and reject dropped or moved PRs. It must also accept [] to test the base alone.
 * Nothing here signals processes: the suite runner owns and waits for its own children.
 */
export async function testTrain(batch, { runSuite, rebuild, now = () => performance.now() }) {
  const started = now();
  const result = {
    version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head,
    suite: 'ERROR', wallSeconds: 0, historical: batch.historical, diagnostic: batch.diagnostic === true,
    prs: batch.merged.map(({ number, head }) => ({ number, head })), dropped: batch.dropped,
    failures: [], flaky: [], culprit: null, reason: null,
  };
  const finish = () => { result.wallSeconds = (now() - started) / 1000; return result; };
  const evaluate = async (b) => {
    const first = await runSuite(b, null);
    if (!valid(first)) return { status: 'ERROR', reason: 'suite returned an unreadable result' };
    if (first.status !== 'FAIL') return first;
    if (!namesFiles(first.failures)) {
      return { status: 'ERROR', reason: 'failed suite did not identify failing files' };
    }
    const rerun = await runSuite(b, [...new Set(first.failures.map((f) => f.file))]);
    if (!valid(rerun) || rerun.status === 'ERROR') return { status: 'ERROR', reason: rerun?.stalled ? `failure rerun did not complete: ${rerun.reason}` : 'failure rerun did not complete' };
    if (rerun.status === 'FAIL' && !namesFiles(rerun.failures)) return { status: 'ERROR', reason: 'failure rerun did not identify failing files' };
    const requested = [...new Set(first.failures.map((f) => f.file))];
    if (!hasRerunCoverage(rerun.executed, requested)) return { status: 'ERROR', reason: 'rerun report of executed tests is missing or malformed' };
    if (first.failures.some((f) => {
      const ran = rerun.executed.find((x) => x.file === f.file);
      const fileFailedAgain = rerun.failures.some((x) => x.file === f.file && !(x.tests ?? []).length);
      return (!(f.tests ?? []).length && !ran.tests.length && !fileFailedAgain) || (f.tests ?? []).some((name) => ran.tests.filter((x) => x === name).length !== 1);
    })) return { status: 'ERROR', reason: 'rerun did not run every originally failing test' };
    if (rerun.status === 'PASS') {
      return { status: 'PASS', flaky: first.failures };
    }
    const persistent = sameFailures(first.failures, rerun.failures);
    if (!persistent.length) return { status: 'ERROR', reason: 'rerun failed with different tests' };
    const rerunKnown = sameFailures(rerun.failures, first.failures);
    const signature = (fs) => fs.flatMap((f) => (f.tests?.length ? f.tests.map((t) => `${f.file}\0${t}`) : [`${f.file}\0`])).sort();
    if (JSON.stringify(signature(rerunKnown)) !== JSON.stringify(signature(rerun.failures))) {
      return { status: 'ERROR', reason: 'rerun introduced different failures' };
    }
    const flaky = first.failures.flatMap((f) => {
      const current = persistent.find((x) => x.file === f.file);
      if (!current) return [f];
      const tests = (f.tests ?? []).filter((name) => !(current.tests ?? []).includes(name));
      return tests.length ? [{ file: f.file, tests }] : [];
    });
    return { status: 'FAIL', failures: persistent, flaky };
  };
  try {
    const initial = await evaluate(batch);
    if (initial.status === 'ERROR') { result.reason = initial.reason ?? 'suite failed to run'; return finish(); }
    result.flaky = initial.flaky ?? [];
    if (initial.status === 'PASS') { result.suite = 'PASS'; return finish(); }
    result.suite = 'FAIL';
    result.failures = initial.failures;
    // The base is judged first: what it fails, reliably or intermittently, is not a PR's failure and must not steer the search.
    const baseline = await evaluate(await rebuild([], batch));
    if (baseline.status === 'ERROR') { result.suite = 'ERROR'; result.reason = baseline.reason ?? 'base suite failed to run'; return finish(); }
    const notOnBase = withoutFailures(initial.failures, baseline.status === 'FAIL' ? baseline.failures : []);
    const target = withoutFailures(notOnBase, baseline.flaky ?? []);
    if (!target.length) {
      result.reason = notOnBase.length
        ? 'The original failure is flaky on the base, so no PR can be blamed'
        : 'The original failure also reproduces on the base';
      return finish();
    }
    let candidates = batch.merged;
    let reproducedFailures = target; // the part of the batch failure the selected subset reproduces
    while (candidates.length > 1) {
      const middle = Math.ceil(candidates.length / 2);
      let reproduced = null;
      for (const half of [candidates.slice(0, middle), candidates.slice(middle)]) {
        const built = await rebuild(half, batch);
        const outcome = await evaluate(built);
        if (outcome.status === 'ERROR') { result.suite = 'ERROR'; result.reason = outcome.reason ?? 'bisect suite failed to run'; return finish(); }
        if (outcome.status === 'FAIL' && sameFailures(target, outcome.failures).length) { reproduced = half; reproducedFailures = sameFailures(target, outcome.failures); break; }
      }
      if (!reproduced) { result.reason = 'No half reproduced the original failure: possible interaction or flake'; return finish(); }
      candidates = reproduced;
    }
    if (candidates.length === 1) result.culprit = { number: candidates[0].number, head: candidates[0].head, failures: reproducedFailures, note: BISECT_CULPRIT_NOTE };
    else result.reason = 'No PR in the batch';
    return finish();
  } catch (e) {
    result.suite = 'ERROR';
    result.reason = e instanceof Error ? e.message : String(e);
    return finish();
  }
}

/**
 * #5976 slice C: why a preparation step (install, generate, typecheck) failed, as one printable line: the END of its output
 * (stdout then stderr, where such a tool says why), scrubbed of credentials and escapes and cut to `DIAGNOSTIC_LIMIT`. It goes into the result's
 * `reason`, which the result file and the batch's receipts carry, so it must never hold a secret.
 */
function preparationDiagnostic(r) {
  // A command that never started (not on PATH, no permission) has no stderr; its spawn error and signal are what say why.
  // `tsc` writes its diagnostics to stdout and `pnpm` writes its own to stderr: both are read, stdout first so the END of the
  // text is the stderr, and the tail is what is kept.
  const said = [r?.stdout, r?.stderr, r?.error, r?.signal && `signal ${r.signal}`].filter((x) => typeof x === 'string' && x).join(' ');
  const why = safeDiagnostic(said, { tail: true }).replace(/\s+/g, ' ').trim();
  return why ? `: ${why}` : '';
}

/** Execute the repository's preparation and Vitest command through an injectable, child-owned runner. */
export async function runBuiltSuite(batch, files, { run, tmpdir, reportPath, workers = 12, useTestSlot = false, keepFailedClone = false, isolate, databaseUrl, emptyTemplate, stallSeconds = DEFAULT_STALL_SECONDS, log = () => {} }) {
  // #5976 item 4: nothing the batch controls runs without an execution boundary; the caller establishes it.
  if (typeof isolate !== 'function') return { status: 'ERROR', failures: [], reason: 'no execution boundary: the batch\'s commands were not run' };
  // The batch's DATABASE_URL is only ever the one the boundary checked (testDatabaseUrl), never read here from the
  // environment (#8083 item 5): a boundary without it runs nothing.
  if (typeof databaseUrl !== 'string' || !databaseUrl) return { status: 'ERROR', failures: [], reason: 'no execution boundary: no checked test database URL; the batch\'s commands were not run' };
  // Match vitest.config.ts: a fresh worktree has no .env, and Prisma's config requires DATABASE_URL even for generate.
  if (!Number.isInteger(workers) || workers < 1 || workers > 12 || (useTestSlot && workers > 4)) {
    return { status: 'ERROR', failures: [], reason: 'workers must be 1–12, or 1–4 with test-slot' };
  }
  // AMALIT_TEST_SLOW=1: the train is a merge gate, so its whole-suite run includes the slow tests a plain local
  // `pnpm test` leaves out (src/test/slowTests.ts), and the failing-file rerun runs in the same mode as the suite.
  const unhandledPath = `${reportPath}.unhandled`;
  const progressPath = `${reportPath}.progress`;
  // The environment is an allow-list (suiteEnv), never the operator's: no token, socket or credential helper is passed on.
  // `test` passes the database URL establishBoundary checked, so the runner never reads another one from the environment.
  // #8028: vitest.config.ts and the harness (dbWorkers.ts baseTestDbUrl) take the suite's database from TEST_DATABASE_URL,
  // falling back to a developer's default, and DATABASE_URL only serves prisma generate. Both carry the checked URL, or
  // the suite would run as whatever role that default names.
  const env = suiteEnv({ AMALIT_TRAIN_UNHANDLED_FILE: unhandledPath, AMALIT_TRAIN_PROGRESS_FILE: progressPath, DATABASE_URL: databaseUrl, TEST_DATABASE_URL: databaseUrl, TMPDIR: tmpdir, AMALIT_TEST_PARALLEL: '1', AMALIT_TEST_MAX_WORKERS: String(workers), AMALIT_TEST_SLOW: '1',
    // #8028: the train's role cannot create pgvector, so its schema templates are built from the empty template the host made.
    ...(emptyTemplate ? { AMALIT_TEST_EMPTY_TEMPLATE: emptyTemplate } : {}),
    // #8502: `test --keep-failed-clone`, for the MAIN suite only (a failing-file rerun is a second run that could keep a second clone); the value is fixed here, never the operator's environment (the list above is an allow-list).
    ...(keepFailedClone === true && files === null ? { AMALIT_TEST_KEEP_FAILED_CLONE: '1' } : {}) });
  const opts = { cwd: batch.worktree, env };
  /** The batch's own command, inside the boundary; a slot wrapper stays outside it and runs the sandbox. */
  const inside = (command, args) => isolate(command, args, batch.worktree);
  const slotted = (slot, command, args) => { const [c, a] = inside(command, args); return [slot, ['run', '--', c, ...a]]; };
  if (files === null) {
    for (const [label, [command, args]] of [
      ['pnpm install', inside('pnpm', ['install', '--frozen-lockfile'])],
      ['pnpm prisma', inside('pnpm', ['prisma', 'generate'])],
      ['tsc-slot run', slotted('tsc-slot', 'pnpm', ['tsc', '--noEmit'])],
    ]) {
      // The server typecheck exceeds Node's default heap on this host; the slot still bounds concurrency.
      const stepOpts = label === 'tsc-slot run' ? { ...opts, env: { ...env, NODE_OPTIONS: '--max-old-space-size=8192' } } : opts;
      const r = await run(command, args, stepOpts);
      if (r.code !== 0) return { status: 'ERROR', failures: [], reason: `${label} failed${preparationDiagnostic(r)}` };
    }
  }
  if (files && (!Array.isArray(files) || files.some((p) => typeof p !== 'string' || !p || p.startsWith('-') || p.startsWith('/') || p.split('/').includes('..')))) {
    return { status: 'ERROR', failures: [], reason: 'unsafe failing-file path' };
  }
  const args = ['vitest', 'run', '--reporter=json', `--reporter=${UNHANDLED_REPORTER}`, '--outputFile', reportPath, ...(files ?? [])];
  const [suiteCommand, suiteArgs] = useTestSlot ? slotted('test-slot', 'pnpm', args) : inside('pnpm', args);
  // #6482: the pass this is, for the progress lines and for a stall report.
  const pass = files === null ? 'full suite' : 'failure rerun';
  const r = await run(suiteCommand, suiteArgs, { ...opts, report: reportPath, unhandledReportPath: unhandledPath, progressPath, stallMs: (Number.isFinite(stallSeconds) && stallSeconds > 0 ? stallSeconds : DEFAULT_STALL_SECONDS) * 1000, waitForFirstProgress: useTestSlot,
    onProgress: (p) => log(`merge-train test: ${pass}: ${p.finished} of ${p.total} files finished, ${p.tests} test results, last result ${new Date(p.updatedAt ?? Date.now()).toISOString()}`) });
  if (r.stalled) {
    const st = r.stalled;
    const running = (st.running ?? []).map((n) => shownName(n, batch.worktree));
    const queued = st.open.map((n) => shownName(n, batch.worktree)).filter((n) => !running.includes(n));
    const listed = running.slice(0, 10).join(', ') + (running.length > 10 ? ` (+${running.length - 10} more)` : '');
    const open = running.length ? `running: ${listed}${queued.length ? `; ${queued.length} more not started` : ''}` : `still open: ${queued.slice(0, 10).join(', ') || 'none listed'}${queued.length > 10 ? ` (+${queued.length - 10} more)` : ''}`;
    const where = st.started ? `${st.finished} of ${st.total} files finished, ${st.tests} test results; ${open}` : 'the reporter never wrote a result';
    return { status: 'ERROR', failures: [], stalled: true, reason: `suite stalled (${pass}): no new result for ${st.idleSeconds}s (limit ${st.limitSeconds}s), so the run was stopped; ${where}. This says nothing about the batch's pull requests` };
  }
  if (!Number.isInteger(r.code)) {
    const why = [r.signal && `signal ${r.signal}`, r.error && `error: ${r.error}`].filter(Boolean).join(', ');
    return { status: 'ERROR', failures: [], reason: `suite command exit status unknown${why ? ` (${why})` : ''}` };
  }
  if (useTestSlot && r.code === 75 && !r.report) {
    return { status: 'ERROR', failures: [], reason: 'test-slot timed out; no suite ran' };
  }
  if (typeof r.cleanupError === 'string') return { status: 'ERROR', failures: [], reason: r.cleanupError };
  let report;
  try { report = JSON.parse(r.report); } catch { return { status: 'ERROR', failures: [], reason: 'missing or malformed Vitest report' }; }
  if (!Array.isArray(report.testResults) || !Number.isInteger(report.numTotalTests) || !Number.isInteger(report.numFailedTests) || !Number.isInteger(report.numFailedTestSuites)) {
    return { status: 'ERROR', failures: [], reason: 'incomplete Vitest report' };
  }
  // Vitest's JSON report cannot tell an unhandled error from an assertion failure (#6011), so the side reporter's count
  // decides: anything but a readable zero is an error, and a first-run unhandled error is never rerun into a flake.
  let unhandled;
  try { unhandled = JSON.parse(r.unhandledReport); } catch { /* handled below */ }
  if (unhandled?.version !== 1 || !Number.isSafeInteger(unhandled.unhandledErrors) || unhandled.unhandledErrors < 0) {
    return { status: 'ERROR', failures: [], reason: 'Vitest unhandled-error record missing or unreadable' };
  }
  if (unhandled.unhandledErrors > 0) {
    return { status: 'ERROR', failures: [], reason: `Vitest reported ${unhandled.unhandledErrors} unhandled error(s)` };
  }
  const prefix = `${batch.worktree.replace(/\/$/, '')}/`;
  if (files && files.some((path) => !report.testResults.some((entry) => entry.name === `${prefix}${path}`))) {
    return { status: 'ERROR', failures: [], reason: 'rerun report omitted a requested file' };
  }
  if (report.numTotalTests === 0 && report.numFailedTestSuites === 0) return { status: 'ERROR', failures: [], reason: 'Vitest ran no tests' };
  const executed = files ? report.testResults.map((file) => ({
      file: file.name?.startsWith(prefix) ? file.name.slice(prefix.length) : '',
      tests: (file.assertionResults ?? []).filter((t) => t.status === 'passed' || t.status === 'failed').map((t) => t.fullName).filter((t) => typeof t === 'string'),
    })) : undefined;
  if (r.code === 0 && report.numFailedTests === 0 && report.numFailedTestSuites === 0) {
    return { status: 'PASS', failures: [], ...(executed ? { executed } : {}) };
  }
  if (r.code === 0 || (report.numFailedTests === 0 && report.numFailedTestSuites === 0)) {
    return { status: 'ERROR', failures: [], reason: 'Vitest exit and report disagree' };
  }
  const failures = [];
  for (const file of report.testResults) {
    if (file.status !== 'failed') continue;
    if (typeof file.name !== 'string' || !file.name.startsWith(prefix)) return { status: 'ERROR', failures: [], reason: 'failed file is outside the worktree' };
    const relative = file.name.slice(prefix.length);
    if (!relative || relative.startsWith('-') || relative.split('/').includes('..')) return { status: 'ERROR', failures: [], reason: 'unsafe failed file' };
    const assertions = file.assertionResults ?? [];
    const failed = assertions.filter((t) => t.status === 'failed');
    if (failed.some((t) => typeof t.fullName !== 'string' || !t.fullName || assertions.filter((x) => x.fullName === t.fullName).length !== 1)) {
      return { status: 'ERROR', failures: [], reason: 'failed test identity is missing or ambiguous' };
    }
    const tests = failed.map((t) => t.fullName);
    failures.push({ file: relative, tests });
  }
  if (!failures.length) return { status: 'ERROR', failures: [], reason: 'failed report names no files' };
  return { status: 'FAIL', failures, ...(executed ? { executed } : {}) };
}

/** A result is usable only if the checkout still names the tested tree after every run. */
export async function runRecordedTrain(batch, { verify, write, runSuite, rebuild, now }) {
  // Invalidate a previous PASS before starting: an interrupted run must never leave it usable.
  await write({ version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head,
    historical: batch.historical, diagnostic: batch.diagnostic === true, suite: 'ERROR', reason: 'test in progress' });
  const checkedSuite = async (b, files) => {
    if (!await verify(b)) throw new Error('worktree differs from the built head before testing');
    const result = await runSuite(b, files);
    if (!await verify(b)) throw new Error('worktree differs from the built head after testing');
    return result;
  };
  const result = await testTrain(batch, { runSuite: checkedSuite, rebuild, ...(now ? { now } : {}) });
  await write(result);
  return result;
}

/** A test result must be tied to the exact built commit and an unmodified tracked tree. */
export async function verifyBuiltHead(batch, run) {
  if (!batch || typeof batch.worktree !== 'string' || !/^[0-9a-f]{40}$/.test(batch.head ?? '')) return false;
  // The batch ran in this worktree; its .git was read-only there. The train's runner (merge-train.mjs spawnRunner) also
  // runs every git with no fsmonitor and no untracked cache.
  const head = await run('git', ['-C', batch.worktree, 'rev-parse', 'HEAD']);
  if (head.code !== 0 || head.stdout?.trim() !== batch.head) return false;
  const status = await run('git', ['-C', batch.worktree, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all']);
  if (status.code !== 0 || status.stdout !== '') return false;
  // That status does not enter submodules, so a tree that has any is refused (#8107): nothing under it would be checked,
  // and the repository uses none. A gitlink (mode 160000) needs no .gitmodules, so the tree is asked, and a listing that
  // cannot be read is a refusal too; lstat catches a .gitmodules the tree has no gitlink for.
  const tree = await run('git', ['-C', batch.worktree, 'ls-tree', '-r', 'HEAD']);
  if (tree.code !== 0 || /^160000 /m.test(tree.stdout ?? '')) return false;
  try { lstatSync(join(batch.worktree, '.gitmodules')); return false; } catch { /* none, as expected */ }
  return true;
}

/** Rebuild pinned subsets on the original base; these diagnostic trees are never pushable. */
export function makeDiagnosticRebuilder({ build, run, repoDir, tmpdir, operator }) {
  return async (subset, original) => {
    const pinned = new Map(original.merged.map((p) => [p.number, p.head]));
    const seen = new Set();
    const prs = subset.map(({ number, head }) => {
      if (seen.has(number) || pinned.get(number) !== head) throw new Error('diagnostic subset is not the original pinned batch');
      seen.add(number);
      return { number, head };
    });
    const rebuilt = await build(run, { repo: original.repo, repoDir, tmpdir, base: original.base, prs, operator, historical: original.historical, diagnostic: true });
    if (!rebuilt?.diagnostic || rebuilt.base !== original.base || rebuilt.repo !== original.repo || !Array.isArray(rebuilt.dropped) || rebuilt.dropped.length ||
        !Array.isArray(rebuilt.merged) || rebuilt.merged.length !== prs.length || rebuilt.merged.some((p, i) => p.number !== prs[i].number || p.head !== prs[i].head)) {
      throw new Error('diagnostic rebuild dropped or mismatched a pinned PR, base or mode');
    }
    return rebuilt;
  };
}

export const TEST_STATE_FILE = 'merge-train-test.json';
// The push receipt and the push-attempt marker (#6206), named here once: `test` reads them and merge-train-push.mjs writes them.
export const PUSH_STATE_FILE = 'merge-train-push.json';
export const PUSH_ATTEMPT_FILE = 'merge-train-push-attempt.json';

/** Write the result in one rename so a reader never sees a partial JSON document. */
export function writeTestState(gitDir, state) {
  const target = join(gitDir, TEST_STATE_FILE);
  const temporary = join(gitDir, `.${TEST_STATE_FILE}.${randomUUID()}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
  } finally { rmSync(temporary, { force: true }); }
}

/** The CLI accepts only a build receipt stored in the worktree's own git directory. */
export function readBuildState(worktree, run, stateFile = 'merge-train-build.json') {
  if (!isAbsolute(worktree)) throw new Error('test needs an absolute worktree path');
  const gitDir = run('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir']);
  if (gitDir.code !== 0 || !isAbsolute(gitDir.stdout?.trim() ?? '')) throw new Error('cannot find the worktree git directory');
  const dir = gitDir.stdout.trim();
  let state;
  try { state = JSON.parse(readFileSync(join(dir, stateFile), 'utf8')); }
  catch { throw new Error('cannot read the build receipt from the worktree git directory'); }
  if (typeof state.repo !== 'string' || !/^[0-9a-f]{40}$/.test(state.base ?? '') || !/^[0-9a-f]{40}$/.test(state.head ?? '') ||
      typeof state.worktree !== 'string' || typeof state.historical !== 'boolean' ||
      typeof state.diagnostic !== 'boolean' || !Array.isArray(state.merged) || !Array.isArray(state.dropped) ||
      state.merged.some((p) => !Number.isSafeInteger(p.number) || p.number < 1 || !/^[0-9a-f]{40}$/.test(p.head ?? ''))) {
    throw new Error('build receipt is incomplete or invalid');
  }
  if ((!state.diagnostic && state.merged.length === 0) || new Set(state.merged.map((p) => p.number)).size !== state.merged.length) {
    throw new Error('build receipt has no PRs or contains duplicates');
  }
  if (realpathSync(worktree) !== realpathSync(state.worktree)) throw new Error('build receipt names another worktree');
  return { state, gitDir: dir };
}

/**
 * What the push receipt and the attempt marker say about this exact batch (repository and head): `{ kind: 'pushed' }` when a
 * verified receipt or the marker names it, `{ kind: 'unreadable', file, why }` when one of the files exists but cannot be
 * used as a record (it cannot be read, is not JSON, is not a plain object, or does not carry a string repository and batch
 * head), and `null` when each file that exists is a readable record of another batch (or an unverified receipt) or is absent.
 * Fails closed: a file that exists is never ignored because it is damaged. A damaged file says nothing about this batch, so
 * it gets its own refusal and does not claim a push, but it also does not clear the batch: it may have held the only evidence.
 */
function pushEvidence(gitDir, state) {
  const same = (r) => r.repo === state.repo && r.batchHead === state.head;
  const look = (name, accept) => {
    let text;
    try { text = readFileSync(join(gitDir, name), 'utf8'); }
    catch (e) { return e?.code === 'ENOENT' ? null : { kind: 'unreadable', file: name, why: `read error ${e?.code ?? 'unknown'}` }; }
    let r;
    try { r = JSON.parse(text); } catch { return { kind: 'unreadable', file: name, why: 'not valid JSON' }; }
    if (r === null || typeof r !== 'object' || Array.isArray(r)) return { kind: 'unreadable', file: name, why: 'not a JSON object' };
    if (typeof r.repo !== 'string' || typeof r.batchHead !== 'string') return { kind: 'unreadable', file: name, why: 'carries no repository and batch head' };
    return accept(r) ? { kind: 'pushed' } : null;
  };
  const seen = [look(PUSH_STATE_FILE, (r) => r.verified === true && same(r)), look(PUSH_ATTEMPT_FILE, same)];
  return seen.find((e) => e?.kind === 'pushed') ?? seen.find((e) => e?.kind === 'unreadable') ?? null;
}

/** CLI integration: no push, no credentials of its own, and no signalling of unrelated processes. */
export async function testCommand({ worktree, operator, tmpdir, train, workers = 12, useTestSlot = false, keepFailedClone = false, out = console.log, err = console.error, commandRunner = execSuiteCommandWatched, stallSeconds = DEFAULT_STALL_SECONDS, log = console.error,
  acquireLock = (dir) => mkdirSync(dir, { mode: 0o700 }), boundary = establishBoundary }) {
  let dir;
  let ownedLock;
  const diagnostics = [];
  try {
    const { state, gitDir } = readBuildState(worktree, train.spawnRunner, train.BUILD_STATE_FILE);
    const lock = join(gitDir, 'merge-train-test.lock');
    try { acquireLock(lock); }
    catch (e) {
      if (e?.code === 'EEXIST') throw new Error('test is already running or its lock needs operator inspection');
      throw e;
    }
    ownedLock = lock;
    // #6206: a batch whose push was attempted or finished keeps its green result, which `record` and `push --verify-only`
    // still consume (merge-train-push.mjs: "Read-only attempts must not destroy a receipt the recorder has yet to consume").
    // The check runs UNDER the lock, which pushTrain holds from before it writes its attempt marker until after its receipt:
    // a push still running refuses on the lock, and one that finished is seen here. Checked before the lock, a push could end
    // between the check and the lock and `test` would then overwrite the result. This is the one place #5905's "invalidate
    // before anything else" yields; it needs a verified push receipt, or the push-attempt marker, for this exact repository
    // and head, and it refuses before any write.
    const evidence = pushEvidence(gitDir, state);
    if (evidence?.kind === 'pushed') throw new Error('a push of this batch was attempted or finished, so its test result is kept untouched for `record` and `push --verify-only`; do not retest it. If that push was rejected and main never took the batch, rebuild the batch instead.');
    if (evidence?.kind === 'unreadable') throw new Error(`${evidence.file} in this git directory cannot be used as a record (${evidence.why}), so the test result is kept untouched. It is unknown whether this batch was pushed: first check whether the batch head is on remote main, and keep a copy of that file before you remove or replace it, because it may be the only evidence; a push that did reach main must be recorded with \`push --verify-only\`, not retested.`);
    writeTestState(gitDir, { version: 1, repo: state.repo, baseMain: state.base, batchHead: state.head,
      historical: state.historical, diagnostic: state.diagnostic === true, suite: 'ERROR', reason: 'test setup in progress' });
    train.checkTmpdir(tmpdir);
    if (!Number.isInteger(workers) || workers < 1 || workers > 12 || (useTestSlot && workers > 4)) throw new Error('workers must be 1–12, or 1–4 with test-slot');
    if (!state.historical && !operator) throw new Error('live test requires --operator');
    const reportDir = mkdtempSync(join(tmpdir, 'mtr-'));
    dir = reportDir;
    const reportPath = join(reportDir, 'vitest.json');
    // #5976 item 4: the boundary is established, or the run refuses, before any command of the batch runs. The run directory
    // is the one temporary directory the sandbox can write (its TMPDIR), and it is removed with the run.
    const fence = await boundary({ worktree: state.worktree, runDir: reportDir });
    if (!fence?.ok || typeof fence.isolate !== 'function') {
      const reason = typeof fence?.reason === 'string' ? fence.reason : 'no execution boundary';
      writeTestState(gitDir, { version: 1, repo: state.repo, baseMain: state.base, batchHead: state.head,
        historical: state.historical, diagnostic: state.diagnostic === true, suite: 'ERROR', reason });
      throw new Error(`refusing to run the batch's commands: ${reason}. See "The execution boundary" in scripts/merge-train.md.`);
    }
    const verify = async (b) => {
      if (!await verifyBuiltHead(b, train.spawnRunner)) return false;
      if (b.historical) return true;
      for (const p of b.merged) {
        const row = train.list(train.spawnRunner, { repo: b.repo, prs: [p.number], operator })[0];
        if (row?.status !== 'ELIGIBLE' || row.head !== p.head) return false;
      }
      return true;
    };
    const rebuild = makeDiagnosticRebuilder({
      run: train.spawnRunner, repoDir: state.worktree, tmpdir, operator,
      build: (...args) => { const b = train.build(...args); diagnostics.push(b.worktree); return b; },
    });
    const result = await runRecordedTrain(state, {
      verify, rebuild,
      runSuite: (b, files) => runBuiltSuite(b, files, { run: commandRunner, tmpdir: reportDir, reportPath, workers, useTestSlot, keepFailedClone, stallSeconds, log, isolate: fence.isolate, databaseUrl: fence.databaseUrl, emptyTemplate: fence.emptyTemplate }),
      write: (r) => { r.maxWorkers = workers; r.testSlot = useTestSlot; writeTestState(gitDir, r); },
    });
    out(JSON.stringify({ ...result, resultFile: join(gitDir, TEST_STATE_FILE) }, null, 2));
    return result.suite === 'PASS' ? 0 : 1;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  } finally {
    for (const wt of diagnostics) {
      const removed = train.spawnRunner('git', ['-C', worktree, 'worktree', 'remove', '--force', wt]);
      if (removed.code !== 0) err(`could not remove owned diagnostic worktree ${wt}`);
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (ownedLock) rmSync(ownedLock, { recursive: true, force: true });
  }
}

async function cli(argv) {
  let worktree, operator, workers = 12, useTestSlot = false, keepFailedClone = false, stallSeconds = DEFAULT_STALL_SECONDS;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--worktree' && argv[i + 1] && !argv[i + 1].startsWith('--')) worktree = argv[++i];
    else if (argv[i] === '--operator' && argv[i + 1] && !argv[i + 1].startsWith('--')) operator = argv[++i];
    else if (argv[i] === '--workers' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')) workers = Number(argv[++i]);
    else if (argv[i] === '--stall-seconds' && /^[1-9]\d{1,4}$/.test(argv[i + 1] ?? '') && Number(argv[i + 1]) >= 60 && Number(argv[i + 1]) <= 86400) stallSeconds = Number(argv[++i]);
    else if (argv[i] === '--test-slot') useTestSlot = true;
    else if (argv[i] === '--keep-failed-clone') keepFailedClone = true;
    else { console.error(`unknown or incomplete argument: ${argv[i]}`); return 2; }
  }
  if (!worktree) { console.error('test requires --worktree <absolute path>'); return 2; }
  const train = await import('./merge-train.mjs');
  return testCommand({ worktree, operator, workers, useTestSlot, keepFailedClone, stallSeconds, tmpdir: process.env.TMPDIR, train });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await cli(process.argv.slice(2));
