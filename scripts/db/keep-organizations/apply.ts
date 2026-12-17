/** The guards, the clean-up of kept rows, the check and the two runs of the keep-organizations tool (epic #7095). */
import { Client } from 'pg';
import { broken, buildKeepSets, type Catalog, type KeepInput, KeepRefusal, keepWhere, makePlan, type Plan, readCatalog, removeTheRest } from './engine.js';
import { RULES } from './rules.js';

export const MARKER = '_keep_organizations_copy';
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

export interface Identity { database: string; oid: string; cluster: string }
export async function identity(c: Client): Promise<Identity> {
  return (await c.query(
    `SELECT current_database() AS database, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid, (SELECT system_identifier::text FROM pg_control_system()) AS cluster`,
  )).rows[0];
}

export interface Safety {
  /** System identifiers of every cluster that serves people. Never empty: the operator has to have looked them up. */
  liveClusters: string[];
  /** The database name, typed by the operator. */
  confirm: string;
}

/** Everything that must hold before this database may be marked or changed. */
async function refuseLive(c: Client, safety: Safety): Promise<Identity> {
  const me = await identity(c);
  if (!safety.liveClusters.length || safety.liveClusters.some((id) => !/^\d{15,20}$/.test(id))) {
    throw new KeepRefusal('name the system identifier of every live cluster (SELECT system_identifier FROM pg_control_system())');
  }
  if (safety.liveClusters.includes(me.cluster)) throw new KeepRefusal('this cluster is on the list of live clusters');
  if (safety.confirm !== me.database) throw new KeepRefusal('the typed database name is not the name of this database');
  const others = Number((await c.query(
    `SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`,
  )).rows[0].n);
  if (others) throw new KeepRefusal(`${others} other session(s) are connected to this database`);
  return me;
}

/** Written once, right after the restore: this database, in this cluster, is a copy that may be cut down. */
export async function markCopy(url: string, safety: Safety): Promise<void> {
  await connected(url, async (c) => {
    const me = await refuseLive(c, safety);
    await c.query('BEGIN');
    await c.query(`CREATE TABLE ${MARKER} (database text NOT NULL, oid text NOT NULL, cluster text NOT NULL, marked_at timestamptz NOT NULL DEFAULT now())`);
    await c.query(`INSERT INTO ${MARKER} (database, oid, cluster) VALUES ($1, $2, $3)`, [me.database, me.oid, me.cluster]);
    await c.query('COMMIT');
  });
}

async function refuseUnmarked(c: Client, me: Identity): Promise<void> {
  const there = (await c.query(`SELECT to_regclass('public.${MARKER}') IS NOT NULL AS yes`)).rows[0].yes;
  const rows = there ? (await c.query(`SELECT database, oid, cluster FROM ${MARKER}`)).rows : [];
  // A marker that travelled here inside a dump names the database it was made in, not this one.
  if (rows.length !== 1 || rows[0].database !== me.database || rows[0].oid !== me.oid || rows[0].cluster !== me.cluster) {
    throw new KeepRefusal('this database does not carry its own copy marker: run mark on the restored copy first');
  }
}

async function connected<T>(url: string, run: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: url, application_name: 'keep-organizations' });
  await c.connect();
  try {
    return await run(c);
  } finally {
    await c.end();
  }
}

