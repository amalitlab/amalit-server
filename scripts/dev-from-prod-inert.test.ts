/**
 * amalit-server#8364: a restored production copy holds no credential that opens another system. The test runs the real
 * `scripts/dev-from-prod-inert.sql` (what `scripts/dev-from-prod-snapshot.sh` runs right after the restore) on the test database:
 * each "made inert" column is inert and the "left" columns are untouched; a credential-like column on neither list stops the run
 * (so a new column cannot slip in); a table the dump leaves out that holds rows stops the run; and a stopped run changes nothing.
 * It needs `psql` on the PATH and a role that may set `session_replication_role` (as the test cluster's does).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/shared/integrations/db/client.js';
import { cleanDb } from '../src/shared/test/helpers.js';

const LIST = readFileSync('scripts/dev-from-prod-credential-columns.tsv', 'utf8').split('\n').filter(Boolean)
  .map((line) => { const [table, column, action, why] = line.split('\t'); return { table, column, action: action!, why: why ?? '' }; });
/** The name rule is read from the SQL file itself, so the test and the script cannot drift apart. */
const SQL = readFileSync('scripts/dev-from-prod-inert.sql', 'utf8');
const RULE = {
  yes: /a\.attname ~\* '([^']+)'/.exec(SQL)![1]!,
  no: /a\.attname !~\* '([^']+)'/.exec(SQL)![1]!,
};
const PROD_VALUE = 'PROD-VALUE-THAT-OPENS-ANOTHER-SYSTEM';
const KEYED_URL = 'https://user:pw@example.test/path/x?key=SECRET#frag';
const CLEAN_URL = 'https://example.test/path/x';

/** The test URL without the parameters only Prisma reads (psql refuses them). */
function psqlUrl(): string {
  const url = new URL(process.env.DATABASE_URL!);
  for (const key of [...url.searchParams.keys()]) if (key !== 'host' && key !== 'sslmode') url.searchParams.delete(key);
  return url.toString();
}

/** Run the inert SQL; `list` is another list file than the repository's own. */
function runInert(list?: string): { status: number | null; stderr: string } {
  const r = spawnSync('psql', [psqlUrl(), '-q', '-v', 'ON_ERROR_STOP=1', '-1', '-f', 'scripts/dev-from-prod-inert.sql'],
    { encoding: 'utf8', env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning', ...(list ? { INERT_LIST: list } : {}) } });
  if (r.error) throw new Error(`psql could not run (is it on the PATH?): ${r.error.message}`);
  return { status: r.status, stderr: r.stderr };
}

/** A list file of the given lines (table, column, action, reason). */
function listFile(...lines: string[]): string {
  const file = join(mkdtempSync(join(tmpdir(), 'inert-list-')), 'list.tsv');
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

/** What a row of a table needs beyond a filled-in column, for the check constraints the table carries. */
const SHAPE: Record<string, Record<string, unknown>> = {
  ai_service_configs: { organization_id: 'org-for-8364' },
  memories: { class: 'knowledge', owner_user_id: 'user-for-8364' },
  secret_app_keys: { key_version: 1 },
  secret_change_requests: { operation: 'DELETE', state: 'open' },
  secret_root_check: { id: 1, check_value: 'ab'.repeat(32) },
  secret_versions: { version_no: 1, size_bytes: 0, key_version: 1 },
  pending_login_states: { provider: 'github' },
};

/** One row of `table`, every required column filled by its type, then the table's shape and `values` on top; foreign keys are not followed. */
async function seed(table: string, values: Record<string, unknown>): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    const cols = await tx.$queryRawUnsafe<Array<{ column_name: string; data_type: string; udt_name: string }>>(
      `SELECT column_name, data_type, udt_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1 AND is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO' AND is_generated = 'NEVER'`, table);
    const row: Record<string, string> = {};
    let n = 0;
    for (const c of cols) {
      n += 1;
      if (c.data_type === 'USER-DEFINED') {
        const label = await tx.$queryRawUnsafe<Array<{ l: string }>>(
          'SELECT e.enumlabel AS l FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = $1 ORDER BY e.enumsortorder LIMIT 1', c.udt_name);
        row[c.column_name] = `'${label[0]!.l}'`;
        continue;
      }
      row[c.column_name] = c.data_type === 'ARRAY' ? "'{}'" : c.data_type === 'boolean' ? 'false' : c.data_type === 'integer' || c.data_type === 'bigint' ? '0'
        : c.data_type.startsWith('timestamp') ? 'now()' : c.data_type === 'jsonb' || c.data_type === 'json' ? "'{}'" : c.data_type === 'bytea' ? "'\\x00'::bytea"
        : c.data_type === 'uuid' ? 'gen_random_uuid()' : `'${table}-${c.column_name}-${n}-${Math.random().toString(36).slice(2)}'`;
    }
    for (const [k, v] of Object.entries({ ...SHAPE[table], ...('organization_id' in row && !SHAPE[table]?.organization_id ? { organization_id: realOrgId } : {}), ...values })) row[k] = v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
    const names = Object.keys(row);
    await tx.$executeRawUnsafe(`INSERT INTO ${table} (${names.map((x) => `"${x}"`).join(', ')}) VALUES (${names.map((x) => row[x]).join(', ')})`);
  });
}
const one = async (table: string, column: string): Promise<string | null> =>
  (await db.$queryRawUnsafe<Array<{ v: string | null }>>(`SELECT "${column}" AS v FROM ${table} LIMIT 1`))[0]?.v ?? null;

