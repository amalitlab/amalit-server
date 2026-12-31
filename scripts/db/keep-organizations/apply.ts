/** The guards, the clean-up of kept rows, the check and the two runs of the keep-organizations tool (epic #7095). */
import { Client } from 'pg';
import {
  ALLOW_ENTRY,
  broken,
  buildKeepSets,
  type Catalog,
  type Identity,
  type KeepInput,
  KeepRefusal,
  makePlan,
  moveToServer,
  type Plan,
  quoteIdent,
  readCatalog,
  type Removed,
  refuseInput,
  removeTheRest,
  type Rules,
  STAMP_GROUP,
} from './engine.js';
import { applyRename, newUrnOf, renameFindings } from './rename.js';
import { RULES } from './rules.js';

export const MARKER = '_keep_organizations_copy';

export type { Identity };
export async function identity(c: Client): Promise<Identity> {
  return (
    await c.query(
      `SELECT current_database() AS database, (SELECT oid::text FROM pg_database
        WHERE datname = current_database()) AS oid, (SELECT system_identifier::text
        FROM pg_control_system()) AS cluster`,
    )
  ).rows[0];
}

export interface Safety {
  /** System identifiers of every cluster that serves people. Never empty: the operator has to have looked them up. */
  liveClusters: string[];
  /** The database name, typed by the operator. */
  confirm: string;
}

/** Before anything is read: `plan` and `check` write nothing, but they take memory and hold a snapshot. */
async function refuseServing(c: Client, safety: Safety): Promise<Identity> {
  const me = await identity(c);
  if (!safety.liveClusters.length || safety.liveClusters.some((id) => !/^\d{15,20}$/.test(id))) {
    throw new KeepRefusal(
      'name the system identifier of every live cluster (SELECT system_identifier FROM pg_control_system())',
    );
  }
  if (safety.liveClusters.includes(me.cluster)) throw new KeepRefusal('this cluster is on the list of live clusters');
  if (safety.confirm !== me.database) throw new KeepRefusal('the typed database name is not the name of this database');
  return me;
}

/** Everything that must hold before this database may be marked or changed. */
async function refuseLive(c: Client, safety: Safety): Promise<Identity> {
  const me = await refuseServing(c, safety);
  await refuseOtherSessions(c);
  return me;
}

/** `usesysid` and not `backend_type`: a role that is not superuser reads NULL there for other roles' sessions.
 * Autovacuum has no user. */
export async function refuseOtherSessions(c: Client): Promise<void> {
  const others = Number(
    (
      await c.query(
        `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND usesysid IS NOT NULL`,
      )
    ).rows[0].n,
  );
  if (others) throw new KeepRefusal(`${others} other session(s) are connected to this database`);
}

/**
 * The keep sets are id lists: in memory each is one hash, beyond work_mem they are read again for every row. A time
 * limit
 * set on the role or the database must not stop a long run half way.
 */
const SESSION_LIMITS = `SET LOCAL work_mem = '1GB';
  SET LOCAL statement_timeout = 0; SET LOCAL idle_in_transaction_session_timeout = 0`;
/** Inside a transaction. PostgreSQL 17 added `transaction_timeout`, which none of the three above lifts; older servers
 * do not know the name (#7930). */
async function room(c: Client): Promise<void> {
  await c.query(SESSION_LIMITS);
  if (Number((await c.query('SHOW server_version_num')).rows[0].server_version_num) >= 170000)
    await c.query('SET LOCAL transaction_timeout = 0');
}

/**
 * Begin with every table locked BEFORE the snapshot is taken. REPEATABLE READ fixes the snapshot at the first
 * query, and LOCK TABLE is not one: a row committed while a lock was waited for is therefore seen, and none can follow.
 */
export async function beginLocked(c: Client, lockTimeout = '10s'): Promise<void> {
  const tables = (
    await c.query(
      `SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1`,
    )
  ).rows.map((r) => quoteIdent(r.relname));
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await c.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
  await room(c);
  await c.query(`LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`);
  const now = (
    await c.query(
      `SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1`,
    )
  ).rows.map((r) => quoteIdent(r.relname));
  if (now.join() !== tables.join())
    throw new KeepRefusal('a table appeared or went while the tables were being locked');
}

/** Written once, right after the restore: this database, in this cluster, is a copy that may be cut down. */
export async function markCopy(url: string, safety: Safety): Promise<void> {
  await connected(url, async (c) => {
    const me = await refuseLive(c, safety);
    if ((await c.query(`SELECT to_regclass('public.${MARKER}') IS NOT NULL AS yes`)).rows[0].yes)
      throw new KeepRefusal('there is a copy marker already: restore the dump again');
    await c.query('BEGIN');
    await c.query(
      `CREATE TABLE public.${MARKER} (database text NOT NULL,
        oid text NOT NULL, cluster text NOT NULL,
        marked_at timestamptz NOT NULL DEFAULT now())`,
    );
    await c.query(`INSERT INTO public.${MARKER} (database, oid, cluster) VALUES ($1, $2, $3)`, [
      me.database,
      me.oid,
      me.cluster,
    ]);
    await c.query('COMMIT');
  });
}