/** What would happen. Rolled back, so nothing stays but the answer. */
export async function plan(url: string, input: KeepInput): Promise<Plan> {
  return connected(url, async (c) => {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const cat = await readCatalog(c);
      await buildKeepSets(c, cat, input);
      return await makePlan(c, cat, input);
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

/** One transaction: all of it or none of it, the triggers included. */
export async function apply(url: string, input: KeepInput, planHash: string, safety: Safety): Promise<Plan> {
  return connected(url, async (c) => {
    const me = await refuseLive(c, safety);
    await refuseUnmarked(c, me);
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const cat = await readCatalog(c);
      await refuseDisabledTriggers(c);
      for (const t of cat.tables) await c.query(`LOCK TABLE ${q(t)} IN ACCESS EXCLUSIVE MODE`);
      await buildKeepSets(c, cat, input);
      const now = await makePlan(c, cat, input);
      if (now.hash !== planHash) throw new KeepRefusal('the plan has changed: run plan again and read it');
      for (const t of cat.tables) await c.query(`ALTER TABLE ${q(t)} DISABLE TRIGGER USER`);
      await quiet(c, input);
      await removeTheRest(c, cat);
      await recount(c);
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const t of cat.tables) await c.query(`ALTER TABLE ${q(t)} ENABLE TRIGGER USER`);
      const wrong = [...(await countsDiffer(c, cat, now)), ...(await newlyBroken(c, cat, now)), ...(await findings(c, cat, input))];
      if (wrong.length) throw new KeepRefusal(`the result does not pass the check, nothing was changed:\n${wrong.join('\n')}`);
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
  return (await c.query(
    `SELECT t.tgrelid::regclass || '.' || t.tgname AS name FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid
      WHERE r.relnamespace = 'public'::regnamespace AND t.tgenabled <> 'O' ORDER BY 1`,
  )).rows.map((r) => r.name);
}

/** Kept rows: nothing personal on a stub, nothing encrypted, nothing that runs or reaches outside. */
async function quiet(c: Client, input: KeepInput): Promise<void> {
  const FULL = 'SELECT id FROM pg_temp.keep_full_users';
  await c.query(
    `UPDATE users SET handle = 'removed-' || id, policy = NULL, github_id = NULL, github_username = NULL, google_id = NULL, apple_id = NULL,
            identity_provider = NULL, external_id = NULL, external_app_id = NULL, name = NULL, email = NULL, avatar_url = NULL, roles = '{}', principal_id = NULL,
            deleted_at = COALESCE(deleted_at, now())
      WHERE id NOT IN (${FULL})`,
  );
  await c.query(`UPDATE users SET roles = CASE WHEN handle = ANY ($1::text[]) THEN '{READER,ADMIN}'::"Role"[] ELSE '{READER}'::"Role"[] END WHERE id IN (${FULL})`, [input.admins]);
  await c.query(`UPDATE workers SET held_by_user_id = NULL, held_at = NULL WHERE held_by_user_id NOT IN (${FULL})`);
  await c.query(`UPDATE passkey_credentials SET revoked_at = GREATEST(now(), registered_at) WHERE revoked_at IS NULL`);

  await c.query(`UPDATE organizations SET github_installation_id = NULL, github_app_id = NULL, github_app_private_key_encrypted = NULL`);
  await c.query(`UPDATE memories SET source = NULL, source_token_encrypted = NULL, source_token_expires_at = NULL, read_branch = NULL, write_branch = NULL`);
  await c.query(`UPDATE ai_service_configs SET api_key_encrypted = NULL, api_key_preview = NULL`);
  // The stamp keys are ours and encrypted, so the stamps made with them go as a whole (chk_node_signature_stamp).
  await c.query(`UPDATE node_signatures SET ceremony_stamp = NULL, stamp_key_id = NULL, stamp_memory_id = NULL, stamp_owner_kind = NULL, stamp_owner_id = NULL WHERE stamp_key_id IS NOT NULL`);

  await c.query(`UPDATE agent_schedules SET enabled = false, next_run_at = NULL`);
  await c.query(`UPDATE app_runs SET status = 'CANCELLED', finished_at = now() WHERE status IN ('PENDING', 'RUNNING')`);
  await c.query(`UPDATE apps SET uninstalled_at = COALESCE(uninstalled_at, now()) WHERE urn = ANY ($1::text[])`, [input.uninstallApps]);
  await c.query(`UPDATE sessions SET ended_at = now(), end_reason = 'ended' WHERE ended_at IS NULL AND app_id IN (SELECT id FROM apps WHERE uninstalled_at IS NOT NULL)`);

  const servers = await c.query(`UPDATE hadron_server SET url = $1, organization_id = (SELECT id FROM organizations WHERE urn = $2), last_heartbeat_at = NULL`, [input.serverUrl, input.fullPeopleOf[0] ?? input.keepOrganizations[0]]);
  if (servers.rowCount !== 1) throw new KeepRefusal(`expected one hadron_server row, found ${servers.rowCount}`);
}

/** What the switched-off triggers would have kept in step. */
async function recount(c: Client): Promise<void> {
  await c.query('DELETE FROM memory_node_pending');
  await c.query('DELETE FROM memory_node_totals');
  await c.query(`INSERT INTO memory_node_totals (memory_id, live_nodes) SELECT m.id, count(n.id) FROM memories m LEFT JOIN nodes n ON n.memory_id = m.id AND n.deleted_at IS NULL GROUP BY m.id`);
}

/** Tables `recount` rebuilds, so their size is not the plan's. */
const REBUILT = ['memory_node_pending', 'memory_node_totals'];
async function countsDiffer(c: Client, cat: Catalog, p: Plan): Promise<string[]> {
  const out: string[] = [];
  for (const t of cat.tables) {
    if (REBUILT.includes(t)) continue;
    const n = Number((await c.query(`SELECT count(*) AS n FROM ${q(t)}`)).rows[0].n);
    if (n !== p.tables[t].keep) out.push(`count: ${t} has ${n} rows, the plan says ${p.tables[t].keep}`);
  }
  return out;
}

/** A column without a foreign key may only name a missing row where it already did before the wipe. */
async function newlyBroken(c: Client, cat: Catalog, p: Plan): Promise<string[]> {
  return Object.entries(await broken(c, cat, () => 'true'))
    .filter(([link, n]) => n > (p.alreadyBroken[link] ?? 0))
    .map(([link, n]) => `${link} names a missing row: ${n}, before the wipe ${p.alreadyBroken[link] ?? 0}`);
}

/** The check. It reads the finished database only, never the keep sets, so a mistake there cannot hide itself. */
export async function findings(c: Client, cat: Catalog, input: KeepInput): Promise<string[]> {
  const out: string[] = [];
  const count = async (label: string, sql: string, params: unknown[] = []) => {
    const n = Number((await c.query(sql, params)).rows[0].n);
    if (n) out.push(`${label}: ${n}`);
  };
  await count('organizations that were not named', `SELECT count(*) AS n FROM organizations WHERE urn <> ALL ($1::text[])`, [input.keepOrganizations]);
  await count('named organizations that are missing', `SELECT cardinality($1::text[]) - count(*) AS n FROM organizations WHERE urn = ANY ($1::text[])`, [input.keepOrganizations]);
  for (const t of cat.tables) if (RULES[t] === 'none') await count(`rows in ${t}, which must be empty`, `SELECT count(*) AS n FROM ${q(t)}`);
  for (const r of cat.refs.filter((x) => x.fk && RULES[x.table] !== 'none')) {
    await count(`${r.table}.${r.column} names a missing row of ${r.target}`, `SELECT count(*) AS n FROM ${q(r.table)} t WHERE t.${q(r.column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${q(r.target)} x WHERE x.${q(cat.key.get(r.target) ?? 'id')} = t.${q(r.column)})`);
  }
  for (const [label, sql] of [
    ['agents whose system memory is missing', `SELECT count(*) AS n FROM agents a WHERE a.deleted_at IS NULL AND a.system_memory_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = a.system_memory_id)`],
    ['agents whose boot prompt is missing', `SELECT count(*) AS n FROM agents a WHERE a.deleted_at IS NULL AND a.boot_prompt_node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = a.boot_prompt_node_id)`],
    ['deleted people who still have personal data', `SELECT count(*) AS n FROM users WHERE handle LIKE 'removed-%' AND num_nonnulls(name, email, github_username, google_id, apple_id, external_id, avatar_url) > 0`],
    ['organizations bound to GitHub', `SELECT count(*) AS n FROM organizations WHERE num_nonnulls(github_installation_id, github_app_id, github_app_private_key_encrypted) > 0`],
    ['memories bound to a repository', `SELECT count(*) AS n FROM memories WHERE num_nonnulls(source, source_token_encrypted, write_branch) > 0`],
    ['AI keys', `SELECT count(*) AS n FROM ai_service_configs WHERE api_key_encrypted IS NOT NULL`],
    ['enabled schedules', `SELECT count(*) AS n FROM agent_schedules WHERE enabled`],
    ['open runs', `SELECT count(*) AS n FROM app_runs WHERE status IN ('PENDING', 'RUNNING')`],
    ['usable passkeys', `SELECT count(*) AS n FROM passkey_credentials WHERE revoked_at IS NULL`],
  ] as const) await count(label, sql);
  await count('App keys of an App that was not named', `SELECT count(*) AS n FROM app_keys k JOIN apps a ON a.id = k.app_id WHERE a.urn <> ALL ($1::text[])`, [input.keepCredentialsOfApps]);
  await count('administrators that were not named', `SELECT count(*) AS n FROM users WHERE 'ADMIN' = ANY (roles) AND handle <> ALL ($1::text[])`, [input.admins]);
  for (const t of await disabledTriggers(c)) out.push(`trigger is off: ${t}`);
  return out;
}

/**
 * The check on its own, for a copy that was cut down earlier. `alreadyBroken` is the plan's list; without it every
 * broken link counts as a finding.
 */
export async function check(url: string, input: KeepInput, alreadyBroken: Plan['alreadyBroken'] = {}): Promise<string[]> {
  return connected(url, async (c) => {
    await c.query('BEGIN READ ONLY');
    try {
      const cat = await readCatalog(c);
      return [...(await newlyBroken(c, cat, { alreadyBroken } as Plan)), ...(await findings(c, cat, input))];
    } finally {
      await c.query('ROLLBACK');
    }
  });
}

export { KeepRefusal, keepWhere };