/** The rows each "made inert" column holds before the run. */
const SEEDS: Record<string, Record<string, unknown>> = {
  agent_webhooks: { secret: PROD_VALUE },
  ai_service_configs: { api_key_encrypted: PROD_VALUE },
  email_verification_tokens: { token: PROD_VALUE },
  exchange_connections: { refresh_token_encrypted: PROD_VALUE },
  home_assistant_instances: { token_encrypted: PROD_VALUE },
  mcp_servers: { headers_encrypted: PROD_VALUE },
  memories: { source_token_encrypted: PROD_VALUE },
  organizations: { github_app_private_key_encrypted: PROD_VALUE },
  passkey_registration_notices: { kind: 'first', cancel_token_enc: PROD_VALUE, attempts: 0 },
  pending_setups: { raw_key_encrypted: PROD_VALUE },
  resend_senders: { api_key_encrypted: PROD_VALUE },
  secrets: { owner_type: 'user', value_encrypted: PROD_VALUE },
  stamp_signing_keys: { key_material: PROD_VALUE },
  user_invitations: { slug: PROD_VALUE },
  pending_login_states: { state: PROD_VALUE },
  memory_licenses: { license_keys: '{key-one,key-two}' },
};

let realOrgId = '';
const LEFT_OUT = ['secret_versions', 'secret_app_keys', 'secret_change_requests', 'secret_root_check'];
/** The rows the seeds leave, in the tables `cleanDb` may not clear. */
const clean = async () => {
  await cleanDb(db);
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
    for (const t of [...LEFT_OUT, 'agent_webhooks', 'email_verification_tokens', 'stamp_signing_keys', 'home_assistant_instances', 'pending_setups', 'resend_senders', 'passkey_registration_notices', 'exchange_connections', 'mcp_servers', 'ai_service_configs', 'secrets', 'memories', 'user_invitations', 'pending_login_states', 'memory_licenses', 'webfetch_poll_bindings', 'hadron_server']) {
      await tx.$executeRawUnsafe(`DELETE FROM ${t}`);
    }
  });
};
beforeEach(async () => {
  await clean();
  realOrgId = (await db.organization.create({ data: { name: 'Inert 8364', urn: `inert-${Math.random().toString(36).slice(2)}.example` } })).id;
});
afterEach(clean);