async function refuseUnmarked(c: Client, me: Identity): Promise<void> {
  const there = (await c.query(`SELECT to_regclass('public.${MARKER}') IS NOT NULL AS yes`)).rows[0].yes;
  const rows = there ? (await c.query(`SELECT database, oid, cluster FROM public.${MARKER}`)).rows : [];
  // A marker that travelled here inside a dump names the database it was made in, not this one.
  if (
    rows.length !== 1 ||
    rows[0].database !== me.database ||
    rows[0].oid !== me.oid ||
    rows[0].cluster !== me.cluster
  ) {
    throw new KeepRefusal('this database does not carry its own copy marker: run mark on the restored copy first');
  }
}

/**
 * A backend that ends while the client waits between two statements emits `error` on the client; with no listener Node
 * ends the process with its own message, outside the "name and code only" rule of the command. The error is the run's.
 */
export async function connected<T>(url: string, run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url, application_name: 'keep-organizations' });
  const ended = new Promise<never>((_, reject) => {
    c.on('error', reject);
  });
  ended.catch(() => {});
  await c.connect();
  try {
    const work = run(c);
    work.catch(() => {});
    return await Promise.race([work, ended]);
  } finally {
    await c.end();
  }
}

/** What would happen. Rolled back, so nothing stays but the answer. `rules` is for tests only (#8268 item 5): the
 * command line never passes it, and `apply` and `check` always read `RULES`. */
export async function plan(url: string, input: KeepInput, safety: Safety, rules: Rules = RULES): Promise<Plan> {
  refuseInput(input);
  return connected(url, async (c) => {
    const me = await refuseServing(c, safety);
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      await room(c);
      const cat = await readCatalog(c, rules);
      await buildKeepSets(c, cat, input);
      return await makePlan(c, cat, input, me);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
    }
  });
}

/** One transaction: all of it or none of it, the triggers included. */
export async function apply(
  url: string,
  input: KeepInput,
  planHash: string,
  safety: Safety,
  scan?: ScanTiming,
): Promise<Plan> {
  refuseInput(input);
  return connected(url, async (c) => {
    const me = await refuseLive(c, safety);
    await refuseUnmarked(c, me);
    try {
      await beginLocked(c);
      await refuseOtherSessions(c);
      const cat = await readCatalog(c);
      await refuseDisabledTriggers(c);
      await buildKeepSets(c, cat, input);
      const now = await makePlan(c, cat, input, me);
      if (now.hash !== planHash) throw new KeepRefusal('the plan has changed: run plan again and read it');
      for (const t of cat.tables) await c.query(`ALTER TABLE ${quoteIdent(t)} DISABLE TRIGGER USER`);
      await moveToServer(c, input);
      await removeTheRest(c, cat, now);
      // After the delete, so only kept rows are rewritten; the plan's counts must be met exactly (#7862).
      await applyRename(c, cat, now);
      // After the delete: a row that goes is not rewritten first (#7930). The passkey, schedule and run lines stay
      // before
      // SET CONSTRAINTS ALL IMMEDIATE below, as the kept rows they change are judged there.
      await switchOffKeptRows(c, input);
      await recount(c);
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const t of cat.tables) await c.query(`ALTER TABLE ${quoteIdent(t)} ENABLE TRIGGER USER`);
      const wrong = failures([
        ...failing(await countsDiffer(c, cat, now)),
        ...failing(await newlyBroken(c, cat, now.alreadyBroken)),
        ...(await findings(
          c,
          cat,
          input,
          now.removed,
          now.moved.map((m) => m.old),
          scan,
        )),
      ]);
      if (wrong.length)
        throw new KeepRefusal(`the result does not pass the check, nothing was changed:\n${wrong.join('\n')}`);
      // The marker is for one run. What becomes a server must not still say that it may be cut down.
      await c.query(`DROP TABLE public.${MARKER}`);
      await c.query('COMMIT');
      return now;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    }
  });
}

async function refuseDisabledTriggers(c: Client): Promise<void> {
  const off = await disabledTriggers(c);
  if (off.length) throw new KeepRefusal(`triggers are not in their normal state: ${off.join(', ')}`);
}
async function disabledTriggers(c: Client): Promise<string[]> {
  return (
    await c.query(
      `SELECT t.tgrelid::regclass || '.' || t.tgname AS name FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
      WHERE r.relnamespace = 'public'::regnamespace AND t.tgenabled <> 'O' ORDER BY 1`,
    )
  ).rows.map((r) => r.name);
}

/** The stamp keys are ours and encrypted, and never kept (stamp_signing_keys is 'none', pinned in the test), so every
 * stamp made with them goes as a whole (chk_node_signature_stamp). The columns are the plan's STAMP_GROUP (#8268).
 * Exported for keep-organizations.test.ts only (#8606 item 3): under 'none' `removeTheRest` has already cleared every
 * stamp by the time `apply` runs this, so only a direct call shows that it clears all five columns. */
export async function clearEveryStamp(c: Client): Promise<void> {
  await c.query(
    `UPDATE ${STAMP_GROUP.table} SET ${STAMP_GROUP.columns.map((col) => `${col} = NULL`).join(', ')}
      WHERE ${STAMP_GROUP.key} IS NOT NULL`,
  );
}

/** Kept rows: nothing personal on a stub, nothing encrypted, nothing that runs or reaches outside. */
async function switchOffKeptRows(c: Client, input: KeepInput): Promise<void> {
  const FULL = 'SELECT id FROM pg_temp.keep_full_users';
  const empty = [
    `handle = 'removed-' || id`,
    `roles = '{}'`,
    'deleted_at = COALESCE(deleted_at, now())',
    ...(await stubColumns(c)).map((col) => `${quoteIdent(col)} = NULL`),
  ];
  await c.query(
    `UPDATE users SET ${empty.join(', ')} WHERE id IN (SELECT id FROM pg_temp.keep_users) AND id NOT IN (${FULL})`,
  );
  await c.query(
    `UPDATE users SET roles = CASE WHEN handle = ANY ($1::text[]) THEN '{READER,ADMIN}'::"Role"[]
      ELSE '{READER}'::"Role"[] END WHERE id IN (${FULL})`,
    [input.admins],
  );
  await c.query(`UPDATE workers SET held_by_user_id = NULL, held_at = NULL WHERE held_by_user_id NOT IN (${FULL})`);
  await c.query(`UPDATE passkey_credentials SET revoked_at = GREATEST(now(), registered_at) WHERE revoked_at IS NULL`);

  await c.query(
    `UPDATE organizations
      SET github_installation_id = NULL, github_app_id = NULL, github_app_private_key_encrypted = NULL`,
  );
  await c.query(`UPDATE memories SET source = NULL, source_token_encrypted = NULL, source_token_expires_at = NULL,
    read_branch = NULL, write_branch = NULL
    WHERE id IN (SELECT id FROM pg_temp.keep_memories)
      AND num_nonnulls(source, source_token_encrypted, source_token_expires_at, read_branch, write_branch) > 0`);
  await c.query(`UPDATE ai_service_configs SET api_key_encrypted = NULL, api_key_preview = NULL`);
  await clearEveryStamp(c);

  await c.query(`UPDATE agent_schedules SET enabled = false, next_run_at = NULL`);
  await c.query(`UPDATE app_runs SET status = 'CANCELLED', finished_at = now() WHERE status IN ('PENDING', 'RUNNING')`);
  await c.query(
    `UPDATE apps SET uninstalled_at = COALESCE(uninstalled_at, now()) WHERE urn = ANY ($1::text[])
      AND deleted_at IS NULL`,
    [input.uninstallApps],
  );
  await c.query(
    `UPDATE sessions SET ended_at = now(), end_reason = 'ended' WHERE ended_at IS NULL AND app_id IN (SELECT id
      FROM apps WHERE uninstalled_at IS NOT NULL)`,
  );

  await c.query(
    `UPDATE hadron_server SET url = $1, organization_id = (SELECT id FROM organizations
      WHERE urn = $2), last_heartbeat_at = NULL`,
    [input.serverUrl, input.serverOrganization],
  );
}

/** What an empty account keeps. Every other column of `users` is cleared, so a new personal column is cleared too. */
const STUB_KEEPS = [
  'id',
  'handle',
  'roles',
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
  'deleted_at',
  'deleted_by',
  // #9637: the End access number only goes up; set back, a token signed before an End access would work again.
  'access_epoch',
];
async function stubColumns(c: Client): Promise<string[]> {
  const { rows } = await c.query(
    `SELECT attname AS col, attnotnull AS nn FROM pg_attribute WHERE attrelid = 'public.users'::regclass AND attnum > 0
      AND NOT attisdropped AND attname <> ALL ($1::text[])
      ORDER BY attnum`,
    [STUB_KEEPS],
  );
  const fixed = rows.filter((r) => r.nn).map((r) => r.col);
  if (fixed.length)
    throw new KeepRefusal(
      `nobody has decided what an empty account holds in users.${fixed.join(', users.')}, which cannot be NULL`,
    );
  return rows.map((r) => r.col);
}