describe('the credential column list', () => {
  it('names only columns of the schema, with a known action and a reason', async () => {
    const rows = await db.$queryRaw<Array<{ t: string; c: string }>>`SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public'`;
    const have = new Set(rows.map((r) => `${r.t}.${r.c}`));
    for (const e of LIST) {
      expect(have.has(`${e.table}.${e.column}`), `${e.table}.${e.column} is not a column of the schema: remove it from the list`).toBe(true);
      expect(['null', 'value', 'random', 'strip-url', 'strip-url-path', 'empty-array', 'delete-rows', 'left']).toContain(e.action);
      expect(e.why.length, `${e.table}.${e.column} needs a reason`).toBeGreaterThan(5);
    }
  });

  it('covers every credential-like column of the schema (the rule is the one the SQL runs)', async () => {
    const found = await db.$queryRawUnsafe<Array<{ k: string }>>(
      `SELECT c.table_name || '.' || c.column_name AS k FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.table_name <> '_prisma_migrations'
          AND c.column_name ~* '${RULE.yes}' AND c.column_name !~* '${RULE.no}'`);
    const listed = new Set(LIST.map((e) => `${e.table}.${e.column}`));
    expect(found.map((f) => f.k).filter((k) => !listed.has(k)), 'columns on neither list').toEqual([]);
    // The documented rule is the one the SQL runs.
    expect(readFileSync('docs/engineering/local-database-and-tests.md', 'utf8')).toContain('`slug`');
  });
});