/** What the switched-off triggers would have kept in step. */
async function recount(c: Client): Promise<void> {
  await c.query('DELETE FROM memory_node_pending');
  await c.query('DELETE FROM memory_node_totals');
  await c.query(
    `INSERT INTO memory_node_totals (memory_id, live_nodes) SELECT m.id, count(n.id) FROM memories m LEFT
      JOIN nodes n ON n.memory_id = m.id AND n.deleted_at IS NULL GROUP BY m.id`,
  );
}

/** Tables `recount` rebuilds, so their size is not the plan's. */
const REBUILT = ['memory_node_pending', 'memory_node_totals'];
async function countsDiffer(c: Client, cat: Catalog, p: Plan): Promise<string[]> {
  const out: string[] = [];
  for (const t of cat.tables) {
    if (REBUILT.includes(t)) continue;
    const n = Number((await c.query(`SELECT count(*) AS n FROM ${quoteIdent(t)}`)).rows[0].n);
    if (n !== p.tables[t].keep) out.push(`count: ${t} has ${n} rows, the plan says ${p.tables[t].keep}`);
  }
  return out;
}

/** A column without a foreign key may only name a missing row where it already did before the wipe. */
async function newlyBroken(c: Client, cat: Catalog, before: Plan['alreadyBroken']): Promise<string[]> {
  return Object.entries(await broken(c, cat, () => 'true'))
    .filter(([link, n]) => n > (before[link] ?? 0))
    .map(([link, n]) => `${link} names a missing row: ${n}, before the wipe ${before[link] ?? 0}`);
}

/**
 * Who may have personal data, worked out again from the input and the finished database: $1 the handles, $2 the
 * organizations whose people stay. Apps that were removed are gone by now, and their people's links with them.
 */
const MAY_STAY = `WITH orgs AS (SELECT id FROM organizations WHERE urn = ANY ($2::text[])), theirs AS (SELECT id
  FROM apps WHERE organization_id IN (SELECT id FROM orgs))
  SELECT id FROM users WHERE deleted_at IS NULL AND (handle = ANY ($1::text[]) OR external_app_id IN (SELECT id
    FROM theirs)
    OR id IN (SELECT user_id FROM org_members WHERE deleted_at IS NULL AND organization_id IN (SELECT id FROM orgs))
    OR id IN (SELECT user_id FROM app_members WHERE app_id IN (SELECT id FROM theirs))
    OR id IN (SELECT m.user_id FROM memory_members m JOIN memories g ON g.id = m.memory_id
      WHERE g.organization_id IN (SELECT id FROM orgs)))`;

/**
 * One line of the check, and whether it fails it. `failing` is set where the line is made, never worked out from its
 * words (#8000 item 4): a column or a table whose name ends in ` accepted: 3` cannot make a hit pass.
 */
export interface Finding {
  line: string;
  failing: boolean;
}
/** How long the scan for a removed organization's values took, set by {@link removedValues} when it ran (#8000). */
export interface ScanTiming {
  seconds?: number;
}
/** The lines of the findings that fail the check. */
export const failures = (found: readonly Finding[]): string[] => found.filter((f) => f.failing).map((f) => f.line);
const failing = (lines: string[]): Finding[] => lines.map((line) => ({ line, failing: true }));

/**
 * The check. It reads the finished database only, never the keep sets, so a mistake there cannot hide itself.
 * `removed` is what the plan says went, or `null` when there is no plan and so nothing says what to scan for: the scan
 * does not run. It has no default, so a caller cannot leave the scan out by leaving the argument out (#8000 item 1).
 * `renamed` is the old URNs of the moved Agents and memories (#7862): no row of any table may still name one. It has no
 * default either: without a plan, only the named Agents' are known.
 */
export async function findings(
  c: Client,
  cat: Catalog,
  input: KeepInput,
  removed: Removed | null,
  renamed: readonly string[],
  scan?: ScanTiming,
): Promise<Finding[]> {
  const out: string[] = [];
  const count = async (label: string, sql: string, params: unknown[] = []) => {
    const n = Number((await c.query(sql, params)).rows[0].n);
    if (n) out.push(`${label}: ${n}`);
  };
  const personal = (await stubColumns(c)).map(quoteIdent).join(', ');
  await count(
    'organizations that were not named',
    `SELECT count(*) AS n FROM organizations WHERE urn <> ALL ($1::text[])`,
    [input.keepOrganizations],
  );
  await count(
    'named organizations that are missing',
    `SELECT count(*) AS n FROM unnest($1::text[]) want(urn) WHERE NOT EXISTS (SELECT 1 FROM organizations o
    WHERE o.urn = want.urn)`,
    [input.keepOrganizations],
  );
  for (const t of cat.tables)
    if (cat.rules[t] === 'none')
      await count(`rows in ${t}, which must be empty`, `SELECT count(*) AS n FROM ${quoteIdent(t)}`);
  for (const r of cat.refs.filter((x) => x.fk && cat.rules[x.table] !== 'none')) {
    await count(
      `${r.table}.${r.column} names a missing row of ${r.target}`,
      `SELECT count(*) AS n FROM ${quoteIdent(r.table)} t WHERE t.${quoteIdent(r.column)} IS NOT NULL
        AND NOT EXISTS (SELECT 1
      FROM ${quoteIdent(r.target)} x WHERE x.${quoteIdent(cat.key.get(r.target) ?? 'id')} = t.${quoteIdent(r.column)})`,
    );
  }
  for (const [label, sql] of [
    [
      'agents whose system memory is missing',
      `SELECT count(*) AS n FROM agents a WHERE a.deleted_at IS NULL AND a.system_memory_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM memories m
      WHERE m.id = a.system_memory_id)`,
    ],
    [
      'agents whose boot prompt is missing',
      `SELECT count(*) AS n FROM agents a WHERE a.deleted_at IS NULL AND a.boot_prompt_node_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM nodes n
      WHERE n.id = a.boot_prompt_node_id)`,
    ],
    [
      'organizations bound to GitHub',
      `SELECT count(*) AS n FROM organizations
        WHERE num_nonnulls(github_installation_id, github_app_id, github_app_private_key_encrypted) > 0`,
    ],
    [
      'memories bound to a repository',
      `SELECT count(*) AS n FROM memories
        WHERE num_nonnulls(source, source_token_encrypted, source_token_expires_at, read_branch, write_branch) > 0`,
    ],
    [
      'AI keys',
      `SELECT count(*) AS n FROM ai_service_configs WHERE num_nonnulls(api_key_encrypted, api_key_preview) > 0`,
    ],
    [
      'signature stamps of the source server',
      `SELECT count(*) AS n FROM node_signatures WHERE num_nonnulls(ceremony_stamp, stamp_key_id) > 0`,
    ],
    ['enabled schedules', `SELECT count(*) AS n FROM agent_schedules WHERE enabled`],
    ['open runs', `SELECT count(*) AS n FROM app_runs WHERE status IN ('PENDING', 'RUNNING')`],
    [
      'memories whose node total is wrong',
      `SELECT count(*) AS n FROM memories m LEFT JOIN memory_node_totals s ON s.memory_id = m.id LEFT
        JOIN (SELECT memory_id, count(*) AS live FROM nodes
      WHERE deleted_at IS NULL GROUP BY 1) n ON n.memory_id = m.id
        WHERE COALESCE(s.live_nodes, 0) <> COALESCE(n.live, 0)`,
    ],
    ['usable passkeys', `SELECT count(*) AS n FROM passkey_credentials WHERE revoked_at IS NULL`],
  ] as const)
    await count(label, sql);
  const named = [...new Set([...input.people, ...input.admins])];
  await count(
    'people who are not to be kept and still have personal data',
    `SELECT count(*) AS n FROM users
    WHERE (handle <> 'removed-' || id OR num_nonnulls(${personal}) > 0 OR cardinality(roles) > 0 OR deleted_at IS NULL)
      AND id NOT IN (${MAY_STAY})`,
    [named, input.fullPeopleOf],
  );
  await count(
    'named people who are missing',
    `SELECT count(*) AS n FROM unnest($1::text[]) want(handle) WHERE NOT EXISTS (SELECT 1 FROM users u
      WHERE u.handle = want.handle
    AND u.deleted_at IS NULL)`,
    [named],
  );
  await count(
    'App keys of an App that was not named',
    `SELECT count(*) AS n FROM app_keys k JOIN apps a ON a.id = k.app_id WHERE a.urn <> ALL ($1::text[])`,
    [input.keepCredentialsOfApps],
  );
  await count(
    'administrators that were not named',
    `SELECT count(*) AS n FROM users WHERE 'ADMIN' = ANY (roles) AND handle <> ALL ($1::text[])`,
    [input.admins],
  );
  await count(
    'server rows with another address or organization',
    `SELECT count(*) AS n FROM hadron_server s WHERE s.url <> $1 OR NOT EXISTS (SELECT 1 FROM organizations o
    WHERE o.id = s.organization_id AND o.urn = $2)`,
    [input.serverUrl, input.serverOrganization],
  );
  // Each named Agent where it went: the URN `renames` names for it (#8266), else `<serverOrganization>:<slug>`. Without
  // the map a mapped Agent would be looked for at the URN it was kept off, which another kept Agent holds.
  const mapped = new Map(Object.entries(input.renames ?? {}).map(([old, to]) => [old.toLowerCase(), to]));
  await count(
    'named Agents that are not owned by the server organization',
    `SELECT count(*) AS n FROM unnest($1::text[]) want(urn) WHERE NOT EXISTS (SELECT 1 FROM agents a
    JOIN organizations o ON o.id = a.organization_id
    WHERE lower(a.urn) = lower(want.urn) AND o.urn = $2)`,
    [
      input.keepAgents.map(
        (urn) => mapped.get(urn.toLowerCase()) ?? newUrnOf(urn, input.serverOrganization),
      ),
      input.serverOrganization,
    ],
  );
  out.push(...(await renameFindings(c, cat, [...new Set([...renamed, ...input.keepAgents])])));
  for (const t of await disabledTriggers(c)) out.push(`trigger is off: ${t}`);
  return [...failing(out), ...(removed ? await removedValues(c, cat, input, removed, scan) : [])];
}