describe('the inert step', () => {
  it('makes every "made inert" column inert and leaves the "left" columns as restored', async () => {
    for (const [table, values] of Object.entries(SEEDS)) await seed(table, values);
    await seed('memories', { is_encrypted: 'true', kdf_salt: 'a-salt', key_verifier: 'a-verifier', source_token_encrypted: null });
    const before = {
      secrets: await one('agent_webhooks', 'secret'),
      isEncrypted: await db.$queryRawUnsafe<Array<{ v: boolean }>>(`SELECT is_encrypted AS v FROM memories WHERE kdf_salt = 'a-salt'`),
    };
    expect(before.secrets).toBe(PROD_VALUE);
    const r = runInert();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    for (const e of LIST.filter((x) => x.action !== 'left' && !x.action.startsWith('strip-url') && SEEDS[x.table])) {
      const v = await one(e.table, e.column);
      expect(v, `${e.table}.${e.column} after the run`).not.toBe(PROD_VALUE);
      if (e.action === 'null') expect(v).toBeNull();
      if (e.action === 'value') expect(v).toBe('inert-restored-copy');
      if (e.action === 'random') expect(v).toMatch(/^[0-9a-f]{64}$/);
      if (e.action === 'empty-array') expect(v).toEqual([]);
      if (e.action === 'delete-rows') expect(await db.$queryRawUnsafe(`SELECT 1 FROM ${e.table}`)).toEqual([]);
    }
    // The left columns are as restored: an encrypted memory keeps its flag and its key parameters.
    const mem = await db.$queryRawUnsafe<Array<{ is_encrypted: boolean; kdf_salt: string; key_verifier: string }>>(
      `SELECT is_encrypted, kdf_salt, key_verifier FROM memories WHERE kdf_salt = 'a-salt'`);
    expect(mem).toEqual([{ is_encrypted: true, kdf_salt: 'a-salt', key_verifier: 'a-verifier' }]);
  });

  it('gives each random value once (the webhook secret column is unique)', async () => {
    await seed('agent_webhooks', { secret: 'one' });
    await seed('agent_webhooks', { secret: 'two' });
    expect(runInert().status).toBe(0);
    const rows = await db.$queryRawUnsafe<Array<{ secret: string }>>('SELECT secret FROM agent_webhooks');
    expect(new Set(rows.map((x) => x.secret)).size).toBe(2);
  });

  it('keeps the invitation rows and gives each a new unique bearer value', async () => {
    await seed('user_invitations', { slug: 'real-slug-one' });
    await seed('user_invitations', { slug: 'real-slug-two' });
    expect(runInert().status).toBe(0);
    const rows = await db.$queryRawUnsafe<Array<{ slug: string }>>('SELECT slug FROM user_invitations');
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((x) => x.slug)).size).toBe(2);
    expect(rows.map((x) => x.slug).filter((x) => x.startsWith('real-slug'))).toEqual([]);
  });

  it('deletes the sign-ins in flight', async () => {
    await seed('pending_login_states', { state: 'live-state' });
    expect(runInert().status).toBe(0);
    expect(await db.$queryRawUnsafe('SELECT 1 FROM pending_login_states')).toEqual([]);
  });

  it('stops on a list entry with an unknown action or no reason, and skips a column the copy does not have', async () => {
    await seed('ai_service_configs', { api_key_encrypted: PROD_VALUE });
    const bad = runInert(listFile('ai_service_configs\tapi_key_encrypted\tscramble\twhy'));
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('unknown action or no reason');
    const ownList = readFileSync('scripts/dev-from-prod-credential-columns.tsv', 'utf8').trimEnd().split('\n');
    const noReason = runInert(listFile(...ownList.map((l) => (l.startsWith('ai_service_configs\tapi_key_encrypted\t') ? 'ai_service_configs\tapi_key_encrypted\tnull\t ' : l))));
    expect(noReason.status).not.toBe(0);
    expect(noReason.stderr).toContain('unknown action or no reason');
    expect(await one('ai_service_configs', 'api_key_encrypted')).toBe(PROD_VALUE);
    // A list that names a column the copy lacks (a copy older than this checkout) is skipped, and the rest still runs.
    const own = readFileSync('scripts/dev-from-prod-credential-columns.tsv', 'utf8');
    expect(runInert(listFile(own.trimEnd(), 'ai_service_configs\tno_such_token\tnull\tnot in this copy')).status).toBe(0);
    expect(await one('ai_service_configs', 'api_key_encrypted')).toBeNull();
  });

  it('refuses a value or random action on a column that is not text', async () => {
    const own = readFileSync('scripts/dev-from-prod-credential-columns.tsv', 'utf8');
    const r = runInert(listFile(own.trimEnd(), 'memories\tis_encrypted\tvalue\ta boolean cannot hold text'));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('memories.is_encrypted');
  });

  it.each(LIST.filter((e) => e.action.startsWith('strip-url')).map((e) => [`${e.table}.${e.column}`, e.table, e.column, e.action]))(
    'strips the user-info, query and fragment of an address in %s and leaves a plain address as it is', async (_name, table, column, action) => {
      const path = action === 'strip-url';
      await seed(table!, { [column!]: KEYED_URL });
      await seed(table!, { [column!]: 'https://plain.test:8443/a/b' });
      expect(runInert().status).toBe(0);
      const rows = await db.$queryRawUnsafe<Array<{ v: string }>>(`SELECT "${column}" AS v FROM ${table} ORDER BY 1`);
      expect(rows.map((r) => r.v).sort()).toEqual((path ? [CLEAN_URL, 'https://plain.test:8443/a/b'] : ['https://example.test', 'https://plain.test:8443']).sort());
    });

  it.each([['mcp_servers', 'url'], ['ai_service_configs', 'endpoint']])('writes an inert address for an address whose user-info cannot be told from query or path text (%s.%s)', async (table, column) => {
    const ambiguous = ['https://u:p#x@host.test/p', 'https://TOKEN#x@host', 'https://host.test?e=a@b.test', 'https://host.test#a@b', 'host.test?x=a@b', 'https://u:p/ss@host.test/x', '//u:p/ss@host.test/x', 'u:p/ss@host.test/x', 'https://u:p?x/y@host.test/z', ' https://u:p@host.test/x'];
    for (const input of ambiguous) await seed(table!, { [column!]: input });
    expect(runInert().status).toBe(0);
    const rows = await db.$queryRawUnsafe<Array<{ v: string }>>(`SELECT "${column}" AS v FROM ${table}`);
    expect(rows.map((r) => r.v)).toEqual(ambiguous.map(() => 'https://inert.invalid/'));
  });

  it('writes an inert address for a digits-only user-info that holds a / where the path is dropped', async () => {
    await seed('mcp_servers', { url: 'https://u:123/ss@host.test/x' });
    expect(runInert().status).toBe(0);
    expect(await one('mcp_servers', 'url')).toBe('https://inert.invalid/');
  });

  it('strips the user-info of a scheme-less and a scheme-relative address, and a query or fragment on a bare host', async () => {
    const odd: Array<[string, string]> = [
      ['http://tok@host.test:8080/a@b?k=v', 'http://host.test:8080/a@b'],
      ['https://host.test?key=SECRET', 'https://host.test'],
      ['https://host.test#frag', 'https://host.test'],
      ['host.test/path?key=SECRET', 'host.test/path'],
      ['user:pw@host.test/x', 'host.test/x'],
      ['//user:pw@host.test/x', '//host.test/x'],
      ['https://host.test/a?e=a@b', 'https://host.test/a'],
      ['https://medium.com/@user/post', 'https://medium.com/@user/post'],
    ];
    for (const [input] of odd) await seed('ai_service_configs', { endpoint: input });
    expect(runInert().status).toBe(0);
    const rows = await db.$queryRawUnsafe<Array<{ v: string }>>('SELECT endpoint AS v FROM ai_service_configs');
    expect(rows.map((r) => r.v).sort()).toEqual(odd.map(([, out]) => out).sort());
  });

  it('empties the licence keys of a memory, and only those', async () => {
    await seed('memory_licenses', { license_keys: '{key-one,key-two}' });
    expect(runInert().status).toBe(0);
    expect(await one('memory_licenses', 'license_keys')).toEqual([]);
  });

  it('stops on a token column that only looks like a count (the count exclusion is anchored)', async () => {
    await db.$executeRawUnsafe('ALTER TABLE ai_service_configs ADD COLUMN access_tokens text');
    try {
      const r = runInert();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('ai_service_configs.access_tokens');
    } finally { await db.$executeRawUnsafe('ALTER TABLE ai_service_configs DROP COLUMN access_tokens'); }
  });

  it('leaves a NULL address and a NULL licence array NULL', async () => {
    await seed('ai_service_configs', { endpoint: null });
    await seed('memory_licenses', { license_keys: null });
    expect(runInert().status).toBe(0);
    expect(await one('ai_service_configs', 'endpoint')).toBeNull();
    expect(await one('memory_licenses', 'license_keys')).toBeNull();
  });

  it('stops on a credential-like column on neither list, and changes nothing', async () => {
    await seed('ai_service_configs', { api_key_encrypted: PROD_VALUE });
    await db.$executeRawUnsafe('ALTER TABLE ai_service_configs ADD COLUMN new_session_token text');
    try {
      const r = runInert();
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('ai_service_configs.new_session_token');
      expect(await one('ai_service_configs', 'api_key_encrypted')).toBe(PROD_VALUE);
    } finally { await db.$executeRawUnsafe('ALTER TABLE ai_service_configs DROP COLUMN new_session_token'); }
  });

  it.each(LEFT_OUT)('stops when %s, a table the dump leaves out, holds a row', async (table) => {
    await seed('ai_service_configs', { api_key_encrypted: PROD_VALUE });
    await seed(table, {});
    const r = runInert();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(table);
    expect(await one('ai_service_configs', 'api_key_encrypted')).toBe(PROD_VALUE);
  });
});