/** Regular expressions that match a handle as the first part of a URN, in chunks so none grows too large. The second
 * list reads them inside a JSON string. */
function handlePatterns(handles: string[]): { text: string[]; json: string[] } {
  // An empty handle would build `^(hrn:[a-z]+:)?():`, which every value starting with `:` matches (#8459 item 3).
  if (handles.includes(''))
    throw new KeepRefusal("the plan's removed handles hold an empty handle, which would match every value");
  const esc = (h: string) => h.replace(/[\\.^$*+?()[\]{}|]/g, '\\$&');
  const text: string[] = [];
  const json: string[] = [];
  for (let i = 0; i < handles.length; i += 300) {
    const alt = handles
      .slice(i, i + 300)
      .map(esc)
      .join('|');
    text.push(`^(hrn:[a-z]+:)?(${alt}):`);
    json.push(`"(hrn:[a-z]+:)?(${alt}):`);
  }
  return { text, json };
}

/**
 * The characters a URN atom may hold (cor:urn:010:01: letters, digits, `.`, `_` and `-`). Any other character, or the
 * start or end of the value, bounds a segment (#8342).
 */
const NOT_ATOM = '[^A-Za-z0-9._-]';
/**
 * The right-hand bound of a segment: as {@link NOT_ATOM}, or a run of `.` that ends the value or is followed by a
 * non-atom character. A full stop that ends a sentence (`see hrn:org:company.`) ends the URN; `company.example` does
 * not.
 */
const RIGHT = `($|${NOT_ATOM}|\\.+($|${NOT_ATOM}))`;
/**
 * Regular expressions that match a removed organization's URN, current or former, as a URN or an address names it
 * (#8342), in chunks of 300 like {@link handlePatterns}. The second list reads them in a JSON document, where a whole
 * string is quoted.
 *
 * A bare root, with neither `.` nor `:` (`company`), counts only as a segment in a root's place: followed by `:`
 * (`company:mem`, `hrn:node:company:x`), after `:`, `/` or `@` (`hrn:org:company`, `https://company/`, `a@company`), or
 * as the whole value (a text value or a list element, trailing full stops aside) or a whole JSON string, also inside
 * JSON kept as text (`{"org":"company"}`). A whole JSON string is any `"company"`: a JSON key, and a bare root quoted
 * in prose (`He said "company"`), count too (an over-hit, accepted so that JSON kept in text columns is read; #8359
 * item 9). In prose (`the company is`), inside a longer atom (`accompany`, `company-x`) or next to an atom character
 * (`company.example`) it is a word, not a reference.
 *
 * A URN with a `.` (a dotted root such as `baragaun.com`) or a `:` (a former form) counts wherever it stands as a
 * segment, prose included: a domain written without a scheme is a reference a reader follows, and no English word
 * looks like one (Xan's gate amendment on #8342). Its right bound is {@link RIGHT}. Its left bound is the start of
 * the value or a {@link NOT_ATOM} character; for a URN that contains a `.` anywhere, a `.` on the left counts too,
 * so a host under a removed domain (`srv.gone.test`) is a hit (Xan's second amendment on #8342). That test reads the
 * whole URN, so a colon-form former URN with a dotted root (`hrn:org:acme.corp`) gets the `.` bound as well and
 * `x.hrn:org:acme.corp` is a hit: the safe side, kept on purpose (#8359 item 12). A URN with colons and no `.` does
 * not.
 */
function orgUrnPatterns(urns: string[]): { text: string[]; json: string[] } {
  // An empty URN would build `()` patterns that match every value (#8359 item 3).
  if (urns.includes(''))
    throw new KeepRefusal("the plan's removed URNs hold an empty URN, which would match every value");
  const esc = (h: string) => h.replace(/[\\.^$*+?()[\]{}|]/g, '\\$&');
  const text: string[] = [];
  const json: string[] = [];
  const bare = urns.filter((u) => !/[.:]/.test(u));
  const dotted = urns.filter((u) => /[.:]/.test(u));
  for (let i = 0; i < bare.length; i += 300) {
    const alt = bare.slice(i, i + 300).map(esc).join('|');
    const root = `(^|${NOT_ATOM})(${alt}):|[:/@](${alt})${RIGHT}`;
    // A whole JSON string, in a jsonb document or in JSON kept in a text column, its quotes escaped or not (#8358).
    const quoted = `"(${alt})\\.*\\\\?"`;
    text.push(`${root}|${quoted}|^(${alt})\\.*$`);
    json.push(`${root}|${quoted}`);
  }
  // A host under a removed domain is that organization's too (`srv.gone.test`, Otto's practice round on #8342): for a
  // URN with a `.`, a `.` on its left is a boundary as well. A colon-only former URN keeps the plain bound.
  const domains = dotted.filter((u) => u.includes('.'));
  const colons = dotted.filter((u) => !u.includes('.'));
  for (const [list, left] of [[domains, `(^|${NOT_ATOM}|\\.)`], [colons, `(^|${NOT_ATOM})`]] as const) {
    for (let i = 0; i < list.length; i += 300) {
      const alt = list.slice(i, i + 300).map(esc).join('|');
      const segment = `${left}(${alt})${RIGHT}`;
      text.push(segment);
      json.push(segment);
    }
  }
  return { text, json };
}

/**
 * A kept row that still holds a removed organization's id, URN or former URN (#7929). Every text, text[] and jsonb
 * column of every table that is not emptied is read, whatever its name, so a URN column, a list, a document and a
 * column the reference rules call NOT_A_REFERENCE are all seen. One line per `table.column` with a count, never a
 * value. A column the operator has read goes in `allowReferences` as `table.column:count`: up to that many rows pass,
 * one more fails. A URN is a hit where it stands as a URN segment ({@link orgUrnPatterns}, #8342): a kept URN under a
 * removed one (`company:mem`, `hrn:node:gone.test:docs`) and, for a dotted root, a host under it (`srv.gone.test`) are
 * hits too, and the operator reads the count and decides. A longer atom that only begins with it (`company-x`,
 * `gone.test.example`) is not.
 */
export async function removedValues(
  c: Client,
  cat: Catalog,
  input: KeepInput,
  removed: Removed,
  scan?: ScanTiming,
): Promise<Finding[]> {
  if (!removed.ids.length && !removed.urns.length && !removed.handles.length) return [];
  // An empty id would match every empty value and every empty JSON string (#8459 item 3). A blank one is not refused:
  // that would change what hits.
  if (removed.ids.includes(''))
    throw new KeepRefusal("the plan's removed ids hold an empty id, which would match every empty value");
  // The clock starts before the catalog is read, so the time is the whole scan, not only the counting loop.
  const started = performance.now();
  const allowed = new Map<string, number>();
  for (const entry of input.allowReferences ?? []) {
    const m = ALLOW_ENTRY.exec(entry);
    if (!m) throw new KeepRefusal(`allowReferences: "${entry}" is not table.column:count`);
    allowed.set(m[1], Number(m[2]));
  }
  // The base type of a domain, and the element type of an array, decide what a column holds.
  const { rows: all } = await c.query(
    `SELECT c.relname AS t, a.attname AS col, format_type(COALESCE(NULLIF(y.typbasetype, 0), a.atttypid), NULL) AS ty,
            COALESCE(NULLIF(y.typbasetype, 0), a.atttypid) IN (SELECT oid FROM pg_type WHERE typcategory = 'S')
              AS plain,
            COALESCE(el.typcategory, '') AS elcat, COALESCE(el.typname, '') AS elname
       FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       JOIN pg_type y ON y.oid = a.atttypid LEFT JOIN pg_type b
         ON b.oid = COALESCE(NULLIF(y.typbasetype, 0), a.atttypid)
       LEFT JOIN pg_type el ON el.oid = b.typelem AND b.typcategory = 'A'
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> '${MARKER}'
        AND a.attgenerated = '' ORDER BY 1, a.attnum`,
  );
  const SCANNED = /^((text|character varying(\(\d+\))?|character(\(\d+\))?|citext)(\[\])?|jsonb?)$/;
  const rows = all.filter((x) => SCANNED.test(x.ty));
  // A column that holds text or JSON in a shape the scan does not read must not pass as read.
  const unread = all.filter(
    (x) =>
      !SCANNED.test(x.ty) &&
      cat.rules[x.t] !== 'none' &&
      cat.tables.includes(x.t) &&
      (x.plain || x.elcat === 'S' || ['json', 'jsonb'].includes(x.elname) || ['json', 'jsonb'].includes(x.ty)),
  );
  if (unread.length)
    throw new KeepRefusal(
      `the scan for a removed organization's values does not read these columns: ` +
        unread.map((x) => `${x.t}.${x.col}`).join(', '),
    );
  const out: Finding[] = [];
  const handles = handlePatterns(removed.handles);
  const urns = orgUrnPatterns(removed.urns);
  const read = rows.filter((x) => cat.rules[x.t] !== 'none' && cat.tables.includes(x.t));
  const unknown = [...allowed.keys()].filter((k) => !read.some((x) => `${x.t}.${x.col}` === k));
  if (unknown.length)
    throw new KeepRefusal(`allowReferences names a column the scan does not read: ${unknown.join(', ')}`);
  for (const r of read) {
    const col = `t.${quoteIdent(r.col)}`;
    // An id is a whole value (a list element, or a JSON string): a short id inside a longer value is not the
    // organization's. A URN is read as a URN segment in a root's place (#8342): a node URN of a removed memory starts
    // with it, a word that merely spells it does not. A handle is the first part of a URN: in a list element or a text
    // value, and inside a JSON string.
    const isJson = r.ty.startsWith('json');
    const holds = r.ty.endsWith('[]')
      ? `EXISTS (SELECT 1 FROM unnest(${col}) e(v) WHERE e.v = ANY ($1::text[])
        OR e.v ~ ANY ($2::text[])
        OR e.v ~ ANY ($3::text[]))`
      : isJson
        ? `EXISTS (SELECT 1 FROM unnest($1::text[]) w(id) WHERE strpos(${col}::text, '"' || w.id || '"') > 0)
          OR ${col}::text ~ ANY ($2::text[])
          OR ${col}::text ~ ANY ($3::text[])`
        : `${col}::text = ANY ($1::text[])
          OR ${col}::text ~ ANY ($2::text[]) OR ${col}::text ~ ANY ($3::text[])`;
    const params = [removed.ids, isJson ? urns.json : urns.text, isJson ? handles.json : handles.text];
    const n = Number(
      (await c.query(`SELECT count(*) AS n FROM ${quoteIdent(r.t)} t WHERE ${holds}`, params)).rows[0].n,
    );
    const accepted = allowed.get(`${r.t}.${r.col}`) ?? 0;
    if (n > accepted)
      out.push({
        line: `${r.t}.${r.col} holds a removed organization's value: ${n}${accepted ? `, ${accepted} accepted` : ''}`,
        failing: true,
      });
    // An allowance larger than the hits is shown, so the operator sees that room is left (#8000 item 5); one with no
    // hit at all too, as `0 of M allowed`, so an allowance nobody uses is seen (#8132 item 1). Neither fails.
    else if (n || accepted)
      out.push({
        line: `${r.t}.${r.col} accepted: ${n}${accepted > n ? ` of ${accepted} allowed` : ''}`,
        failing: false,
      });
  }
  if (scan) scan.seconds = (performance.now() - started) / 1000;
  return out;
}

/**
 * The check on its own, for a copy that was cut down earlier. `alreadyBroken` is the plan's list; `undefined`, every
 * broken link counts as a finding. `removed` is the plan's too, and has no default (#8000 item 1): `null` is "there is
 * no plan, so the scan for a removed organization's values did not run", because after the wipe nothing else says
 * what they were. `scan` is told how long that scan took.
 * `renamed` is the plan's old URNs (#7862); without them only the named Agents' are looked for.
 */
export async function check(
  url: string,
  input: KeepInput,
  safety: Safety,
  alreadyBroken: Plan['alreadyBroken'] | undefined,
  planFor: Identity | undefined,
  removed: Removed | null,
  renamed: readonly string[],
  scan?: ScanTiming,
): Promise<Finding[]> {
  refuseInput(input);
  return connected(url, async (c) => {
    const me = await refuseServing(c, safety);
    // A plan of another database lists other broken links, and so would hide new ones here.
    if (planFor && (planFor.database !== me.database || planFor.oid !== me.oid || planFor.cluster !== me.cluster))
      throw new KeepRefusal('the plan was made for another database');
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      await room(c);
      const cat = await readCatalog(c);
      return [
        ...failing(await newlyBroken(c, cat, alreadyBroken ?? {})),
        ...(await findings(c, cat, input, removed, renamed, scan)),
      ];
    } finally {
      await c.query('ROLLBACK').catch(() => {});
    }
  });
}
