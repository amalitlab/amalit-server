/**
 * Epic #7095: the rehearsal of the keep-organizations tool on made-up data, in a database of its own. Two organizations
 * stay (`client.test`, `base.test`), one goes (`gone.test`).
 *
 * What it needs, so that a failure reads as a missing prerequisite and not as a fault of the tool:
 * - `node_modules/.bin/prisma` and `node_modules/.bin/tsx` (run `pnpm install`), and `psql` on the PATH: `beforeAll`
 * runs `prisma db push` and
 *   `psql -f prisma/post-push.sql` against a template database, and the command tests spawn `tsx`.
 * - A `DATABASE_URL` whose role may create and drop databases, and whose cluster has the `vector` extension.
 * - For the session test: the connecting role is a member of `pg_signal_backend` (`SET ROLE pg_signal_backend`), as the
 * test cluster's role is.
 * - PostgreSQL 17 or later for the `transaction_timeout` case; the case (added in #7930) returns early on an older
 * server.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import ts from 'typescript';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withHostOnly } from '../../src/shared/test/dbWorkers.js';
import {
  apply,
  beginLocked,
  check,
  clearEveryStamp,
  connected,
  failures,
  type Finding,
  MARKER,
  markCopy,
  plan,
  refuseOtherSessions,
  type Safety,
  type ScanTiming,
} from './keep-organizations/apply.js';
import {
  buildKeepSets,
  inputDigest,
  type KeepInput,
  movedDigest,
  moveToServer,
  quoteIdent,
  readCatalog,
  type Removed,
  removedDigest,
  removeTheRest,
  type Rules,
  STAMP_GROUP,
} from './keep-organizations/engine.js';
import { DERIVED_COLUMNS, mentionClass, REWRITE_TRIGGERS } from './keep-organizations/mentions.js';
import { type Moved, newUrnOf, scannable } from './keep-organizations/rename.js';
import { RULES } from './keep-organizations/rules.js';
import { quoteDbIdent, scratchDbName } from '../../src/shared/test/dbWorkers.js';
import { emptyTemplate } from '../../src/shared/test/schemaTemplate.js';
import { suiteRoleCapabilities } from '../../src/shared/test/roleCapabilities.js';

const caps = await suiteRoleCapabilities();

/** `check` with its lines only. Every argument is given: `removed` has no default (#8000 item 1); `null` is no plan. */
const checked = async (...args: Parameters<typeof check>): Promise<string[]> =>
  (await check(...args)).map((f) => f.line);

// Every test plans or wipes a whole database, several statements per table over 208 tables: more than the default 5 s
// on a loaded CI runner (hadron-server#7146, first head).
vi.setConfig({ testTimeout: 60_000 });
// A test that starts the command spawns `tsx` many times, each a cold start of the TypeScript loader: more than 60 s at
// a host load of 147 (#7931).
const CLI_TIMEOUT = 180_000;

// The repository root, from this file: the test runs from any working directory (#8132 item 2).
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
// vitest.config.ts always sets it, to the test cluster. This file only makes and drops databases of its own there.
const admin = new URL(process.env.DATABASE_URL!);
// Named under the base test database and built from its empty template (#8028: the merge train's role reaches only
// databases named under its base, and cannot create pgvector itself).
const TEMPLATE = scratchDbName('keeporgstpl');
const NAME = scratchDbName('keeporgs');
// `withHostOnly` keeps `?host=`: on the socket-form test URL (#8236) a bare `localhost` goes over TCP, where the role has
// no trust line (#8334, train 257).
const at = (db: string) => withHostOnly(Object.assign(new URL(admin), { pathname: `/${db}` }).toString());
const url = at(NAME);

async function sql<T = Record<string, unknown>>(to: string, text: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: to });
  await c.connect();
  try {
    return (await c.query(text, params)).rows as T[];
  } finally {
    await c.end();
  }
}
const column = async (text: string) => (await sql<{ v: string }>(url, text)).map((r) => r.v);

const INPUT: KeepInput = {
  keepOrganizations: ['client.test', 'base.test'],
  fullPeopleOf: ['client.test'],
  people: ['owner'],
  admins: ['owner'],
  removeApps: [],
  uninstallApps: ['base.test:team'],
  keepCredentialsOfApps: ['client.test:team'],
  keepAgents: [],
  serverOrganization: 'client.test',
  serverUrl: 'https://new.test',
};
const SAFE: Safety = { liveClusters: ['1111111111111111111'], confirm: NAME };

const SEED = `
INSERT INTO hadron_server (id, url) VALUES ('srv', 'https://old.test');
INSERT INTO principals (id, name, kind, updated_at) VALUES ('p-client', 'client.test', 'org', now()),
  ('p-gone', 'gone.test', 'org', now()), ('p-eve', 'eve', 'user', now());
INSERT INTO organizations (id, name, urn, principal_id, github_installation_id, updated_at) VALUES
  ('client', 'Client', 'client.test', 'p-client', 7, now()), ('base', 'Base', 'base.test', NULL, 8, now()),
    ('gone', 'Gone', 'gone.test', 'p-gone', 9, now());
-- cara: client only. both: client and gone. staff: base only. eve: gone only. owner: base, named as a person to keep.
INSERT INTO users (id, handle, email, name, roles, principal_id, updated_at) VALUES
  ('cara', 'cara', 'cara@x.test', 'Cara', '{ADMIN}', NULL, now()),
    ('both', 'both', 'both@x.test', 'Both', '{READER}', NULL, now()),
  ('staff', 'staff', 'staff@x.test', 'Staff', '{ADMIN}', NULL, now()),
    ('eve', 'eve', 'eve@x.test', 'Eve', '{READER}', 'p-eve', now()),
  ('owner', 'owner', 'owner@x.test', 'Owner', '{ADMIN}', NULL, now());
INSERT INTO org_members (id, organization_id, user_id, role) VALUES ('m1', 'client', 'cara', 'OWNER'),
  ('m2', 'client', 'both', 'READER'), ('m3', 'gone', 'both', 'OWNER'),
  ('m4', 'base', 'staff', 'OWNER'), ('m5', 'gone', 'eve', 'OWNER'), ('m6', 'base', 'owner', 'OWNER');
INSERT INTO apps (id, name, urn, organization_id) VALUES ('a-client', 'C', 'client.test:team', 'client'),
  ('a-base', 'B', 'base.test:team', 'base'), ('a-gone', 'G', 'gone.test:team', 'gone');
INSERT INTO memories (id, name, urn, class, organization_id, owner_user_id, app_id, user_id, user_memory_of_agent_id,
  source, write_branch, updated_at) VALUES
  ('s-root', 'r', 'base.test:root-sys', 'system', 'base', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('s-personal', 'p', 'owner:mid-sys', 'system', NULL, 'owner', NULL, NULL, NULL, NULL, NULL, now()),
  ('s-child', 'c', 'client.test:child-sys', 'system', 'client', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('s-gone', 'g', 'gone.test:agent-sys', 'system', 'gone', NULL, NULL, NULL, NULL, NULL, NULL, now()),
  ('k-client', 'k', 'client.test:docs', 'knowledge', 'client', NULL, NULL, NULL, NULL, 'github.com/x/y', 'main', now()),
  ('k-gone', 'k', 'gone.test:docs', 'knowledge', 'gone', NULL, NULL, NULL, NULL, 'github.com/x/z', 'main', now());
INSERT INTO agents (id, urn, name, organization_id, owner_user_id, visibility, type, system_memory_id) VALUES
  ('root', 'base.test:root', 'Root', 'base', NULL, 'PUBLIC', 'ASSISTANT', 's-root'),
    ('gone-agent', 'gone.test:agent', 'G', 'gone', NULL, 'ORGANIZATION', 'ASSISTANT', 's-gone');
INSERT INTO agents (id, urn, name, owner_user_id, visibility, type, system_memory_id, extends_agent_id)
  VALUES ('mid', 'owner:mid', 'Mid', 'owner', 'PERSONAL', 'ASSISTANT', 's-personal', 'root');
INSERT INTO agents (id, urn, name, organization_id, visibility, type, system_memory_id, extends_agent_id) VALUES
  ('child', 'client.test:child', 'Child', 'client', 'ORGANIZATION', 'ASSISTANT', 's-child', 'mid'),
    ('gone-child', 'gone.test:child', 'GC', 'gone', 'ORGANIZATION', 'ASSISTANT', NULL, 'gone-agent');
INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_id, user_memory_of_agent_id,
  updated_at) VALUES
  ('pm-cara', 'm', 'client.test:cara-mem', 'personal', 'client', 'a-client', 'cara', 'child', now()),
    ('pm-staff', 'm', 'base.test:staff-mem', 'personal', 'base', 'a-base', 'staff', 'root', now()),
  ('pm-both', 'm', 'gone.test:both-mem', 'personal', 'gone', 'a-gone', 'both', 'gone-agent', now());
INSERT INTO nodes (id, memory_id, node_type, name, loc, content, created_by, updated_at)
  SELECT 'n-' || id, id, 'info', 'N', 'topic', 'text of ' || id, CASE WHEN id = 's-root' THEN 'staff'
    ELSE 'cara' END, now() FROM memories;
INSERT INTO edges (id, memory_id, source_id, target_id, loc)
  VALUES ('e-kept', 'k-client', 'n-k-client', 'n-s-root', 'a'),
  ('e-lost', 'k-client', 'n-k-client', 'n-k-gone', 'b'),
  ('e-gone', 'k-gone', 'n-k-gone', 'n-s-gone', 'c');
INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason)
  SELECT 'al-' || id, 'old:' || id, 'MEMORY', id, 'RENAME' FROM memories WHERE id IN ('k-client', 'k-gone');
INSERT INTO app_agents (app_id, agent_id) VALUES ('a-client', 'child'), ('a-base', 'root'), ('a-gone', 'gone-agent');
INSERT INTO workers (id, app_id, agent_id, name, slug, signature, trailer, held_by_user_id, held_at)
  VALUES ('w-client', 'a-client', 'child', 'W', 'w', '', '', 'cara', now()),
  ('w-base', 'a-base', 'root', 'W', 'w', '', '', 'staff', now()),
    ('w-gone', 'a-gone', 'gone-agent', 'W', 'w', '', '', 'eve', now());
INSERT INTO sessions (id, app_id, user_id, worker_id, agent_id, started_at)
  VALUES ('ses-client', 'a-client', 'cara', 'w-client', 'child', now()),
  ('ses-base', 'a-base', 'staff', 'w-base', 'root', now()),
    ('ses-gone', 'a-gone', 'eve', 'w-gone', 'gone-agent', now());
INSERT INTO agent_tasks (id, app_id, handle, task_number, title, owner_user_id)
  VALUES ('t-client', 'a-client', 'AT1', 1, 'T', 'cara'),
  ('t-base', 'a-base', 'AT1', 1, 'T', 'staff'),
  ('t-gone', 'a-gone', 'AT1', 1, 'T', 'eve');
INSERT INTO agent_tasks (id, app_id, handle, task_number, title, owner_user_id, parent_task_id)
  VALUES ('t-gone-2', 'a-gone', 'AT1.1', 1, 'T', 'eve', 't-gone');
-- Links into the third organization from columns without a foreign key, and one that was broken all along.
UPDATE agent_tasks SET created_by_agent_id = 'gone-agent', updated_by_agent_id = 'child',
  assigned_by_agent_id = 'long-gone'
  WHERE id = 't-client';
INSERT INTO pending_edges (id, source_id, target_id) VALUES ('pe-kept', 'n-k-client', 'n-s-child'),
  ('pe-gone', 'n-k-client', 'n-k-gone');
INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at)
  VALUES ('am-base', 'a', 'base.test:app-mem', 'app', 'base', 'a-base', now());
INSERT INTO app_keys (id, app_id, key_hash, key_preview, label)
  VALUES ('key-client', 'a-client', 'h1', 'p1', 'backend'),
  ('key-base', 'a-base', 'h2', 'p2', 'ours'),
  ('key-gone', 'a-gone', 'h3', 'p3', 'theirs');
INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes)
  VALUES ('uk-cara', 'cara', 'u1', 'p', '{}'),
  ('uk-eve', 'eve', 'u2', 'p', '{}');
INSERT INTO secrets (id, owner_type, owner_id, name, kind, metadata, value_encrypted, updated_at)
  VALUES ('sec', 'org', 'client', 'TOKEN', 'generic', '{}', 'cipher', now());
INSERT INTO ai_service_configs (id, name, organization_id, provider, model, api_key_encrypted)
  VALUES ('ai', 'default', 'client', 'x', 'y', 'cipher');
INSERT INTO agent_schedules (id, organization_id, app_id, name, cron, timezone, entry_node_urn, enabled)
  VALUES ('sch', 'client', 'a-client', 'S', '* * * * *', 'UTC', 'x', true);
INSERT INTO app_runs (id, organization_id, app_id, agent_id, trigger_kind, entry_node_urn, status)
  SELECT 'run-' || o, o, 'a-' || o, g, (enum_range(NULL::"AppRunTriggerKind"))[1], 'x', 'PENDING'
  FROM (VALUES ('client', 'child'),
  ('gone', 'gone-agent')) v(o, g);
INSERT INTO usage_events (id, type, organization_id, app_id, user_id)
  VALUES ('us-client', 'node_read', 'client', 'a-client', 'cara'),
  ('us-gone', 'node_read', 'gone', 'a-gone', 'both'),
  ('us-none', 'node_read', NULL, NULL, 'eve');
INSERT INTO credit_ledger_entries (id, organization_id, kind, amount_micro_cents)
  VALUES ('cr-client', 'client', 'grant', 5),
  ('cr-gone', 'gone', 'grant', 5);
`;

beforeAll(async () => {
  await sql(at('postgres'), `CREATE DATABASE ${TEMPLATE} TEMPLATE ${quoteDbIdent(emptyTemplate())}`);
  await sql(at(TEMPLATE), 'CREATE EXTENSION IF NOT EXISTS vector');
  execFileSync(join(ROOT, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: at(TEMPLATE) },
    stdio: 'pipe',
  });
  execFileSync('psql', [at(TEMPLATE), '-v', 'ON_ERROR_STOP=1', '-q', '-f', 'prisma/post-push.sql'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  await sql(at(TEMPLATE), SEED);
}, 180_000);
beforeEach(async () => {
  await sql(at('postgres'), `DROP DATABASE IF EXISTS ${NAME}`);
  await sql(at('postgres'), `CREATE DATABASE ${NAME} TEMPLATE ${TEMPLATE}`);
}, 60_000);
afterAll(async () => {
  for (const d of [NAME, TEMPLATE]) await sql(at('postgres'), `DROP DATABASE IF EXISTS ${d}`);
});

/** Every row of every table, as one number per table. */
async function fingerprint(): Promise<string> {
  const tables = await column(
    `SELECT relname AS v FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace ORDER BY 1`,
  );
  const all = await sql<{ h: string }>(
    url,
    tables
      .map((t) => `SELECT '${t}' || COALESCE(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h FROM "${t}" x`)
      .join(' UNION ALL '),
  );
  return all
    .map((r) => r.h)
    .sort()
    .join();
}
async function cutDown(input = INPUT) {
  const p = await plan(url, input, SAFE);
  await markCopy(url, SAFE);
  return apply(url, input, p.hash, SAFE);
}

/**
 * Whether the server knows `transaction_timeout` (PostgreSQL 17 and later). Throws on anything that is not a version
 * number, so a
 * query that returns no `v` cannot read as "old server" or "new server" by accident (#7984: it read as neither and ran
 * on pg16).
 */
function hasTransactionTimeout(versionNum: unknown): boolean {
  const n = Number(versionNum);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`not a server_version_num: ${String(versionNum)}`);
  return n >= 170000;
}

describe('the PostgreSQL 17 guard of this file (#7984)', () => {
  it('skips on 16, runs on 17 and later, and refuses what is not a version', () => {
    expect(hasTransactionTimeout('160011')).toBe(false);
    expect(hasTransactionTimeout('160000')).toBe(false);
    expect(hasTransactionTimeout('170000')).toBe(true);
    expect(hasTransactionTimeout('170012')).toBe(true);
    expect(() => hasTransactionTimeout(undefined)).toThrow('not a server_version_num');
  });
  it('reads the live server version as a number through the helper that maps `v`', async () => {
    expect((await column(`SELECT current_setting('server_version_num') AS v`))[0]).toMatch(/^\d{6}$/);
  });
});

describe('keep-organizations: the wipe', () => {
  it('plan writes nothing and names the lost links and the keys that also open the source', async () => {
    const before = await fingerprint();
    const p = await plan(url, INPUT, SAFE);
    expect(await fingerprint()).toBe(before);
    expect(p.tables.organizations).toEqual({ before: 3, keep: 2 });
    expect(p.tables.edges).toEqual({ before: 3, keep: 1 });
    expect(p.people).toEqual({ full: 3, stubs: 1 });
    expect(p.alsoOpensTheSource).toEqual(['App key "backend" of client.test:team']);
    expect((await plan(url, INPUT, SAFE)).hash).toBe(p.hash);
  });

  it('keeps the two organizations with the whole chain of bases, and nothing of the third', async () => {
    await cutDown();
    expect(await column('SELECT urn AS v FROM organizations ORDER BY 1')).toEqual(['base.test', 'client.test']);
    expect(await column('SELECT id AS v FROM agents ORDER BY 1')).toEqual(['child', 'mid', 'root']);
    expect(await column(`SELECT id || '>' || COALESCE(extends_agent_id, '') AS v FROM agents ORDER BY 1`)).toEqual([
      'child>mid',
      'mid>root',
      'root>',
    ]);
    expect(await column('SELECT id AS v FROM memories ORDER BY 1')).toEqual([
      'am-base',
      'k-client',
      'pm-cara',
      's-child',
      's-personal',
      's-root',
    ]);
    expect(await column('SELECT content AS v FROM nodes ORDER BY 1')).toEqual(
      ['k-client', 'pm-cara', 's-child', 's-personal', 's-root'].map((m) => `text of ${m}`),
    );
    expect(await column('SELECT id AS v FROM edges')).toEqual(['e-kept']);
    expect(await column('SELECT entity_id AS v FROM urn_aliases')).toEqual(['k-client']);
    for (const [table, kept] of [
      ['agent_tasks', ['t-base', 't-client']],
      ['sessions', ['ses-base', 'ses-client']],
      ['workers', ['w-base', 'w-client']],
      ['app_runs', ['run-client']],
      ['usage_events', ['us-client']],
      ['credit_ledger_entries', ['cr-client']],
    ] as const) {
      expect(await column(`SELECT id AS v FROM ${table} ORDER BY 1`), table).toEqual(kept);
    }
  });

  it('keeps a person of two organizations, empties one who is only named, removes one nothing names', async () => {
    await cutDown();
    expect(
      await sql(
        url,
        'SELECT id, handle, email, name, roles::text[] AS roles, deleted_at IS NOT NULL AS deleted ' +
          'FROM users ORDER BY id',
      ),
    ).toEqual([
      { id: 'both', handle: 'both', email: 'both@x.test', name: 'Both', roles: ['READER'], deleted: false },
      { id: 'cara', handle: 'cara', email: 'cara@x.test', name: 'Cara', roles: ['READER'], deleted: false },
      {
        id: 'owner',
        handle: 'owner',
        email: 'owner@x.test',
        name: 'Owner',
        roles: ['READER', 'ADMIN'],
        deleted: false,
      },
      { id: 'staff', handle: 'removed-staff', email: null, name: null, roles: [], deleted: true },
    ]);
    expect(await column('SELECT id AS v FROM org_members ORDER BY 1')).toEqual(['m1', 'm2', 'm6']);
    expect(await column("SELECT name AS v FROM principals WHERE kind <> 'platform'")).toEqual(['client.test']);
  });

  it('leaves no key, secret, connection to GitHub, schedule or open run', async () => {
    await cutDown();
    expect(await column('SELECT id AS v FROM app_keys')).toEqual(['key-client']);
    for (const t of ['user_api_keys', 'secrets', 'git_mirror_obligations'])
      expect(await column(`SELECT count(*)::text AS v FROM ${t}`), t).toEqual(['0']);
    expect(
      await column('SELECT count(*)::text AS v FROM organizations WHERE github_installation_id IS NOT NULL'),
    ).toEqual(['0']);
    expect(
      await column('SELECT count(*)::text AS v FROM memories WHERE source IS NOT NULL OR write_branch IS NOT NULL'),
    ).toEqual(['0']);
    expect(await column('SELECT api_key_encrypted AS v FROM ai_service_configs')).toEqual([null]);
    expect(await column('SELECT enabled::text AS v FROM agent_schedules')).toEqual(['false']);
    expect(await column('SELECT status::text AS v FROM app_runs')).toEqual(['CANCELLED']);
    expect(await column('SELECT id AS v FROM apps WHERE uninstalled_at IS NOT NULL')).toEqual(['a-base']);
    expect(await column('SELECT id AS v FROM sessions WHERE ended_at IS NULL')).toEqual(['ses-client']);
    expect(
      await checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, null, []),
    ).toEqual([]);
  });

  describe('a ceremony-stamped signature (#8258)', () => {
    // Two signatures on a kept node: one stamped (its key goes, as every stamp key does: stamp_signing_keys is 'none'),
    // one not. The stamp is five columns, all set or all NULL (chk_node_signature_stamp).
    const STAMPED = `BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE nodes SET approved_rev_no = 1, approved_at = now(), approved_by = 'cara', approval_hash = repeat('a', 64)
        WHERE id = 'n-k-client';
      INSERT INTO passkey_credentials (id, owner_id, credential_id, public_key, algorithm, user_handle, enrollment_rp_id, label)
        VALUES ('pk-cara', 'cara', '\\x04', '\\x05', -7, decode(repeat('02', 32), 'hex'), 'rp', 'l');
      INSERT INTO signing_requests (id, node_id, revision, approval_hash, payload_version, requester_user_id, expires_at)
        VALUES ('sr-1', 'n-k-client', 1, repeat('a', 64), 'hadron-signature-v3', 'cara', now() + interval '1 day'),
        ('sr-2', 'n-k-client', 1, repeat('a', 64), 'hadron-signature-v3', 'cara', now() + interval '1 day');
      INSERT INTO stamp_signing_keys (id, key_material) VALUES (1, 'k1'), (2, 'k2');
      INSERT INTO node_signatures (id, node_id, signing_request_id, signer_id, passkey_credential_id, revision, approval_hash,
          payload_version, rp_id, authenticator_data, client_data_json, signature,
          ceremony_stamp, stamp_key_id, stamp_memory_id, stamp_owner_kind, stamp_owner_id)
        VALUES
        ('ns-stamped', 'n-k-client', 'sr-1', 'cara', 'pk-cara', 1, repeat('a', 64), 'hadron-signature-v3', 'x.test',
          sha256(convert_to('x.test', 'UTF8')) || '\\x0000000000'::bytea, '\\x01', '\\x02',
          decode(repeat('ab', 32), 'hex'), 2, 'k-client', 'AGENT', 'child'),
        ('ns-plain', 'n-k-client', 'sr-2', 'cara', 'pk-cara', 1, repeat('a', 64), 'hadron-signature-v3', 'x.test',
          sha256(convert_to('x.test', 'UTF8')) || '\\x0000000000'::bytea, '\\x03', '\\x04',
          NULL, NULL, NULL, NULL, NULL);
      COMMIT`;
    const stampColumnsSet = `SELECT id, num_nonnulls(${STAMP_GROUP.columns.join(', ')})::text AS set
      FROM node_signatures ORDER BY id`;
    const plainRow = `SELECT row_to_json(s)::text AS v FROM node_signatures s WHERE id = 'ns-plain'`;
    // The stamped signature's capture memory goes (#8268 item 1); with KEYS_KEPT its key stays.
    const MEMORY_GONE = `BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE node_signatures SET stamp_memory_id = 'k-gone' WHERE id = 'ns-stamped';
      COMMIT`;
    const KEYS_KEPT = { ...RULES, stamp_signing_keys: 'all' } as const;
    // Key 2 is kept, key 1 goes: a stamp key rule that keeps some keys, which RULES never is (#8606 items 1-2).
    const SOME_KEYS_KEPT = { ...RULES, stamp_signing_keys: 'sql t.id = 2' } as const;
    // ns-plain stamped with key 1 (it goes) and a kept memory. Signatures are append-only: triggers off, as the seed writes.
    const PLAIN_STAMPED = `BEGIN; SET LOCAL session_replication_role = replica;
      UPDATE node_signatures SET ceremony_stamp = decode(repeat('cd', 32), 'hex'), stamp_key_id = 1,
        stamp_memory_id = 'k-client', stamp_owner_kind = 'AGENT', stamp_owner_id = 'child' WHERE id = 'ns-plain';
      COMMIT`;
    /** The clean-up as `apply` runs it, rolled back (#8606 item 6): the plan's lost links under `rules`, the user triggers
     * off, `moveToServer`, then `removeTheRest`. Returns how many stamp columns each signature has set after it. */
    const afterCleanUp = async (rules: Rules) => {
      const p = await plan(url, INPUT, SAFE, rules);
      return connected(url, async (c) => {
        await c.query('BEGIN');
        try {
          const cat = await readCatalog(c, rules);
          await buildKeepSets(c, cat, INPUT);
          for (const t of cat.tables) await c.query(`ALTER TABLE ${quoteIdent(t)} DISABLE TRIGGER USER`);
          await moveToServer(c, INPUT);
          await removeTheRest(c, cat, p);
          return (await c.query(stampColumnsSet)).rows;
        } finally {
          await c.query('ROLLBACK');
        }
      });
    };

    it('plan passes, and apply clears all five stamp columns and keeps the signature; an unstamped one is untouched', async () => {
      await sql(url, STAMPED);
      const plainBefore = await column(plainRow);
      // Before #8258, plan refused here; say that it passes, not only that it counts (#8268 item 3).
      const planning = plan(url, INPUT, SAFE);
      await expect(planning).resolves.toBeDefined();
      expect((await planning).lostLinks[`${STAMP_GROUP.link} > stamp_signing_keys`]).toBe(1);
      await cutDown();
      expect(await sql(url, stampColumnsSet)).toEqual([
        { id: 'ns-plain', set: '0' },
        { id: 'ns-stamped', set: '0' },
      ]);
      expect(await column(plainRow)).toEqual(plainBefore);
    });

    it('plan clears the stamp only where its key goes: a stamp whose key is kept is not a lost link', async () => {
      await sql(url, STAMPED);
      // Signatures are append-only: stamp the second one with the triggers off, as the seed writes.
      await sql(url, `BEGIN; SET LOCAL session_replication_role = replica;
        UPDATE node_signatures SET ceremony_stamp = decode(repeat('cd', 32), 'hex'), stamp_key_id = 1,
          stamp_memory_id = 'k-client', stamp_owner_kind = 'AGENT', stamp_owner_id = 'child' WHERE id = 'ns-plain';
        COMMIT`);
      // Key 2 is kept, key 1 goes: rules passed to this plan only, never the module's RULES (#8268 item 5).
      const keptKey = await plan(url, INPUT, SAFE, { ...RULES, stamp_signing_keys: 'sql t.id = 2' });
      expect(keptKey.lostLinks[`${STAMP_GROUP.link} > stamp_signing_keys`]).toBe(1);
    });

    it('plan clears the whole stamp when a grouped column other than the key is lost: the memory goes, the key stays', async () => {
      await sql(url, STAMPED);
      // The stamped signature's capture memory is one that goes; its key is kept (#8268 item 1). Clearing
      // stamp_memory_id alone would break chk_node_signature_stamp, and plan would refuse.
      await sql(url, MEMORY_GONE);
      const planning = plan(url, INPUT, SAFE, KEYS_KEPT);
      await expect(planning).resolves.toBeDefined();
      const memoryGone = await planning;
      expect(memoryGone.lostLinks['node_signatures.stamp_memory_id > memories']).toBe(1);
      expect(memoryGone.lostLinks[`${STAMP_GROUP.link} > stamp_signing_keys`]).toBeUndefined();
    });

    it("the clean-up clears all five stamp columns, not only the lost one, when only the stamp's memory goes (#8268 item 1)", async () => {
      await sql(url, STAMPED);
      await sql(url, MEMORY_GONE);
      // Through removeTheRest itself (#8606 item 6): plan alone sees only whether the CHECK breaks, not what is cleared.
      expect(await afterCleanUp(KEYS_KEPT)).toEqual([
        { id: 'ns-plain', set: '0' },
        { id: 'ns-stamped', set: '0' },
      ]);
    });

    it('with some stamp keys kept, each stamp is cleared whole by whichever of its columns is lost (#8606 items 1-2)', async () => {
      // ns-stamped keeps its key (2) and loses its memory; ns-plain loses its key (1) and keeps its memory. One condition
      // for the whole group must be the OR of both: the key's condition alone, or the first lost column's alone, leaves
      // one of the two stamps whole while a column of it goes, and the CHECK breaks.
      await sql(url, STAMPED);
      await sql(url, MEMORY_GONE);
      await sql(url, PLAIN_STAMPED);
      const planning = plan(url, INPUT, SAFE, SOME_KEYS_KEPT);
      await expect(planning).resolves.toBeDefined();
      const p = await planning;
      expect(p.lostLinks[`${STAMP_GROUP.link} > stamp_signing_keys`]).toBe(1);
      expect(p.lostLinks['node_signatures.stamp_memory_id > memories']).toBe(1);
      expect(await afterCleanUp(SOME_KEYS_KEPT)).toEqual([
        { id: 'ns-plain', set: '0' },
        { id: 'ns-stamped', set: '0' },
      ]);
    });

    it("apply's own stamp clear empties all five columns of every stamp with a key, and no unstamped signature (#8606 item 3)", async () => {
      await sql(url, STAMPED);
      const plainBefore = await column(plainRow);
      // Called alone: in apply, removeTheRest has already cleared every stamp under RULES, so no apply test reaches it.
      const after = await connected(url, async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`ALTER TABLE ${quoteIdent(STAMP_GROUP.table)} DISABLE TRIGGER USER`);
          await clearEveryStamp(c);
          return {
            set: (await c.query(stampColumnsSet)).rows,
            plain: (await c.query(plainRow)).rows.map((r) => r.v),
          };
        } finally {
          await c.query('ROLLBACK');
        }
      });
      expect(after.set).toEqual([
        { id: 'ns-plain', set: '0' },
        { id: 'ns-stamped', set: '0' },
      ]);
      expect(after.plain).toEqual(plainBefore);
    });

    it('the plan hash changes with the rules, even where the plan reads the same (#8606 items 4 and 7)', async () => {
      // No stamp in the database: under RULES and under KEYS_KEPT the plan says the same, and only its rules differ.
      // A plan made under test rules must never be one that apply (which reads RULES) accepts.
      const [mine, other] = [await plan(url, INPUT, SAFE), await plan(url, INPUT, SAFE, KEYS_KEPT)];
      expect({ ...other, hash: '' }).toEqual({ ...mine, hash: '' });
      expect(other.hash).not.toBe(mine.hash);
    });

    it('the command names the whole-stamp clear on each lost stamp link, counted per link (#8606 item 5)', async () => {
      // ns-stamped loses its key (RULES keeps none) and its memory: one signature, on two lines.
      await sql(url, STAMPED);
      await sql(url, MEMORY_GONE);
      const { command, good, safe, done } = cli();
      try {
        const run = command(url, 'plan', good, safe);
        expect(run.stderr).toBe('');
        expect(run.status).toBe(0);
        const whole =
          ' (each of these signatures loses its whole stamp, all 5 columns, and stays;' +
          ' one that loses more than one stamp column is counted on each of their lines)';
        const lines = run.stdout.split('\n').filter((l) => l.startsWith('lost link: node_signatures.'));
        expect(lines.sort()).toEqual([
          `lost link: node_signatures.stamp_key_id > stamp_signing_keys: 1${whole}`,
          `lost link: node_signatures.stamp_memory_id > memories: 1${whole}`,
        ]);
      } finally {
        done();
      }
    }, CLI_TIMEOUT);

    it("stamp keys are never kept, so apply's clear of every stamp with a key stays right (#8268 item 2)", () => {
      expect(
        RULES.stamp_signing_keys,
        'clearEveryStamp in apply.ts clears every stamp WHERE stamp_key_id IS NOT NULL: before keeping any stamp key, make ' +
          'that clear spare the stamps of kept keys (afterClearing already clears a stamp whole on any lost column)',
      ).toBe('none');
      expect(STAMP_GROUP.columns).toContain(STAMP_GROUP.key);
      expect(STAMP_GROUP.link).toBe(`${STAMP_GROUP.table}.${STAMP_GROUP.key}`);
    });
  });

  it('clears a link to a removed row in a column without a foreign key, and leaves one that was already broken', async () => {
    const p = await cutDown();
    expect(p.lostLinks['agent_tasks.created_by_agent_id > agents']).toBe(1);
    expect(p.alreadyBroken).toEqual({ 'agent_tasks.assigned_by_agent_id > agents': 1 });
    expect(
      await sql(
        url,
        `SELECT created_by_agent_id AS gone, updated_by_agent_id AS kept, assigned_by_agent_id AS before
          FROM agent_tasks
      WHERE id = 't-client'`,
      ),
    ).toEqual([{ gone: null, kept: 'child', before: 'long-gone' }]);
    expect(await column('SELECT id AS v FROM pending_edges')).toEqual(['pe-kept']);
  });
  it('removes a named App of a kept organization with its memories, tasks and workers', async () => {
    await cutDown({ ...INPUT, removeApps: ['base.test:team'], uninstallApps: [] });
    expect(await column('SELECT id AS v FROM apps')).toEqual(['a-client']);
    expect(await column('SELECT id AS v FROM memories ORDER BY 1')).toEqual([
      'k-client',
      'pm-cara',
      's-child',
      's-personal',
      's-root',
    ]);
    expect(await column('SELECT id AS v FROM agent_tasks')).toEqual(['t-client']);
    expect(await column('SELECT id AS v FROM workers')).toEqual(['w-client']);
    expect(await column('SELECT id AS v FROM agents ORDER BY 1')).toEqual(['child', 'mid', 'root']);
  });

  it('removes the people whom only a removed App ties to a kept organization', async () => {
    await sql(
      url,
      `INSERT INTO apps (id, name, urn, organization_id) VALUES ('a-old', 'O', 'client.test:old', 'client');
      INSERT INTO users (id, handle, email, external_app_id, updated_at)
        VALUES ('mate', 'mate', 'mate@x.test', NULL, now()),
        ('guest', 'guest', 'guest@x.test', 'a-old', now()),
        ('reader', 'reader', 'reader@x.test', NULL, now());
      INSERT INTO app_members (app_id, user_id, role) VALUES ('a-old', 'mate', 'READER');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at)
        VALUES ('am-old', 'o', 'client.test:old-mem', 'app', 'client', 'a-old', now());
      INSERT INTO memory_members (memory_id, user_id, role)
        VALUES ('am-old', 'reader', (enum_range(NULL::"MemoryMemberRole"))[1]);
      UPDATE agent_tasks SET created_by = 'mate' WHERE id = 't-client'`,
    );
    expect((await plan(url, INPUT, SAFE)).people).toEqual({ full: 6, stubs: 1 });
    await cutDown({ ...INPUT, removeApps: ['client.test:old'] });
    expect(await sql(url, 'SELECT handle, email FROM users ORDER BY id')).toEqual([
      { handle: 'both', email: 'both@x.test' },
      { handle: 'cara', email: 'cara@x.test' },
      { handle: 'removed-mate', email: null },
      { handle: 'owner', email: 'owner@x.test' },
      { handle: 'removed-staff', email: null },
    ]);
  });
  it('keeps the people whom an App or a group memory that stays ties to a kept organization, and not those of a memory that goes', async () => {
    await sql(
      url,
      `INSERT INTO users (id, handle, email, external_app_id, updated_at)
        VALUES ('mate', 'mate', 'm@x.test', NULL, now()),
        ('guest', 'guest', 'g@x.test', 'a-client', now()),
      ('reader', 'reader', 'r@x.test', NULL, now()), ('stranger', 'stranger', 's@x.test', NULL, now());
      INSERT INTO app_members (app_id, user_id, role) VALUES ('a-client', 'mate', 'READER');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, updated_at)
        VALUES ('g-kept', 'g', 'client.test:group', 'group', 'client', NULL, now()),
        ('g-lost', 'g', 'client.test:lost', 'group', 'client', 'a-gone', now());
      INSERT INTO memory_members (memory_id, user_id, role) VALUES ('g-kept', 'reader', 'reader'),
        ('g-lost', 'stranger', 'reader')`,
    );
    await cutDown();
    expect(await column(`SELECT handle AS v FROM users ORDER BY 1`)).toEqual([
      'both',
      'cara',
      'guest',
      'mate',
      'owner',
      'reader',
      'removed-staff',
    ]);
  });
  it('empties the members of a memory of a kept organization that goes itself, and keeps those of one that stays through another member', async () => {
    await sql(
      url,
      `INSERT INTO users (id, handle, email, updated_at) VALUES ('held', 'held', 'h@x.test', now()),
        ('guest', 'guest', 'g@x.test', now()), ('first', 'first', 'f@x.test', now()),
      ('second', 'second', 's@x.test', now()),
        ('basemate', 'basemate', 'b@x.test', now()), ('quit', 'quit', 'q@x.test', now());
      UPDATE users SET deleted_at = now() WHERE id = 'quit';
      INSERT INTO agents (id, urn, name, owner_user_id, visibility, type)
        VALUES ('first-agent', 'first:agent', 'F', 'first', 'PERSONAL', 'ASSISTANT');
      INSERT INTO apps (id, name, urn, owner_user_id) VALUES ('a-eve', 'E', 'eve:app', 'eve');
      INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_memory_of_agent_id, updated_at)
        VALUES ('g-held', 'g', 'client.test:held', 'group', 'client', 'a-client', 'gone-agent', now()),
        ('g-eve', 'g', 'client.test:at-eve', 'group', 'client', 'a-eve', NULL, now()),
          ('g-one', 'g', 'client.test:one', 'group', 'client', NULL, NULL, now()),
          ('g-two', 'g', 'client.test:two', 'group', 'client', 'a-client', 'first-agent', now());
      INSERT INTO memory_members (memory_id, user_id, role) VALUES ('g-held', 'held', 'reader'),
        ('g-eve', 'guest', 'reader'), ('g-one', 'first', 'reader'), ('g-two', 'second', 'reader'),
        ('am-base', 'basemate', 'reader'), ('g-one', 'quit', 'reader');
      UPDATE nodes SET updated_by = 'basemate' WHERE id = 'n-k-client'; UPDATE nodes SET updated_by = 'quit'
        WHERE id = 'n-s-child';
      UPDATE agent_tasks SET created_by = 'held', updated_by = 'guest' WHERE id = 't-client'`,
    );
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:held']);
    expect(
      await column(`SELECT handle AS v FROM users
      ORDER BY 1`),
    ).toEqual([
      'both',
      'cara',
      'first',
      'owner',
      'removed-basemate',
      'removed-guest',
      'removed-held',
      'removed-quit',
      'removed-staff',
      'second',
    ]);
    expect(await column(`SELECT id AS v FROM memories WHERE class = 'group' ORDER BY 1`)).toEqual(['g-one', 'g-two']);
  });
  it('drops an install memory whose Agent goes, and the usage events of a memory that goes', async () => {
    await sql(
      url,
      `INSERT INTO memories (id, name, urn, class, organization_id, app_id, is_install_memory, install_of_agent_id,
        updated_at) VALUES
        ('in-kept', 'i', 'client.test:in-kept', 'system', 'client', 'a-client', true, 'child', now()),
          ('in-lost', 'i', 'client.test:in-lost', 'system', 'client', 'a-client', true, 'gone-agent', now()),
          ('in-old', 'i', 'client.test:in-old', 'system', 'client', 'a-client', true, NULL, now());
      INSERT INTO usage_events (id, type, organization_id, app_id, app_key_id, user_id, memory_id, node_loc)
        VALUES ('ue-kept', 'node_read', 'client', 'a-client', 'key-client', 'cara', 'k-client', 'x'),
        ('ue-lost', 'node_read', 'client', 'a-client', 'key-client', 'cara', 'k-gone', 'x')`,
    );
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:in-lost']);
    expect(await column(`SELECT id AS v FROM memories WHERE is_install_memory ORDER BY 1`)).toEqual([
      'in-kept',
      'in-old',
    ]);
    expect(await column('SELECT id AS v FROM usage_events ORDER BY 1')).toEqual(['ue-kept', 'us-client']);
  });
  it('takes only the lost id out of a list, in the order it had', async () => {
    await sql(
      url,
      `INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id)
        VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client'),
        ('c2', 'k-gone', 'c2', 'C', 'n-k-gone'),
      ('c3', 's-child', 'c3', 'C', 'n-s-child');
      INSERT INTO tickers (id, app_id, name, slug, tick_code, cadence_seconds, channel_ids, owner_user_id)
        VALUES ('tick', 'a-client', 'T', 't', 'tick.t', 60, ARRAY['c3', 'c2', 'c1'], 'cara')`,
    );
    expect((await cutDown()).lostLinks['tickers.channel_ids > channels']).toBe(1);
    expect(await sql(url, 'SELECT channel_ids FROM tickers')).toEqual([{ channel_ids: ['c3', 'c1'] }]);
  });
  it('sets the node totals to the live nodes, whatever they were, and the check sees one that is wrong', async () => {
    await sql(
      url,
      `UPDATE nodes SET deleted_at = now() WHERE id = 'n-s-root'; UPDATE memory_node_totals SET live_nodes = 77
        WHERE memory_id = 'k-client'`,
    );
    await cutDown();
    expect(await sql(url, `SELECT memory_id AS m, live_nodes::int AS n FROM memory_node_totals ORDER BY 1`)).toEqual(
      [
        ['am-base', 0],
        ['k-client', 1],
        ['pm-cara', 1],
        ['s-child', 1],
        ['s-personal', 1],
        ['s-root', 0],
      ].map(([m, n]) => ({ m, n })),
    );
    expect(await column('SELECT count(*)::text AS v FROM memory_node_pending')).toEqual(['0']);
    await sql(url, `UPDATE memory_node_totals SET live_nodes = 2 WHERE memory_id = 'k-client'`);
    expect((await checked(url, INPUT, SAFE, undefined, undefined, null, [])).join()).toContain('node total is wrong: 1');
  });
  it('empties a deleted account, also one that still has a membership and personal data', async () => {
    await sql(url, `UPDATE users SET deleted_at = now() WHERE id IN ('cara', 'both')`);
    await cutDown();
    expect(await sql(url, 'SELECT id, handle, email, name FROM users ORDER BY id')).toEqual([
      { id: 'cara', handle: 'removed-cara', email: null, name: null },
      { id: 'owner', handle: 'owner', email: 'owner@x.test', name: 'Owner' },
      { id: 'staff', handle: 'removed-staff', email: null, name: null },
    ]);
  });
  it('lets the organization decide when a row names two owners, which only a missing CHECK allows', async () => {
    const seen = await plan(url, INPUT, SAFE);
    for (const t of ['apps', 'agents', 'memories'])
      await sql(
        url,
        `ALTER TABLE ${t} DROP CONSTRAINT chk_${t === 'memories' ? 'memory' : t.slice(0, -1)}_owner_xor;
      UPDATE ${t} SET owner_user_id = 'both'
      WHERE organization_id = 'gone'`,
      );
    const p = await plan(url, INPUT, SAFE);
    for (const t of ['apps', 'agents', 'memories', 'agent_tasks', 'nodes'])
      expect(p.tables[t], t).toEqual(seen.tables[t]);
  });
  it('keeps the access record and recorded owner of an App of a kept organization, also when its row is gone already', async () => {
    await sql(
      url,
      `INSERT INTO pii_access_app_owners (app_id, app_name, owner_user_id, deleted_at)
        VALUES ('x-owner', 'X', 'owner', now()),
        ('x-eve', 'X', 'eve', now())`,
    );
    await sql(
      url,
      `INSERT INTO pii_access_app_owners (app_id, app_name, organization_id, deleted_at)
        VALUES ('a-client', 'C', 'client', now()),
        ('a-gone', 'G', 'gone', now()),
      ('x-client', 'X', 'client', now()), ('x-gone', 'X', 'gone', now()), ('a-base', 'B', 'base', now());
      INSERT INTO pii_access_records (id, app_id, kind, actor_user_id, tool_name, harness, list_revision)
        SELECT 'r-' || app_id, app_id, 'ACCESS', 'cara', 't', 'h', 1 FROM pii_access_app_owners`,
    );
    await cutDown({ ...INPUT, removeApps: ['base.test:team'], uninstallApps: [] });
    expect(await column('SELECT app_id AS v FROM pii_access_app_owners ORDER BY 1')).toEqual([
      'a-client',
      'x-client',
      'x-owner',
    ]);
    expect(await column('SELECT app_id AS v FROM pii_access_records ORDER BY 1')).toEqual([
      'a-client',
      'x-client',
      'x-owner',
    ]);
  });

  it('drops the old text of a node that was moved out of a memory that goes, and keeps the rest of its history', async () => {
    await sql(
      url,
      `INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no)
        VALUES ('r-gone', 'n-k-client', 'k-gone', 'a', 'N', 'their text', 1),
      ('r-kept', 'n-k-client', 'k-client', 'a', 'N', 'x', 2), ('r-legacy', 'n-k-client', NULL, 'a', 'N', 'x', 3),
        ('r-dangling', 'n-k-client', 'long-gone', 'a', 'N', 'x', 4)`,
    );
    await cutDown();
    expect(await sql(url, 'SELECT id, memory_id FROM node_revisions ORDER BY id')).toEqual([
      { id: 'r-dangling', memory_id: 'long-gone' },
      { id: 'r-kept', memory_id: 'k-client' },
      { id: 'r-legacy', memory_id: null },
    ]);
  });

  it('refuses when a kept Agent stands on a base whose owner is not kept, and names the base', async () => {
    await expect(plan(url, { ...INPUT, people: [], admins: ['cara'] }, SAFE)).rejects.toThrow('agent owner:mid');
  });
  it('refuses a name that matches nothing', async () => {
    await expect(
      plan(url, { ...INPUT, keepOrganizations: ['client.test', 'base.test', 'typo.test'] }, SAFE),
    ).rejects.toThrow('typo.test');
  });
  it('refuses to uninstall or to keep the credentials of an App that goes', async () => {
    await expect(plan(url, { ...INPUT, uninstallApps: ['gone.test:team'] }, SAFE)).rejects.toThrow(
      'uninstallApps names an App that is not kept',
    );
    await expect(plan(url, { ...INPUT, removeApps: ['client.test:team'] }, SAFE)).rejects.toThrow(
      'keepCredentialsOfApps names an App that is not kept',
    );
    await expect(plan(url, { ...INPUT, removeApps: ['gone.test:team'] }, SAFE)).rejects.toThrow(
      'removeApps names an App that goes anyway',
    );
  });
});

/** A scratch directory with the command, a file writer, and the INPUT and SAFE files (hoisted: two describes use it, #8302). */
function cli() {
  const dir = mkdtempSync(join(tmpdir(), 'keep-orgs-'));
  const command = (to: string, ...args: string[]) => {
    const run = spawnSync(join(ROOT, 'node_modules/.bin/tsx'), ['scripts/db/keep-organizations.ts', ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: to },
      encoding: 'utf8',
    });
    // A spawn that did not start (a missing binary, a timeout) has an empty stderr and a null status: say so, not "no refusal".
    if (run.error) throw new Error(`the command did not run: ${run.error.message}`);
    return run;
  };
  const file = (name: string, value: unknown) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  const [good, safe] = [file('good.json', INPUT), file('safe.json', SAFE)];
  return { dir, command, file, good, safe, done: () => rmSync(dir, { recursive: true }) };
}

// #8302 item 8: one formula for where a URN goes; a URN with no owner part refuses (`slice(-1)` kept its last character).
describe('newUrnOf', () => {
  it('keeps the part from the first colon, and refuses a URN with no owner part', () => {
    expect(newUrnOf('gone.test:top:sub', 'client.test')).toBe('client.test:top:sub');
    for (const bad of ['nocolon', ':x', ''])
      expect(() => newUrnOf(bad, 'client.test')).toThrow('the URN has no owner part to rename');
    expect(() => newUrnOf('gone.test:', 'client.test')).toThrow('the URN has nothing after its owner part to rename');
  });
});

/**
 * #7862: named shared Agents of an organization that is not kept move to the server organization and take its domain.
 * `gone.test:top` extends `gone.test:agent`, whose system memory is `gone.test:agent-sys`; all three move.
 */
describe('keep-organizations: shared Agents of an organization that goes (#7862)', () => {
  const SHARED: KeepInput = { ...INPUT, keepAgents: ['gone.test:top'] };
  /** Seeds with triggers and foreign keys off, as rows the server would have written another way. */
  const seed = (text: string) => sql(url, `BEGIN; SET LOCAL session_replication_role = replica; ${text}; COMMIT`);
  const TOP = `INSERT INTO agents (id, urn, name, organization_id, visibility, type, extends_agent_id) VALUES ('gone-top', 'gone.test:top', 'T', 'gone', 'PUBLIC', 'ASSISTANT', 'gone-agent')`;
  const RENAMED = ['gone.test:agent', 'gone.test:top', 'gone.test:agent-sys'];

  it('keeps a named Agent, what it extends and their system memory under the server organization, renamed, and check passes', async () => {
    await seed(TOP);
    const p = await plan(url, SHARED, SAFE);
    expect(p.moved).toEqual([
      { kind: 'agent', old: 'gone.test:agent', new: 'client.test:agent' },
      { kind: 'agent', old: 'gone.test:top', new: 'client.test:top' },
      { kind: 'memory', old: 'gone.test:agent-sys', new: 'client.test:agent-sys' },
    ]);
    // #8135 item 2: the hash a real plan writes is the one `check` computes from the plan file's `moved` (read back
    // from JSON). This compares digests only; that `check` accepts such a plan file is not run here.
    expect(p.movedHash).toBe(movedDigest(JSON.parse(JSON.stringify(p)).moved));
    await markCopy(url, SAFE);
    await apply(url, SHARED, p.hash, SAFE);
    expect(
      await sql(
        url,
        `SELECT id, urn, organization_id, owner_user_id FROM agents WHERE id IN ('gone-agent', 'gone-top') ORDER BY id`,
      ),
    ).toEqual([
      { id: 'gone-agent', urn: 'client.test:agent', organization_id: 'client', owner_user_id: null },
      { id: 'gone-top', urn: 'client.test:top', organization_id: 'client', owner_user_id: null },
    ]);
    expect(await sql(url, `SELECT urn, organization_id FROM memories WHERE id = 's-gone'`)).toEqual([
      { urn: 'client.test:agent-sys', organization_id: 'client' },
    ]);
    expect(await column('SELECT urn AS v FROM organizations ORDER BY 1')).toEqual(['base.test', 'client.test']);
    expect(await column(`SELECT extends_agent_id AS v FROM agents WHERE id = 'gone-top'`)).toEqual(['gone-agent']);
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([]);
  });

  it('check finds a row that still names an old URN, from the plan and from the named Agents alone', async () => {
    await seed(TOP);
    await cutDown(SHARED);
    await sql(
      url,
      `UPDATE nodes SET content = 'see GONE.test:agent-sys:tasks:x' WHERE id = 'n-k-client'; UPDATE agent_tasks SET title = 'gone.test:top' WHERE id = 't-client'`,
    );
    const found = await checked(
      url,
      SHARED,
      SAFE,
      { 'agent_tasks.assigned_by_agent_id > agents': 1 },
      undefined,
      null,
      RENAMED,
    );
    expect(found).toEqual(['agent_tasks.title names a renamed URN: 1', 'nodes.content names a renamed URN: 1']);
    // #8135 item 1 (F9): a leftover old URN FAILS the check. `checked` drops the flag, so read it with `failures`.
    expect(
      failures(
        await check(url, SHARED, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, null, RENAMED),
      ),
    ).toEqual(['agent_tasks.title names a renamed URN: 1', 'nodes.content names a renamed URN: 1']);
    // With no plan's renames, the named Agents' own old URNs (`keepAgents`: gone.test:top) are still looked for, so the
    // title that names gone.test:top still fails.
    expect(
      failures(await check(url, SHARED, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, null, [])),
    ).toEqual(['agent_tasks.title names a renamed URN: 1']);
  });

  it('rewrites every form of a mention, in text, JSON, lists, references and history', async () => {
    await seed(`${TOP};
      UPDATE nodes SET content = 'a gone.test:agent-sys b hrn:mem:gone.test:agent-sys c hrn:node:gone.test:agent-sys:tasks:x d urn:mem:gone.test:agent-sys e https://hadronmemory.com/app/u/hrn:agent:gone.test:agent f GONE.TEST:Agent-Sys. g gone.test:docs',
        data = '{"ref": "hrn:agent:gone.test:agent", "list": ["gone.test:agent-sys", 7], "gone.test:agent": 1}', tags = ARRAY['gone.test:agent', 'x'] WHERE id = 'n-k-client';
      UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:agent-sys:boot' WHERE id = 'child';
      UPDATE workers SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:agent-sys:boot', boot_prompt_source = 'OWN' WHERE id = 'w-client';
      UPDATE agent_schedules SET entry_node_urn = 'gone.test:agent-sys:start' WHERE id = 'sch';
      INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no) VALUES ('r-old', 'n-k-client', 'k-client', 'topic', 'N', 'was gone.test:agent', 1)`);
    // `g gone.test:docs` names a memory that goes, not a moved one: the scan of #7929 reports it, read and accepted here.
    const p = await cutDown({ ...SHARED, allowReferences: ['nodes.content:1'] });
    expect(p.rewrites).toEqual({
      'agents.urn': 2,
      'memories.urn': 1,
      'nodes.content': 1,
      'nodes.data': 1,
      'nodes.tags': 1,
      'agents.boot_prompt_urn': 1,
      'workers.boot_prompt_urn': 1,
      'agent_schedules.entry_node_urn': 1,
      'node_revisions.content': 1,
    });
    expect(await sql(url, `SELECT content, data, tags FROM nodes WHERE id = 'n-k-client'`)).toEqual([
      {
        content:
          'a client.test:agent-sys b hrn:mem:client.test:agent-sys c hrn:node:client.test:agent-sys:tasks:x d urn:mem:client.test:agent-sys e https://hadronmemory.com/app/u/hrn:agent:client.test:agent f client.test:agent-sys. g gone.test:docs',
        data: { ref: 'hrn:agent:client.test:agent', list: ['client.test:agent-sys', 7], 'client.test:agent': 1 },
        tags: ['client.test:agent', 'x'],
      },
    ]);
    expect(
      await column(
        `SELECT boot_prompt_urn AS v FROM agents WHERE id = 'child' UNION ALL SELECT boot_prompt_urn FROM workers WHERE id = 'w-client' UNION ALL SELECT entry_node_urn FROM agent_schedules`,
      ),
    ).toEqual([
      'hrn:node:client.test:agent-sys:boot',
      'hrn:node:client.test:agent-sys:boot',
      'client.test:agent-sys:start',
    ]);
    expect(await column(`SELECT content AS v FROM node_revisions WHERE id = 'r-old'`)).toEqual([
      'was client.test:agent',
    ]);
  });

  it('rewrites a mention only as a whole name', async () => {
    const text =
      'gone.test:agent-x gone.test:agent.v2 xgone.test:agent sub.gone.test:agent gone.test:agent-notes gone.test:agent_2 (gone.test:agent)';
    await seed(`${TOP}; UPDATE nodes SET content = '${text}' WHERE id = 'n-k-client'`);
    // The forms left alone still name the removed organization, which the scan of #7929 reports: read and accepted here.
    await cutDown({ ...SHARED, allowReferences: ['nodes.content:1'] });
    expect(await column(`SELECT content AS v FROM nodes WHERE id = 'n-k-client'`)).toEqual([
      text.replace('(gone.test:agent)', '(client.test:agent)'),
    ]);
  });

  describe('a moved Agent whose new URN is taken: the renames map (#8266)', () => {
    // As in the Micromentor copy: the kept organization's own Agent extends the one that moves, under the same slug, and
    // its system memory holds the moved system memory's slug too.
    const CHILD = `INSERT INTO memories (id, name, urn, class, organization_id, updated_at)
        VALUES ('s-mm', 'c', 'client.test:agent-sys', 'system', 'client', now());
      INSERT INTO agents (id, urn, name, organization_id, visibility, type, system_memory_id, extends_agent_id)
        VALUES ('mm', 'client.test:top', 'C', 'client', 'ORGANIZATION', 'ASSISTANT', 's-mm', 'gone-top');
      UPDATE nodes SET content = 'built on gone.test:top' WHERE id = 'n-k-client'`;
    const MAP = { 'gone.test:top': 'client.test:top-base', 'gone.test:agent-sys': 'client.test:agent-sys-base' };
    const MAPPED: KeepInput = { ...SHARED, renames: MAP };

    it('absent or empty, the input and its digest are as before; a map is part of the digest, whatever its key order', () => {
      expect(inputDigest({ ...SHARED, renames: {} })).toBe(inputDigest(SHARED));
      expect(inputDigest(MAPPED)).not.toBe(inputDigest(SHARED));
      const reversed = Object.fromEntries(Object.entries(MAP).reverse());
      expect(inputDigest({ ...SHARED, renames: reversed })).toBe(inputDigest(MAPPED));
      expect(inputDigest({ ...SHARED, renames: { ...MAP, 'gone.test:top': 'client.test:top-old' } })).not.toBe(
        inputDigest(MAPPED),
      );
    });

    it('moves a parent whose URN its child holds to the mapped URN, rewrites every mention to it, and check passes', async () => {
      await seed(`${TOP}; ${CHILD}`);
      await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
        'agent gone.test:top would become client.test:top, which agent client.test:top holds',
      );
      const p = await plan(url, MAPPED, SAFE);
      expect(p.moved).toEqual([
        { kind: 'agent', old: 'gone.test:agent', new: 'client.test:agent' },
        { kind: 'agent', old: 'gone.test:top', new: 'client.test:top-base' },
        { kind: 'memory', old: 'gone.test:agent-sys', new: 'client.test:agent-sys-base' },
      ]);
      expect(p.renamedByMap).toEqual([
        'agent gone.test:top -> client.test:top-base',
        'memory gone.test:agent-sys -> client.test:agent-sys-base',
      ]);
      expect(p.movedHash).toBe(movedDigest(JSON.parse(JSON.stringify(p)).moved));
      await markCopy(url, SAFE);
      await apply(url, MAPPED, p.hash, SAFE);
      expect(await sql(url, `SELECT id, urn, extends_agent_id FROM agents WHERE id IN ('gone-top', 'mm') ORDER BY id`)).toEqual([
        { id: 'gone-top', urn: 'client.test:top-base', extends_agent_id: 'gone-agent' },
        { id: 'mm', urn: 'client.test:top', extends_agent_id: 'gone-top' },
      ]);
      expect(await column(`SELECT urn AS v FROM memories WHERE id IN ('s-gone', 's-mm') ORDER BY id`)).toEqual([
        'client.test:agent-sys-base',
        'client.test:agent-sys',
      ]);
      expect(await column(`SELECT content AS v FROM nodes WHERE id = 'n-k-client'`)).toEqual([
        'built on client.test:top-base',
      ]);
      expect(await checked(url, MAPPED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([]);
    });

    it('check looks for a mapped Agent at its mapped URN, not at the one its child holds (LOCAL F1)', async () => {
      await seed(`${TOP}; ${CHILD}`);
      const p = await cutDown(MAPPED);
      expect(await checked(url, MAPPED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([]);
      // The moved Agent off its mapped URN: the kept child still holds client.test:top, where the unmapped formula
      // looked, so check must find the named Agent missing.
      await sql(url, `UPDATE agents SET urn = 'client.test:elsewhere' WHERE id = 'gone-top'`);
      expect(await checked(url, MAPPED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toContain(
        'named Agents that are not owned by the server organization: 1',
      );
    });

    it('refuses a plan made with another map', async () => {
      await seed(`${TOP}; ${CHILD}`);
      const p = await plan(url, MAPPED, SAFE);
      await markCopy(url, SAFE);
      const other: KeepInput = { ...SHARED, renames: { ...MAP, 'gone.test:top': 'client.test:top-old' } };
      await expect(apply(url, other, p.hash, SAFE)).rejects.toThrow('the plan has changed');
    });

    it('refuses a key that is not a moved row, a key named twice, and a new URN that is not the server organization\'s slug', async () => {
      await seed(`${TOP}; ${CHILD}`);
      const refused = (renames: Record<string, string>) => plan(url, { ...SHARED, renames }, SAFE);
      await expect(refused({ ...MAP, 'client.test:child': 'client.test:child-2' })).rejects.toThrow(
        'client.test:child is not an Agent or memory that keepAgents moves',
      );
      await expect(refused({ ...MAP, 'GONE.TEST:TOP': 'client.test:top-2' })).rejects.toThrow(
        'GONE.TEST:TOP is named twice',
      );
      for (const to of ['base.test:top-base', 'client.testx:top-base', 'client.test:a:b', 'client.test:', 'top-base'])
        await expect(refused({ ...MAP, 'gone.test:top': to })).rejects.toThrow(
          `gone.test:top -> ${to} is not client.test:<slug>`,
        );
    });

    it('refuses a new URN that is still taken, in any letter case, and two keys that name one new URN', async () => {
      await seed(`${TOP}; ${CHILD}`);
      await expect(plan(url, { ...SHARED, renames: { ...MAP, 'gone.test:top': 'client.test:CHILD' } }, SAFE)).rejects.toThrow(
        'agent gone.test:top would become client.test:CHILD, which agent client.test:child holds',
      );
      await expect(
        plan(url, { ...SHARED, renames: { ...MAP, 'gone.test:agent': 'client.test:top-base' } }, SAFE),
      ).rejects.toThrow('agent gone.test:agent and agent gone.test:top would both become client.test:top-base');
    });

    // #8302 items 4 and 5.
    it('refuses two keys that name one new URN in different letter case, and a mapped URN another moved row would take by default', async () => {
      await seed(`${TOP}; ${CHILD}`);
      await expect(
        plan(url, { ...SHARED, renames: { 'gone.test:top': 'client.test:Top-Base', 'gone.test:agent-sys': 'client.test:top-base' } }, SAFE),
      ).rejects.toThrow(/agent gone\.test:top and memory gone\.test:agent-sys would both become client\.test:(Top-Base|top-base)|memory gone\.test:agent-sys and agent gone\.test:top would both become client\.test:(Top-Base|top-base)/i);
      // gone.test:agent moves to client.test:agent unless named; naming gone.test:top there makes the two clash.
      await expect(plan(url, { ...SHARED, renames: { ...MAP, 'gone.test:top': 'client.test:agent' } }, SAFE)).rejects.toThrow(
        'agent gone.test:agent and agent gone.test:top would both become client.test:agent',
      );
    });

    it('refuses two moved rows that share one old URN, since a key could name only one of them (#8302 item 3)', async () => {
      // The Agent's own system memory takes the Agent's URN in another letter case: both move, and a key names either.
      await seed(`${TOP}; ${CHILD};
        INSERT INTO memories (id, name, urn, class, organization_id, updated_at) VALUES ('s-dup', 'd', 'GONE.TEST:top', 'system', 'gone', now());
        UPDATE agents SET system_memory_id = 's-dup' WHERE id = 'gone-top'`);
      await expect(plan(url, MAPPED, SAFE)).rejects.toThrow(
        /moves rows the renames map could not tell apart[^\n]*:\n.*(agent gone\.test:top and memory GONE\.TEST:top|memory GONE\.TEST:top and agent gone\.test:top) share one old URN/,
      );
    });

    it('check refuses a plan file whose mapped new URN was edited; an edit to renamedByMap alone changes nothing (#8302 item 1)', async () => {
      await seed(`${TOP}; ${CHILD}`);
      const { command, file, safe, done } = cli();
      try {
        const p = JSON.parse(JSON.stringify(await plan(url, MAPPED, SAFE)));
        const input = file('mapped.json', MAPPED);
        const mappedRow = (row: { old: string }) => row.old === 'gone.test:top';
        const editedNew = { ...p, moved: p.moved.map((m: Moved) => (mappedRow(m) ? { ...m, new: 'client.test:top-edited' } : m)) };
        const refused = command(url, 'check', input, safe, file('edited.json', editedNew));
        expect(refused.status).toBe(1);
        expect(refused.stderr).toContain('moved was edited: make the plan again');
        // renamedByMap is information only: check answers an edit to that list alone exactly as it answers the plan as written.
        const asWritten = command(url, 'check', input, safe, file('written.json', p));
        const listOnly = command(url, 'check', input, safe, file('listonly.json', { ...p, renamedByMap: ['agent gone.test:top -> client.test:other'] }));
        expect(listOnly.stderr).not.toContain('was edited');
        expect([listOnly.status, listOnly.stderr]).toEqual([asWritten.status, asWritten.stderr]);
      } finally {
        done();
      }
    }, CLI_TIMEOUT);

    it('a key named twice in input.json is not an error: the last one wins, and renamedByMap shows the result (#8302 item 5)', async () => {
      await seed(`${TOP}; ${CHILD}`);
      const { command, dir, safe, done } = cli();
      try {
        const doubled = join(dir, 'doubled.json');
        const text = JSON.stringify(MAPPED).replace(
          '"gone.test:top":"client.test:top-base"',
          '"gone.test:top":"client.test:top-old","gone.test:top":"client.test:top-base"',
        );
        expect(text).toContain('top-old');
        writeFileSync(doubled, text);
        const out = join(dir, 'doubled-plan.json');
        const run = command(url, 'plan', doubled, safe, out);
        expect(run.status).toBe(0);
        expect(JSON.parse(readFileSync(out, 'utf8')).renamedByMap).toContain('agent gone.test:top -> client.test:top-base');
      } finally {
        done();
      }
    }, CLI_TIMEOUT);
  });

  it('refuses a new URN that an Agent, memory, App or kept alias holds already, naming both', async () => {
    await seed(TOP);
    await sql(
      url,
      `INSERT INTO agents (id, urn, name, organization_id, visibility, type) VALUES ('taken', 'client.test:top', 'X', 'client', 'ORGANIZATION', 'ASSISTANT')`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'agent gone.test:top would become client.test:top, which agent client.test:top holds',
    );
    await sql(
      url,
      `DELETE FROM agents WHERE id = 'taken'; INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason) VALUES ('al-taken', 'client.test:agent-sys', 'MEMORY', 'k-client', 'RENAME')`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'memory gone.test:agent-sys would become client.test:agent-sys, which alias client.test:agent-sys holds',
    );
  });

  it('refuses a mention in signed terms, in a secret and in an id, naming table and column', async () => {
    await seed(`${TOP};
      INSERT INTO grants (id, app_id, worker_id, action, action_values, reason, updated_at) VALUES ('g-kept', 'a-client', 'w-client', 'x', '{}', 'for gone.test:agent-sys', now());
      UPDATE ai_service_configs SET api_key_encrypted = 'gone.test:agent' WHERE id = 'ai'`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow('grants.reason (signed or approved by a person): 1 row(s)');
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'ai_service_configs.api_key_encrypted (secret or opaque): 1 row(s)',
    );
    await seed(
      `DELETE FROM grants; UPDATE ai_service_configs SET api_key_encrypted = NULL; UPDATE agent_tasks SET created_by_agent_id = 'gone.test:agent' WHERE id = 't-client'`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow('agent_tasks.created_by_agent_id (a key): 1 row(s)');
  });

  it('refuses a JSON key that the rename would make twice, and a legacy URN it cannot map', async () => {
    await seed(
      `${TOP}; UPDATE nodes SET data = '{"gone.test:agent": 1, "client.test:agent": 2}' WHERE id = 'n-k-client'`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow('nodes.data: 1 row(s) would hold one key twice');
    await seed(
      `UPDATE nodes SET data = NULL WHERE id = 'n-k-client'; UPDATE agents SET legacy_urn = 'urn:hadron:agent:gone.test/top' WHERE id = 'gone-top'`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'agents.legacy_urn of gone.test:top: a form the rename cannot map',
    );
    await seed(`UPDATE agents SET legacy_urn = 'urn:agent:gone.test:top' WHERE id = 'gone-top'`);
    await cutDown(SHARED);
    expect(await column(`SELECT legacy_urn AS v FROM agents WHERE id = 'gone-top'`)).toEqual([
      'urn:agent:client.test:top',
    ]);
  });

  it('does not read the encrypted text of a node and names its memory, and reads its plain title', async () => {
    await seed(`${TOP}; UPDATE memories SET is_encrypted = true WHERE id = 'k-client';
      UPDATE nodes SET name = 'gone.test:top', content = 'enc:gone.test:agent-sys' WHERE id = 'n-k-client';
      INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no) VALUES ('r-enc', 'n-k-client', 'k-client', 'topic', 'N', 'enc:gone.test:agent-sys', 1),
        ('r-enc-moved', 'n-s-child', 'k-client', 'topic', 'N', 'enc:gone.test:agent-sys', 1)`);
    // Real ciphertext names nothing; this made-up one is plain text, which the scan of #7929 reads.
    const p = await cutDown({ ...SHARED, allowReferences: ['nodes.content:1', 'node_revisions.content:2'] });
    expect([
      p.notScanned,
      p.rewrites['nodes.content'],
      p.rewrites['node_revisions.content'],
      p.rewrites['nodes.name'],
    ]).toEqual([['client.test:docs: 1 kept node(s)'], undefined, undefined, 1]);
    expect(await sql(url, `SELECT name, content FROM nodes WHERE id = 'n-k-client'`)).toEqual([
      { name: 'client.test:top', content: 'enc:gone.test:agent-sys' },
    ]);
    // A revision written in the encrypted memory is ciphertext, though its node now stands in a plain one.
    expect(
      await column(`SELECT content AS v FROM node_revisions WHERE id IN ('r-enc', 'r-enc-moved') ORDER BY id`),
    ).toEqual(['enc:gone.test:agent-sys', 'enc:gone.test:agent-sys']);
  });

  it('leaves the approval and the signatures of a rewritten node as they were, so it reads superseded, and an unchanged node byte for byte', async () => {
    const approved = `approved_rev_no = 1, approved_at = now(), approved_by = 'cara', approval_hash = repeat('a', 64)`;
    await seed(`${TOP};
      UPDATE nodes SET content = 'cites gone.test:agent-sys', ${approved} WHERE id = 'n-k-client';
      UPDATE nodes SET ${approved} WHERE id = 'n-s-child';
      INSERT INTO passkey_credentials (id, owner_id, credential_id, public_key, algorithm, user_handle, enrollment_rp_id, label) VALUES ('pk-cara', 'cara', '\\x04', '\\x05', -7, decode(repeat('02', 32), 'hex'), 'rp', 'l');
      INSERT INTO signing_requests (id, node_id, revision, approval_hash, payload_version, requester_user_id, expires_at) VALUES ('sr-1', 'n-k-client', 1, repeat('a', 64), 'hadron-signature-v3', 'cara', now() + interval '1 day');
      INSERT INTO node_signatures (id, node_id, signing_request_id, signer_id, passkey_credential_id, revision, approval_hash, payload_version, rp_id, authenticator_data, client_data_json, signature)
        VALUES ('ns-1', 'n-k-client', 'sr-1', 'cara', 'pk-cara', 1, repeat('a', 64), 'hadron-signature-v3', 'x.test', sha256(convert_to('x.test', 'UTF8')) || '\\x0000000000'::bytea, '\\x01', '\\x02')`);
    const record = `SELECT approved_rev_no, approved_at, approved_by, approved_by_info, approval_hash FROM nodes WHERE id = 'n-k-client'`;
    const [approval, signatures, unchanged] = [
      await sql(url, record),
      await column(`SELECT row_to_json(s)::text AS v FROM node_signatures s`),
      await column(`SELECT row_to_json(n)::text AS v FROM nodes n WHERE id = 'n-s-child'`),
    ];
    const p = await cutDown(SHARED);
    expect(p.approvalsSuperseded).toEqual(['client.test:docs:topic']);
    expect(await sql(url, record)).toEqual(approval);
    expect(await column(`SELECT row_to_json(s)::text AS v FROM node_signatures s`)).toEqual(signatures);
    expect(await column(`SELECT row_to_json(n)::text AS v FROM nodes n WHERE id = 'n-s-child'`)).toEqual(unchanged);
    expect(
      await sql(
        url,
        `SELECT content, rev_seq, content_rev_seq, content_changed_at IS NOT NULL AS changed, revision_content_hash = hadron_node_revision_state_hash(n) AS fingerprint FROM nodes n WHERE id = 'n-k-client'`,
      ),
    ).toEqual([
      { content: 'cites client.test:agent-sys', rev_seq: 2, content_rev_seq: 2, changed: true, fingerprint: true },
    ]);
    expect(await column(`SELECT state::text AS v FROM signing_requests WHERE id = 'sr-1'`)).toEqual(['stale']);
  });

  it('names a node whose approved revision is a kept snapshot that is rewritten: it reads TAMPERED until approved again (cor:dmo:120:05)', async () => {
    await seed(`${TOP};
      UPDATE nodes SET rev_seq = 2, content_rev_seq = 2, approved_rev_no = 1, approved_at = now(), approved_by = 'cara', approval_hash = repeat('a', 64) WHERE id = 'n-k-client';
      INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no) VALUES ('r-approved', 'n-k-client', 'k-client', 'topic', 'N', 'cites gone.test:agent-sys', 1)`);
    const p = await cutDown(SHARED);
    expect([p.approvalSnapshotRewritten, p.approvalsSuperseded]).toEqual([['client.test:docs:topic'], []]);
    expect(await column(`SELECT content AS v FROM node_revisions WHERE id = 'r-approved'`)).toEqual([
      'cites client.test:agent-sys',
    ]);
  });

  it('deletes the aliases of what moves, and rewrites an alias of a kept row that points at a moved one', async () => {
    await seed(`${TOP};
      INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason) VALUES ('al-mem', 'gone.test:former-sys', 'MEMORY', 's-gone', 'RENAME'),
        ('al-agent', 'gone.test:former', 'AGENT', 'gone-agent', 'RENAME'), ('al-node', 'gone.test:agent-sys:old', 'NODE', 'n-s-gone', 'RENAME');
      UPDATE urn_aliases SET replaced_by_urn = 'gone.test:agent-sys' WHERE id = 'al-k-client'`);
    await cutDown(SHARED);
    expect(await sql(url, 'SELECT id, replaced_by_urn FROM urn_aliases ORDER BY id')).toEqual([
      { id: 'al-k-client', replaced_by_urn: 'client.test:agent-sys' },
    ]);
  });

  it('drops the vectors of a rewritten node, asks for new ones, and names a compiled prompt to recompile', async () => {
    await seed(`${TOP};
      UPDATE nodes SET content = 'cites gone.test:agent-sys' WHERE id = 'n-s-child';
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim) VALUES ('v-1', 'n-s-child', 's-child', (enum_range(NULL::"EmbeddingKind"))[1], 'x', 'y', 768);
      INSERT INTO compiled_prompt_revisions (compiled_node_id, compiled_rev_no, content_hash, target_kind, target_agent_id, provenance, occurrence_count) VALUES ('n-s-child', 1, repeat('b', 64), 'AGENT', 'child', '{}', 0)`);
    const p = await cutDown(SHARED);
    expect([p.embeddingsDropped, p.tables.node_embeddings, p.recompileOnTarget]).toEqual([
      1,
      { before: 1, keep: 0 },
      ['client.test:child-sys:topic'],
    ]);
    expect(
      await sql(
        url,
        `SELECT embedding_pending_at IS NOT NULL AS pending, embedding_work_token IS NOT NULL AS token FROM nodes WHERE id = 'n-s-child'`,
      ),
    ).toEqual([{ pending: true, token: true }]);
    expect(await column('SELECT count(*)::text AS v FROM node_embeddings')).toEqual(['0']);
  });
  it('never rewrites a vector passage that names a moved URN: drops every vector of its node and asks for new ones (Otto #202419)', async () => {
    // v-k: Otto's case, a rewritten node's passage (it fired node_embedding_no_text_when_encrypted's refusal at plan).
    // v-s and v-s2: a stale passage of a node the rename does not rewrite, and its sibling that names nothing.
    await seed(`${TOP};
      UPDATE nodes SET content = 'cites gone.test:agent-sys' WHERE id = 'n-k-client';
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, chunk_text) VALUES
        ('v-k', 'n-k-client', 'k-client', 'chunk', 'x', 'y', 768, 0, 'cites gone.test:agent-sys'),
        ('v-s', 'n-s-child', 's-child', 'chunk', 'x', 'y', 768, 0, 'once cited gone.test:agent-sys'),
        ('v-s2', 'n-s-child', 's-child', 'chunk', 'x', 'y', 768, 1, 'names nothing')`);
    expect(mentionClass('node_embeddings', 'chunk_text', false)).toBe('dropped');
    const p = await cutDown(SHARED);
    expect([p.embeddingsDropped, p.tables.node_embeddings, p.rewrites['node_embeddings.chunk_text']]).toEqual([
      3,
      { before: 3, keep: 0 },
      undefined,
    ]);
    expect(await column('SELECT count(*)::text AS v FROM node_embeddings')).toEqual(['0']);
    // The stale node is embedded again, and nothing else about it changes: its text never named the URN.
    expect(
      await sql(
        url,
        `SELECT rev_seq, embedding_pending_at IS NOT NULL AS pending, embedding_work_token IS NOT NULL AS token FROM nodes WHERE id = 'n-s-child'`,
      ),
    ).toEqual([{ rev_seq: 1, pending: true, token: true }]);
    // #8302 item 6: after the run no vector names a moved URN, and check says so; a passage that does again is reported.
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([]);
    await sql(
      url,
      `INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, chunk_text)
       VALUES ('v-back', 'n-s-child', 's-child', 'chunk', 'x', 'y', 768, 0, 'once cited gone.test:agent-sys')`,
    );
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([
      expect.stringContaining('node_embeddings.chunk_text'),
    ]);
  });
  // #8302 item 7: the only hit is a stale passage, so no node is rewritten; the node is still embedded again.
  it('a stale passage alone, with no node rewritten, still drops its node\'s vectors and asks for new ones', async () => {
    await seed(`${TOP};
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, chunk_text) VALUES
        ('v-only', 'n-s-child', 's-child', 'chunk', 'x', 'y', 768, 0, 'once cited gone.test:agent-sys'),
        ('v-only2', 'n-s-child', 's-child', 'chunk', 'x', 'y', 768, 1, 'names nothing')`);
    const p = await cutDown(SHARED);
    expect([p.embeddingsDropped, p.tables.node_embeddings]).toEqual([2, { before: 2, keep: 0 }]);
    expect(await column('SELECT count(*)::text AS v FROM node_embeddings')).toEqual(['0']);
    expect(
      await sql(url, `SELECT rev_seq, embedding_pending_at IS NOT NULL AS pending FROM nodes WHERE id = 'n-s-child'`),
    ).toEqual([{ rev_seq: 1, pending: true }]);
  });
  it('keeps the vector of an encrypted memory: it holds no passage, so nothing names a moved URN (#8266 acceptance 7)', async () => {
    await seed(`${TOP}; UPDATE memories SET is_encrypted = true WHERE id = 'k-client';
      INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_text) VALUES
        ('v-enc', 'n-k-client', 'k-client', 'chunk', 'x', 'y', 768, NULL)`);
    const p = await cutDown(SHARED);
    expect([p.embeddingsDropped, p.tables.node_embeddings]).toEqual([0, { before: 1, keep: 1 }]);
    expect(
      await sql(
        url,
        `SELECT e.chunk_text, n.embedding_pending_at IS NOT NULL AS pending FROM node_embeddings e JOIN nodes n ON n.id = e.node_id`,
      ),
    ).toEqual([{ chunk_text: null, pending: false }]);
  });
  it('refuses a coverage fingerprint of a source whose text the rename changes', async () => {
    await seed(`${TOP};
      UPDATE nodes SET content = 'cites gone.test:agent-sys' WHERE id = 'n-s-child';
      INSERT INTO include_source_coverage (id, includer_id, source_revision, source_memory_id, source_loc, source_content_fingerprint, source_encrypted, parser_version, metadata_generation, reference_count, state)
        VALUES ('cov', 'n-k-client', 1, 's-child', 'topic', 'f', false, 1, 1, 1, (enum_range(NULL::"IncludeSourceCoverageState"))[1])`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'include_source_coverage: 1 row(s) fingerprint a source whose text the rename changes',
    );
  });

  it('rebuilds the mention keys of a chat message whose data is rewritten (security delta F6)', async () => {
    // Seeded with triggers off, so the keys are written here as the insert trigger would have written them.
    await seed(`${TOP};
      INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id) VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client');
      UPDATE nodes SET node_type = 'chat-message', message_channel_id = 'c1', seq = 1,
        data = '{"mentions": ["gone.test:agent"]}' WHERE id = 'n-k-client';
      INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id)
        SELECT 'c1', k, 1, 'n-k-client' FROM nodes, hadron_chat_message_mention_keys_of(data) k WHERE id = 'n-k-client'`);
    expect(await column(`SELECT key AS v FROM chat_message_mention_keys`)).toEqual(['t:gone.test:agent']);
    await cutDown(SHARED);
    // chat_message_mention_keys_update runs on the rewrite: the keys are those of the new data, not of the old.
    expect(await column(`SELECT key AS v FROM chat_message_mention_keys ORDER BY 1`)).toEqual(['t:client.test:agent']);
  });
  it('fails apply on a mention key the trigger does not rebuild, and changes nothing (security delta F6)', async () => {
    // A key the message's data does not hold: out of step before the cut.
    await seed(`${TOP};
      INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id) VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client');
      UPDATE nodes SET node_type = 'chat-message', message_channel_id = 'c1', seq = 1,
        data = '{"mentions": ["gone.test:agent"]}' WHERE id = 'n-k-client';
      INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id)
        VALUES ('c1', 't:gone.test:agent', 1, 'n-k-client'), ('c1', 't:gone.test:top', 1, 'n-k-client')`);
    const p = await plan(url, SHARED, SAFE);
    await markCopy(url, SAFE);
    // The trigger rebuilds all of a message's keys from its data, so the stale one goes, and the count misses the plan.
    await expect(apply(url, SHARED, p.hash, SAFE)).rejects.toThrow('chat_message_mention_keys has 1 rows, the plan says 2');
    expect(await column(`SELECT key AS v FROM chat_message_mention_keys ORDER BY 1`)).toEqual([
      't:gone.test:agent',
      't:gone.test:top',
    ]);
  });
  it('refuses at plan a derived column whose trigger the rename does not run (local delta F1)', async () => {
    await seed(`${TOP};
      INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id) VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client');
      UPDATE nodes SET node_type = 'chat-message', message_channel_id = 'c1', seq = 1,
        data = '{"mentions": ["gone.test:agent"]}' WHERE id = 'n-k-client';
      INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id) VALUES ('c1', 't:gone.test:agent', 1, 'n-k-client')`);
    const triggers = REWRITE_TRIGGERS as Record<string, string>;
    const name = DERIVED_COLUMNS['chat_message_mention_keys.key'];
    const was = triggers[name];
    triggers[name] = 'replayed';
    try {
      await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
        `chat_message_mention_keys.key: rebuilt by ${name}, which the rename does not run (mentions.ts)`,
      );
    } finally {
      triggers[name] = was;
    }
  });
  it('rewrites a JSON string of several megabytes (security delta F8)', async () => {
    const big = 'x'.repeat(9_000_000);
    await seed(`${TOP}; UPDATE nodes SET data = jsonb_build_object('a', '${big} gone.test:agent', 'n', 1.10) WHERE id = 'n-k-client'`);
    await cutDown(SHARED);
    expect(
      await column(`SELECT right(data->>'a', 18) || ' ' || (data->>'n') || ' ' || length(data->>'a') AS v FROM nodes WHERE id = 'n-k-client'`),
    ).toEqual([` client.test:agent 1.10 ${big.length + 18}`]);
  });
  it('names, for every derived column, a trigger the rename runs', () => {
    for (const [column, trigger] of Object.entries(DERIVED_COLUMNS))
      expect([column, REWRITE_TRIGGERS[trigger]]).toEqual([column, 'run']);
  });

  it('reads a mention inside a JSON string after an escape, and a key, and rewrites them decoded (security F1)', async () => {
    await seed(
      `${TOP}; UPDATE nodes SET data = '{"a": "line\\ngone.test:agent", "b\\tgone.test:top": ["x\\"gone.test:agent-sys"], "big": 12345678901234567890, "price": 1.10}' WHERE id = 'n-k-client'`,
    );
    const p = await cutDown(SHARED);
    expect(p.rewrites['nodes.data']).toBe(1);
    expect(await column(`SELECT data AS v FROM nodes WHERE id = 'n-k-client'`)).toEqual([
      {
        a: 'line\nclient.test:agent',
        'b\tclient.test:top': ['x"client.test:agent-sys'],
        big: 12345678901234567000,
        price: 1.1,
      },
    ]);
    // Numbers are written back as they were, byte for byte: never through a JavaScript double (blind delta F1).
    expect(
      await column(`SELECT data->>'big' || ' ' || (data->>'price') AS v FROM nodes WHERE id = 'n-k-client'`),
    ).toEqual(['12345678901234567890 1.10']);
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([]);
    await sql(url, `UPDATE nodes SET data = '{"a": "line\\ngone.test:agent"}' WHERE id = 'n-k-client'`);
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([
      'nodes.data names a renamed URN: 1',
    ]);
  });

  it('refuses an import of a moved Agent whose grant belongs to an organization that goes (security F2)', async () => {
    await seed(`${TOP}; INSERT INTO agent_org_grants (org_id, agent_id) VALUES ('gone', 'gone-child');
      INSERT INTO agent_imports (parent_agent_id, imported_agent_id, position, agent_org_grant_org_id, agent_org_grant_agent_id) VALUES ('gone-top', 'gone-child', 100, 'gone', 'gone-child')`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'stands on a grant of an organization that is not kept, so it would be deleted while the Agent it imports moves: gone.test:top imports gone.test:child',
    );
  });

  it('refuses a mention in an automation pin, which a person approved (security F3)', async () => {
    await seed(
      `${TOP}; UPDATE agent_schedules SET automation_pin = '{"automation": "gone.test:agent-sys:run", "hash": "x"}' WHERE id = 'sch'`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'agent_schedules.automation_pin (signed or approved by a person): 1 row(s)',
    );
  });

  it('moves nothing whose owner is kept, even what a named Agent extends', async () => {
    await seed(
      `INSERT INTO agents (id, urn, name, organization_id, visibility, type, extends_agent_id) VALUES ('gone-top', 'gone.test:top', 'T', 'gone', 'PUBLIC', 'ASSISTANT', 'child')`,
    );
    const p = await cutDown(SHARED);
    expect(p.moved).toEqual([{ kind: 'agent', old: 'gone.test:top', new: 'client.test:top' }]);
    expect(
      await sql(url, `SELECT id, urn, organization_id FROM agents WHERE id IN ('child', 'gone-top') ORDER BY id`),
    ).toEqual([
      { id: 'child', urn: 'client.test:child', organization_id: 'client' },
      { id: 'gone-top', urn: 'client.test:top', organization_id: 'client' },
    ]);
  });

  it('refuses to move what a person owns', async () => {
    await seed(
      `INSERT INTO agents (id, urn, name, owner_user_id, visibility, type) VALUES ('eve-agent', 'eve:helper', 'H', 'eve', 'PERSONAL', 'ASSISTANT')`,
    );
    await expect(plan(url, { ...INPUT, keepAgents: ['eve:helper'] }, SAFE)).rejects.toThrow(
      'keepAgents would move what a person owns to the server organization, which nobody has decided: agent eve:helper',
    );
  });

  it('keeps the byte counts of a rewritten node and revision as the database would (blind F1)', async () => {
    await seed(`${TOP}; UPDATE nodes SET content = 'see gone.test:agent' WHERE id = 'n-k-client';
      INSERT INTO node_revisions (id, node_id, memory_id, loc, name, content, rev_no) VALUES ('r-old', 'n-k-client', 'k-client', 'topic', 'N', 'was gone.test:agent', 1);
      UPDATE nodes SET revision_bytes = 1000 WHERE id = 'n-k-client'`);
    const bytes = `public.hadron_node_state_bytes(content, description, data, properties)`;
    const [revBefore] = await column(`SELECT ${bytes} AS v FROM node_revisions WHERE id = 'r-old'`);
    await cutDown(SHARED);
    const [revAfter] = await column(`SELECT ${bytes} AS v FROM node_revisions WHERE id = 'r-old'`);
    expect(
      await sql(
        url,
        `SELECT stored_bytes = LEAST(${bytes}, 2147483647) AS stored, revision_bytes FROM nodes WHERE id = 'n-k-client'`,
      ),
    ).toEqual([{ stored: true, revision_bytes: String(1000 + Number(revAfter) - Number(revBefore)) }]);
    expect(Number(revAfter)).toBeGreaterThan(Number(revBefore));
  });

  it('refuses a rewrite that would fire a trigger nobody has judged, naming it (blind F1)', async () => {
    await seed(`${TOP}; UPDATE edges SET loc = 'gone.test:agent' WHERE id = 'e-kept'`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'edges: the trigger edges_governed_immutable would fire on the rewrite',
    );
    // A trigger the list names and the schema has lost refuses at plan too, not first at apply (blind delta F5).
    await seed(`UPDATE edges SET loc = 'a' WHERE id = 'e-kept'; DROP TRIGGER nodes_record_stored_bytes ON nodes`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'REWRITE_TRIGGERS (mentions.ts) names a trigger the schema does not have: nodes.nodes_record_stored_bytes',
    );
  });

  it('refuses a value the new URN no longer fits, and a column of JSON arrays (blind F17, local P3)', async () => {
    await seed(
      `${TOP}; ALTER TABLE agent_schedules ADD COLUMN note varchar(20); UPDATE agent_schedules SET note = 'gone.test:agent-sys' WHERE id = 'sch'`,
    );
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow(
      'agent_schedules.note: 1 row(s) would no longer fit character varying(20)',
    );
    await seed(`ALTER TABLE agent_schedules DROP COLUMN note; ALTER TABLE agent_schedules ADD COLUMN notes jsonb[]`);
    await expect(plan(url, SHARED, SAFE)).rejects.toThrow('an array of JSON is rewritten: agent_schedules.notes');
  });

  it('rewrites more rows of one column than one statement takes (blind F17)', async () => {
    const [cols] = await column(
      `SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) AS v FROM pg_attribute WHERE attrelid = 'nodes'::regclass AND attnum > 0 AND NOT attisdropped AND attgenerated = ''`,
    );
    await seed(`${TOP}; UPDATE nodes SET content = 'see gone.test:agent' WHERE id = 'n-k-client';
      INSERT INTO nodes (${cols}) SELECT ${cols
        .split(', ')
        .map((col) => `r.${col}`)
        .join(', ')} FROM nodes n0, generate_series(1, 2001) i,
        jsonb_populate_record(NULL::nodes, to_jsonb(n0) || jsonb_build_object('id', 'bulk-' || i, 'loc', 'bulk-' || i)) r WHERE n0.id = 'n-k-client'`);
    const p = await cutDown(SHARED);
    expect(p.rewrites['nodes.content']).toBe(2002);
    expect(await column(`SELECT count(*)::int AS v FROM nodes WHERE content = 'see client.test:agent'`)).toEqual([
      2002,
    ]);
  });

  it('changes the plan hash when another node holds the mention, though every count is the same (security F4)', async () => {
    await seed(`${TOP}; INSERT INTO nodes (id, memory_id, node_type, name, loc, content, created_by, updated_at) VALUES ('n-k-two', 'k-client', 'info', 'N', 'two', 'plain', 'cara', now());
      UPDATE nodes SET content = 'see gone.test:agent' WHERE id = 'n-k-client'`);
    const one = await plan(url, SHARED, SAFE);
    await seed(
      `UPDATE nodes SET content = 'plain' WHERE id = 'n-k-client'; UPDATE nodes SET content = 'see gone.test:agent' WHERE id = 'n-k-two'`,
    );
    const two = await plan(url, SHARED, SAFE);
    expect(two.rewrites).toEqual(one.rewrites);
    expect(two.hash).not.toBe(one.hash);
  });

  it('check counts a named Agent that the server organization does not own (security F4)', async () => {
    await seed(TOP);
    const p = await cutDown(SHARED);
    await sql(url, `UPDATE agents SET organization_id = 'base' WHERE id = 'gone-top'`);
    expect(await checked(url, SHARED, SAFE, p.alreadyBroken, undefined, null, RENAMED)).toEqual([
      'named Agents that are not owned by the server organization: 1',
    ]);
  });

  it('classes every column whose name looks opaque as secret or signed, but for those judged plain (blind F2, security F4)', async () => {
    const OPAQUE =
      /token|secret|passw|salt|key|hash|nonce|cipher|signature|jwt|pin|enc|cred|digest|fingerprint|verifier/;
    const plain = await connected(url, async (c) =>
      (await scannable(c, await readCatalog(c)))
        .filter((x) => x.klass === 'rewrite' && OPAQUE.test(x.column))
        .map((x) => `${x.table}.${x.column}`),
    );
    // Judged plain text, where a URN may stand: a new name here is classed in mentions.ts, or added with its reason.
    expect(plain).toEqual([
      'agent_tasks.result_evidence',
      'agent_tasks.task_references',
      'chatbot_values.key', // #6332: a field name an author wrote (slug charset, no dot); plain text
      'include_references.reference',
      'owner_limits.key',
      'usage_events.key_owner_type',
    ]);
    for (const t of [
      'grants',
      'grant_signing_requests',
      'grant_signatures',
      'grant_selection_signatures',
      'grant_signing_selections',
      'signing_requests',
      'node_signatures',
      'automation_versions',
      'user_merges',
      'user_merge_consents',
    ])
      expect(mentionClass(t, 'note', false)).toBe('signed');
  });

  it('refuses a named Agent that does not exist, and one whose owner is kept anyway', async () => {
    await expect(plan(url, { ...INPUT, keepAgents: ['gone.test:nope'] }, SAFE)).rejects.toThrow(
      'not exactly one live row in agents for: gone.test:nope',
    );
    await expect(plan(url, { ...INPUT, keepAgents: ['client.test:child'] }, SAFE)).rejects.toThrow(
      'keepAgents names an Agent whose owner is kept anyway: client.test:child',
    );
  });
});

describe('keep-organizations: the guards', () => {
  const untouched = async (act: () => Promise<unknown>, message: string) => {
    const before = await fingerprint();
    await expect(act()).rejects.toThrow(message);
    expect(await fingerprint()).toBe(before);
  };
  const cluster = async () => (await column('SELECT system_identifier::text AS v FROM pg_control_system()'))[0];

  it('refuses an unmarked database', async () => {
    const p = await plan(url, INPUT, SAFE);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'copy marker');
  });
  it('refuses a marker that came with the dump from another database', async () => {
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await sql(url, `UPDATE ${MARKER} SET oid = '1'`);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'copy marker');
  });
  it('refuses a live cluster, an empty list, a wrong name and a second session, for mark and for apply', async () => {
    const p = await plan(url, INPUT, SAFE);
    const live = await cluster();
    const all = async (act: (s: Safety) => Promise<unknown>) => {
      await untouched(() => act({ ...SAFE, liveClusters: [live] }), 'list of live clusters');
      await untouched(() => act({ ...SAFE, liveClusters: [] }), 'every live cluster');
      await untouched(() => act({ ...SAFE, confirm: 'hadron' }), 'typed database name');
      const other = new Client({ connectionString: url });
      await other.connect();
      try {
        await expect(act(SAFE)).rejects.toThrow('other session');
      } finally {
        await other.end();
      }
    };
    await all((s) => markCopy(url, s));
    await markCopy(url, SAFE);
    await all((s) => apply(url, INPUT, p.hash, s));
  });
  it('refuses a live cluster and a wrong name for plan and check too', async () => {
    const live = { ...SAFE, liveClusters: [await cluster()] };
    for (const act of [
      (s: Safety) => plan(url, INPUT, s),
      (s: Safety) => checked(url, INPUT, s, undefined, undefined, null, []),
    ]) {
      await expect(act(live)).rejects.toThrow('list of live clusters');
      await expect(act({ ...SAFE, confirm: 'hadron' })).rejects.toThrow('typed database name');
    }
  });
  it('takes the same input in another order of its fields and names as the same plan', async () => {
    const turned = Object.fromEntries(
      Object.entries(INPUT)
        .map(([k, v]) => [k, Array.isArray(v) ? [...v].reverse() : v])
        .reverse(),
    ) as unknown as KeepInput;
    expect((await plan(url, turned, SAFE)).hash).toBe((await plan(url, INPUT, SAFE)).hash);
  });
  it('refuses a plan that has changed, and a trigger that is off', async () => {
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await untouched(() => apply(url, { ...INPUT, uninstallApps: [] }, p.hash, SAFE), 'plan has changed');
    await sql(url, 'ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'grants.grants_guard');
  });
  it('keeps a personal memory whose Agent goes, as a free-standing one, and drops what would become visible to the team', async () => {
    await sql(
      url,
      `INSERT INTO memories (id, name, urn, class, organization_id, app_id, user_id, user_memory_of_agent_id,
        updated_at) VALUES
      ('pm-lost', 'm', 'client.test:cara-lost', 'personal', 'client', 'a-client', 'cara', 'gone-agent', now()),
        ('am-lost', 'm', 'client.test:session-lost', 'app', 'client', 'a-client', NULL, 'gone-agent', now()),
      ('kh-lost', 'm', 'client.test:cara-notes', 'knowledge', 'client', NULL, NULL, 'gone-agent', now())`,
    );
    expect((await cutDown()).droppedHoldings).toEqual(['client.test:cara-notes', 'client.test:session-lost']);
    expect(
      await sql(
        url,
        `SELECT id, app_id, user_id, user_memory_of_agent_id FROM memories
      WHERE id IN ('pm-lost', 'am-lost', 'kh-lost')`,
      ),
    ).toEqual([{ id: 'pm-lost', app_id: null, user_id: 'cara', user_memory_of_agent_id: null }]);
  });
  it('drops a report whose App key goes and a served prompt whose chat goes', async () => {
    await sql(
      url,
      `INSERT INTO node_content_validation_reports (id, node_id, memory_id, node_rev_seq, validation_task_id,
        validation_task_rev_seq, outcome, author_check,
      reporter_kind, reporter_app_key_id)
      SELECT 'rep-' || k, 'n-k-client', 'k-client', 1, 'n-s-child', 1
        , (enum_range(NULL::"NodeContentValidationOutcome"))[1]
        , (SELECT (enum_range(NULL::"NodeContentValidationAuthorCheck"))[1]), 'APP_KEY', k
        FROM unnest(ARRAY['key-client', 'key-base']) k`,
    );
    await sql(
      url,
      `INSERT INTO served_prompts (id, kind, agent_id, pointer_level, compiled_node_id, served_rev_seq,
        provenance_rev_seq, compiled_content_hash, chat_id, ordinal, provenance, variables)
      SELECT 'sp-' || n, 'CHAT', 'child', 'AGENT', 'n-s-child', 1, 1, 'h', n, 1, '[]', '{}'
        FROM unnest(ARRAY['n-k-client', 'n-k-gone']) n`,
    );
    await cutDown();
    expect(await column('SELECT id AS v FROM node_content_validation_reports')).toEqual(['rep-key-client']);
    expect(await column('SELECT id AS v FROM served_prompts')).toEqual(['sp-n-k-client']);
  });
  it('drops every open confirmation, also of a person who stays, and keeps the mention keys of a message that stays', async () => {
    await sql(
      url,
      `INSERT INTO act_confirmation_requests (id, act, requester_id, terms, expires_at)
        VALUES ('acr', 'ACCOUNT_DELETE', 'cara', '{}', now() + interval '1 hour');
      INSERT INTO channels (id, memory_id, loc, name, chat_root_node_id)
        VALUES ('c1', 'k-client', 'c1', 'C', 'n-k-client'),
        ('c2', 'k-gone', 'c2', 'C', 'n-k-gone');
      INSERT INTO chat_message_mention_keys (channel_id, key, seq, node_id) VALUES ('c1', 't:w', 1, 'n-k-client'),
        ('c1', 't:w', 2, 'n-k-gone'), ('c2', 't:w', 1, 'n-k-gone')`,
    );
    await cutDown();
    expect(await column('SELECT id AS v FROM act_confirmation_requests')).toEqual([]);
    expect(await column(`SELECT channel_id || ' ' || node_id AS v FROM chat_message_mention_keys`)).toEqual([
      'c1 n-k-client',
    ]);
  });
  it('drops the lapsed-host episodes of a kept App, which are not carried to a copy', async () => {
    await sql(
      url,
      `INSERT INTO agent_team_events (id, app_id, type, task_id)
        VALUES ('ev-lapsed', 'a-client', 'task.created', 't-client');
      INSERT INTO host_lapsed_episodes (id, app_id, task_id, host_id, event_id, opened_at)
        VALUES ('hle', 'a-client', 't-client', 'orca1', 'ev-lapsed', now())`,
    );
    await cutDown();
    expect(await column('SELECT id AS v FROM host_lapsed_episodes')).toEqual([]);
    expect(await column('SELECT id AS v FROM agent_team_events')).toEqual(['ev-lapsed']);
  });
  it('drops a snapshot grant to a webhook, because every webhook goes', async () => {
    await sql(
      url,
      `INSERT INTO app_automation_team_snapshot_grants (id, app_id, trigger_kind, trigger_id, granted_by)
        VALUES ('g-sch', 'a-client', 'SCHEDULE', 'sch', 'cara'),
      ('g-hook', 'a-client', 'WEBHOOK', 'wh', 'cara')`,
    );
    await cutDown();
    expect(await column('SELECT id AS v FROM app_automation_team_snapshot_grants')).toEqual(['g-sch']);
  });
  /** The command as a process, with a directory of its own for its files; each spawn starts `tsx`, so use few. */
  it('the command checks its files, and hides the text of a database error', () => {
    const { dir, command, file, good, safe, done } = cli();
    try {
      expect(command(url, 'plan', good).status).toBe(2);
      expect(command(url, 'constructor', good, safe).status).toBe(2);
      expect(command(url, 'plan', join(dir, 'none.json'), safe).stderr).toContain('none.json: cannot be read');
      const bad = command(url, 'plan', file('bad.json', { ...INPUT, keepOrganisations: [] }), safe);
      expect([bad.status, bad.stderr]).toEqual([1, expect.stringContaining('unknown: keepOrganisations')]);
      expect(command(url, 'plan', file('list.json', []), safe).stderr).toContain('not a JSON object');
      expect(
        command(url, 'plan', file('http.json', { ...INPUT, serverUrl: 'http://new.test' }), safe).stderr,
      ).toContain('not an https address');
      writeFileSync(join(dir, 'broken.json'), '{');
      expect(command(url, 'plan', join(dir, 'broken.json'), safe).stderr).toContain('broken.json: not valid JSON');
      // A name under the base that does not exist: pg_hba admits the train's role only to names under it (#8028), and a
      // refusal there is not the missing-database error this checks.
      const failed = command(at(scratchDbName('nosuchdb')), 'plan', good, safe);
      expect([failed.status, failed.stdout, failed.stderr.trim()]).toEqual([
        1,
        '',
        expect.stringMatching(/^failed: \w+ code=3D000$/),
      ]);
      expect(command(url, 'plan', file('proto.json', { ...INPUT, constructor: [] }), safe).stderr).toContain(
        'unknown: constructor',
      );
      for (const read of [good, safe])
        expect(command(url, 'plan', good, safe, read).stderr).toContain('is the input or the safety file');
    } finally {
      done();
    }
  }, CLI_TIMEOUT);
  it('the command runs plan, mark, apply and check', async () => {
    const { dir, command, file, good, safe, done } = cli();
    try {
      expect(JSON.parse(readFileSync(good, 'utf8'))).toEqual(INPUT);
      writeFileSync(join(dir, 'plan.json'), 'old', { mode: 0o644 });
      const planned = command(url, 'plan', good, safe, join(dir, 'plan.json'));
      expect(statSync(join(dir, 'plan.json')).mode & 0o777).toBe(0o600);
      expect([planned.status, planned.stderr]).toEqual([0, '']);
      expect(JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')).alreadyBroken).toEqual({
        'agent_tasks.assigned_by_agent_id > agents': 1,
      });
      const hash = /^plan (\w+)$/m.exec(planned.stdout)![1];
      expect([command(url, 'apply', good, safe, hash)].map((r) => [r.status, r.stderr])).toEqual([
        [1, expect.stringContaining('run mark')],
      ]);
      expect(command(url, 'mark', safe).status).toBe(0);
      const applied = command(url, 'apply', good, safe, hash);
      expect([applied.status, applied.stderr, applied.stdout]).toEqual([
        0,
        '',
        expect.stringContaining('applied, check passed'),
      ]);
      const checked = command(url, 'check', good, safe, join(dir, 'plan.json'));
      expect([checked.status, checked.stdout]).toEqual([0, expect.stringContaining('check passed')]);
      // #7930 item 7: a pass says what it does not prove.
      expect(checked.stdout).toContain('does not prove that no kept row mentions a removed organization');
      expect(applied.stdout).toContain('does not prove that no kept row mentions a removed organization');
      const p = JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8'));
      // #7862: an input from before keepAgents still matches. A plan without `moved` no longer does (#8135 item 2): it
      // has no `movedHash` that matches, and a plan from before keepAgents has none at all.
      const { keepAgents: _none, ...before } = INPUT;
      expect(command(url, 'check', file('before.json', before), safe, join(dir, 'plan.json')).status).toBe(0);
      const sharing = file('sharing.json', { ...INPUT, keepAgents: ['gone.test:agent'] });
      expect(command(url, 'check', sharing, safe).stderr).toContain('keepAgents is set: give check the plan file');
      const without = command(url, 'check', good, safe);
      expect([without.status, without.stdout]).toEqual([1, expect.stringContaining('check FAILED: 1 finding(s)')]);
      // #7929: the scan is told what went by the plan file, says what it looked for, and says when it did not run.
      expect(checked.stdout).toContain(
        'scanned the kept rows for 1 removed id(s), 1 removed URN(s) and 2 removed handle(s)',
      );
      expect(without.stdout).toContain("the scan for a removed organization's values did not run");
      // #8000 item 3: `apply` and `check` both print how long the scan took; item 6: what it leaves out.
      const took =
        /scanned the kept rows for 1 removed id\(s\), 1 removed URN\(s\) and 2 removed handle\(s\) in \d+\.\d s;/;
      expect(checked.stdout).toMatch(took);
      expect(applied.stdout).toMatch(took);
      for (const out of [checked.stdout, applied.stdout]) {
        expect(out).toContain('tables emptied by their rule are not scanned');
        expect(out).toContain('a handle is matched only as the first part of a URN');
      }
      const none = { ids: [], urns: [], handles: [] };
      expect(
        command(url, 'check', good, safe, file('empty.json', { ...p, removed: none, removedHash: removedDigest(none) }))
          .stdout,
      ).toContain('names no removed organization');
      await sql(
        url,
        `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:docs:boot'
          WHERE id = 'child'`,
      );
      const leaked = command(url, 'check', good, safe, join(dir, 'plan.json'));
      expect([leaked.status, leaked.stdout]).toEqual([
        1,
        expect.stringContaining("agents.boot_prompt_urn holds a removed organization's value: 1"),
      ]);
    } finally {
      done();
    }
  }, CLI_TIMEOUT);
  // #8163 item 2: the plan-file refusals, apart from the run of plan, mark, apply and check (each spawn starts `tsx`). Every refusal
  // here is judged by `readPlan` before the database is read, so a plan made in this process and written as a file is enough.
  it('the command refuses a plan file that is for another input or database, was edited, or is older than its checks (#8163)', async () => {
    const { command, file, good, safe, done } = cli();
    try {
      const p = JSON.parse(JSON.stringify(await plan(url, INPUT, SAFE)));
      const refused = (name: string, edit: Record<string, unknown>, input = good) => {
        const run = command(url, 'check', input, safe, file(name, { ...p, ...edit }));
        return { status: run.status, stderr: run.stderr };
      };
      const again = 'make the plan again';
      expect(p.moved).toEqual([]);
      expect(p.movedHash).toBe(movedDigest([]));
      // Not a plan for this input, or for this database, or its links are not counts: each says what is wrong.
      expect(command(url, 'check', file('other.json', { ...INPUT, people: [] }), safe, file('plan.json', p)).stderr).toContain(
        'not a plan for this input',
      );
      expect(refused('elsewhere.json', { identity: { ...p.identity, database: 'elsewhere' } }).stderr).toContain(
        'the plan was made for another database',
      );
      expect(refused('many.json', { alreadyBroken: { x: 'many' } }).stderr).toContain('not a list of counts');
      // One wording for a plan file that must be made again (#8163 item 1), whatever its fault.
      expect(refused('old.json', { identity: undefined }).stderr).toContain(`has no database identity: ${again}`);
      expect(refused('unrenamed.json', { moved: undefined }).stderr).toContain(`moved is not a list of renames: ${again}`);
      expect(refused('none.json', { removed: undefined }).stderr).toContain(
        `removed is not a list of ids, URNs and handles: ${again}`,
      );
      expect(refused('nohash.json', { removedHash: undefined }).stderr).toContain(`the plan has no removedHash: ${again}`);
      expect(refused('noMovedHash.json', { movedHash: undefined }).stderr).toContain(`the plan has no movedHash: ${again}`);
      // #8000 item 2: a plan file whose `removed` was edited is refused (a term dropped, an id added, all emptied).
      const edited = `removed was edited: ${again}`;
      const none = { ids: [], urns: [], handles: [] };
      expect(refused('dropped.json', { removed: { ...p.removed, handles: p.removed.handles.slice(1) } }).stderr).toContain(edited);
      expect(refused('added.json', { removed: { ...p.removed, ids: [...p.removed.ids, 'extra'] } }).stderr).toContain(edited);
      expect(refused('rehash.json', { removed: none }).stderr).toContain(edited);
      // #8135 item 2 (F10): the same for `moved`.
      const lostRename = { moved: [{ kind: 'agent', old: 'gone.test:agent', new: 'client.test:agent' }] };
      expect(refused('movedEdited.json', lostRename).stderr).toContain(`moved was edited: ${again}`);
      expect(refused('movedOldHash.json', { ...lostRename, movedHash: p.movedHash }).stderr).toContain(`moved was edited: ${again}`);
      // The stated limit: whoever rewrites `moved` and writes its hash too gets past this guard (no tamper guard). The run
      // must have started and reached the check (a crash before `readPlan` would also lack the refusal): a finding, exit 1.
      const rehashed = refused('movedRehashed.json', { ...lostRename, movedHash: movedDigest(lostRename.moved as Moved[]) });
      expect(rehashed.stderr).not.toContain('moved was edited');
      expect(rehashed.status).not.toBe(2);
      // A plan that names no rename does not fit an input that keeps an Agent of a removed organization (#7862).
      const sharing = file('sharing.json', { ...INPUT, keepAgents: ['gone.test:agent'] });
      expect(
        refused('unrenamed2.json', { input: inputDigest({ ...INPUT, keepAgents: ['gone.test:agent'] }), moved: undefined }, sharing)
          .stderr,
      ).toContain(`moved is not a list of renames: ${again}`);
    } finally {
      done();
    }
  }, CLI_TIMEOUT);
  it('plan names a CHECK that a cleared link would break', async () => {
    await sql(
      url,
      `ALTER TABLE agents DISABLE TRIGGER USER; UPDATE agents
        SET boot_prompt_node_id = 'n-k-gone', boot_prompt_urn = 'x'
        WHERE id = 'child'; ALTER TABLE agents ENABLE TRIGGER USER`,
    );
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow(
      'agents: 1 row(s) would break chk_agents_boot_prompt_pointer_pair',
    );
  });
  // #8028: SET ROLE pg_signal_backend needs membership of it, which a superuser has and the merge train's role does not
  // (it could end other roles' sessions anywhere on the cluster); skips, visibly, there and runs in hosted CI.
  it.skipIf(!caps.superuser)('sees a session of another role without being superuser, and runs once per mark', async () => {
    const [other, c] = [new Client({ connectionString: url }), new Client({ connectionString: url })];
    await Promise.all([other.connect(), c.connect()]);
    try {
      await c.query('SET ROLE pg_signal_backend');
      await expect(refuseOtherSessions(c)).rejects.toThrow('1 other session');
    } finally {
      await Promise.all([other.end(), c.end()]);
    }
    await cutDown();
    await expect(apply(url, INPUT, (await plan(url, INPUT, SAFE)).hash, SAFE)).rejects.toThrow('run mark');
  });
  it('sees a row that was committed while it waited for the locks', async () => {
    const other = new Client({ connectionString: url });
    const c = new Client({ connectionString: url });
    await Promise.all([other.connect(), c.connect()]);
    try {
      await other.query('BEGIN');
      await other.query(
        `INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes)
          VALUES ('late', 'cara', 'z', 'p', '{}')`,
      );
      const pid = Number((await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
      const locked = beginLocked(c);
      // An early rejection must not be unhandled; `await locked` below still throws it.
      void locked.catch(() => undefined);
      try {
        const waiting = () => column(`SELECT count(*)::text AS v FROM pg_locks WHERE NOT granted AND pid = ${pid}`);
        await vi.waitFor(async () => expect(await waiting()).toEqual(['1']), { timeout: 8_000, interval: 20 });
      } catch (e) {
        // Free the lock and settle the call, or it rejects with nobody listening once the clients end.
        await other.query('ROLLBACK').catch(() => undefined);
        await locked.catch(() => undefined);
        throw e;
      }
      await other.query('COMMIT');
      await locked;
      expect((await c.query(`SELECT id FROM user_api_keys WHERE id = 'late'`)).rowCount).toBe(1);
    } finally {
      await Promise.all([other.end(), c.end()]);
    }
  });
  it('clears a personal column nobody thought of, and refuses one that cannot be empty', async () => {
    await sql(url, `ALTER TABLE users ADD COLUMN phone text`);
    await sql(url, `UPDATE users SET phone = '555', linked_at = now(), max_referrals = 3`);
    await cutDown();
    expect(await sql(url, `SELECT phone, linked_at, max_referrals FROM users WHERE id = 'staff'`)).toEqual([
      { phone: null, linked_at: null, max_referrals: null },
    ]);
    await sql(url, `UPDATE users SET phone = '555' WHERE id = 'staff'`);
    expect((await checked(url, INPUT, SAFE, undefined, undefined, null, [])).join()).toContain('personal data');
    await sql(url, `ALTER TABLE users ADD COLUMN badge text NOT NULL DEFAULT 'x'`);
    await expect(checked(url, INPUT, SAFE, undefined, undefined, null, [])).rejects.toThrow('users.badge');
  });
  it('plan refuses a database with two server rows', async () => {
    await sql(url, `INSERT INTO hadron_server (id, url) VALUES ('srv2', 'https://second.test')`);
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('one hadron_server row, found 2');
  });
  it('is not stopped by a time limit on the database', async () => {
    await sql(
      url,
      `CREATE FUNCTION slow() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN true; END $$;
      ALTER TABLE memory_node_totals ADD CONSTRAINT slow CHECK (memory_id <> 'k-client'
        OR slow()) NOT VALID; ALTER DATABASE ${NAME} SET statement_timeout = '1s'`,
    );
    await cutDown();
  });
  // #7930 item 1: PostgreSQL 17 added transaction_timeout, which statement_timeout = 0 does not lift.
  it('is not stopped by a transaction time limit on the database either (PostgreSQL 17 and later)', async () => {
    if (!hasTransactionTimeout((await column(`SELECT current_setting('server_version_num') AS v`))[0])) return;
    await sql(
      url,
      `CREATE FUNCTION slow() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN true; END $$;
      ALTER TABLE memory_node_totals ADD CONSTRAINT slow CHECK (memory_id <> 'k-client'
        OR slow()) NOT VALID; ALTER DATABASE ${NAME} SET transaction_timeout = '1s'`,
    );
    await cutDown();
  });
  // #7930 item 2: a plan file names the database it was made for.
  it('check refuses a plan made for another database, and keeps a plan of this one working', async () => {
    const p = await plan(url, INPUT, SAFE);
    expect(p.identity).toEqual(
      (
        await sql(
          url,
          `SELECT current_database() AS database, (SELECT oid::text FROM pg_database
            WHERE datname = current_database()) AS oid, (SELECT system_identifier::text
      FROM pg_control_system()) AS cluster`,
        )
      )[0],
    );
    await markCopy(url, SAFE);
    await apply(url, INPUT, p.hash, SAFE);
    expect(await checked(url, INPUT, SAFE, p.alreadyBroken, p.identity, null, [])).toEqual([]);
    for (const other of [
      { ...p.identity, database: 'elsewhere' },
      { ...p.identity, oid: '1' },
      { ...p.identity, cluster: '2222222222222222222' },
    ]) {
      await expect(checked(url, INPUT, SAFE, p.alreadyBroken, other, null, [])).rejects.toThrow(
        'the plan was made for another database',
      );
    }
  });
  // #7930 item 3: the keep set of every table is in the hash, not its size only.
  it('the plan hash changes when a keep set changes and its size does not', async () => {
    await sql(url, `UPDATE app_keys SET label = 'same', key_preview = 'same' WHERE id IN ('key-client', 'key-gone')`);
    const before = await plan(url, INPUT, SAFE);
    await sql(
      url,
      `UPDATE app_keys SET app_id = CASE id WHEN 'key-client' THEN 'a-gone' ELSE 'a-client' END
        WHERE id IN ('key-client', 'key-gone')`,
    );
    const after = await plan(url, INPUT, SAFE);
    expect(after.tables.app_keys).toEqual(before.tables.app_keys);
    expect(after.hash).not.toBe(before.hash);
  });
  // #7930 item 4: a row that goes is not rewritten first. A CHECK that refuses the rewrite of a row of the third
  // organization shows it.
  it('does not rewrite a row of the third organization before it deletes it', async () => {
    await sql(
      url,
      `INSERT INTO passkey_credentials (id, owner_id, credential_id, public_key, algorithm, user_handle,
        enrollment_rp_id, label)
      VALUES ('pk-eve', 'eve', '\\x01', '\\x02', -7, decode(repeat('01', 32), 'hex'), 'rp', 'l'),
      ('pk-cara', 'cara', '\\x04', '\\x05', -7, decode(repeat('02', 32), 'hex'), 'rp', 'l');
      INSERT INTO ai_service_configs (id, name, organization_id, provider, model, api_key_encrypted)
        VALUES ('ai-gone', 'default', 'gone', 'x', 'y', 'cipher');
      INSERT INTO agent_schedules (id, organization_id, app_id, name, cron, timezone, entry_node_urn, enabled)
        VALUES ('sch-gone', 'gone', 'a-gone', 'S', '* * * * *', 'UTC', 'x', true);
      ALTER TABLE passkey_credentials ADD CONSTRAINT untouched CHECK (revoked_at IS NULL OR owner_id <> 'eve');
      ALTER TABLE organizations ADD CONSTRAINT untouched CHECK (id <> 'gone' OR github_installation_id IS NOT NULL);
      ALTER TABLE ai_service_configs ADD CONSTRAINT untouched CHECK (organization_id <> 'gone'
        OR api_key_encrypted IS NOT NULL);
      ALTER TABLE agent_schedules ADD CONSTRAINT untouched CHECK (organization_id <> 'gone' OR enabled);
      ALTER TABLE app_runs ADD CONSTRAINT untouched CHECK (organization_id <> 'gone' OR status = 'PENDING')`,
    );
    await cutDown();
    expect(await column(`SELECT id AS v FROM passkey_credentials`)).toEqual([]); // no kept signature names either
    expect(await column(`SELECT status AS v FROM app_runs`)).toEqual(['CANCELLED']);
  });
  // #7930 item 5: the address is judged in the tool, not in its command alone.
  it('refuses a server address that is not https in plan, apply and check, whoever calls', async () => {
    const http = { ...INPUT, serverUrl: 'http://new.test' };
    await expect(plan(url, http, SAFE)).rejects.toThrow('serverUrl is not an https address');
    await expect(apply(url, http, 'x', SAFE)).rejects.toThrow('serverUrl is not an https address');
    await expect(checked(url, http, SAFE, undefined, undefined, null, [])).rejects.toThrow(
      'serverUrl is not an https address',
    );
    await expect(plan(url, { ...INPUT, serverUrl: 'not a url' }, SAFE)).rejects.toThrow(
      'serverUrl is not an https address',
    );
  });
  // #7930 item 6: a backend that ends between two statements is an error of the run, not the end of the process.
  it('turns a connection that ends while it is idle into the error of the run', async () => {
    const run = connected(url, async (c) => {
      const pid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await sql(url, 'SELECT pg_terminate_backend($1)', [pid]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await c.query('SELECT 1');
    });
    await expect(run).rejects.toMatchObject({ code: '57P01' });
  });
  it('refuses a second mark, a table without a rule, and a server organization that goes', async () => {
    await markCopy(url, SAFE);
    await expect(markCopy(url, SAFE)).rejects.toThrow('marker already');
    await expect(plan(url, { ...INPUT, serverOrganization: 'gone.test' }, SAFE)).rejects.toThrow('serverOrganization');
    await sql(url, 'CREATE TABLE brand_new (id text PRIMARY KEY)');
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('no rule for [brand_new]');
    await sql(url, 'DROP TABLE brand_new; ALTER TABLE rate_limit_policies ADD COLUMN organization_id text');
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow('name a tenant: rate_limit_policies.organization_id');
    await sql(
      url,
      'ALTER TABLE rate_limit_policies DROP COLUMN organization_id; ' +
        'ALTER TABLE node_edge_marks ADD COLUMN audience_app_id text; ' +
        'ALTER TABLE sessions ADD COLUMN only_memory_id text',
    );
    await expect(plan(url, INPUT, SAFE)).rejects.toThrow(
      'nobody has decided that it does not: node_edge_marks.audience_app_id, sessions.only_memory_id',
    );
  });
  it('rolls everything back, triggers included, when the work fails half way', async () => {
    // The totals are written after every delete.
    await sql(url, `ALTER TABLE memory_node_totals ADD CONSTRAINT stays_as_it_is CHECK (live_nodes < 0) NOT VALID`);
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await untouched(() => apply(url, INPUT, p.hash, SAFE), 'stays_as_it_is');
    expect(
      await column(`SELECT count(*)::text AS v FROM pg_trigger WHERE tgenabled <> 'O' AND NOT tgisinternal`),
    ).toEqual(['0']);
  });
  it('the check finds a person the wipe forgot, whatever their account looks like, and a named person who is missing', async () => {
    await cutDown();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    expect(await checked(url, INPUT, SAFE, broken, undefined, null, [])).toEqual([]);
    await sql(url, `INSERT INTO users (id, handle, email, updated_at) VALUES ('eve', 'eve', 'eve@x.test', now())`);
    expect(await checked(url, INPUT, SAFE, broken, undefined, null, [])).toEqual([
      'people who are not to be kept and still have personal data: 1',
    ]);
    await sql(url, `DELETE FROM users WHERE id = 'eve'; UPDATE users SET handle = 'renamed' WHERE id = 'owner'`);
    expect((await checked(url, INPUT, SAFE, broken, undefined, null, [])).join()).toContain(
      'named people who are missing: 1',
    );
  });
  it('the check finds what a wipe must not leave', async () => {
    await cutDown();
    await sql(
      url,
      `INSERT INTO user_api_keys (id, user_id, key_hash, key_preview, oauth_scopes)
        VALUES ('late', 'cara', 'z', 'p', '{}')`,
    );
    await sql(url, `UPDATE agents SET system_memory_id = 'nowhere' WHERE id = 'child'`);
    await sql(url, 'ALTER TABLE nodes DISABLE TRIGGER node_content_change');
    await sql(
      url,
      `UPDATE memories SET read_branch = 'main'
        WHERE id = 'k-client'; UPDATE ai_service_configs SET api_key_preview = 'p'; UPDATE hadron_server
          SET url = 'https://old.test'`,
    );
    const found = (await checked(url, INPUT, SAFE, undefined, undefined, null, [])).join('\n');
    for (const f of [
      'agent_tasks.assigned_by_agent_id > agents names a missing row: 1, before the wipe 0',
      'rows in user_api_keys',
      'system memory is missing',
      'nodes.node_content_change',
      'bound to a repository',
      'AI keys',
      'another address',
    ])
      expect(found).toContain(f);
  });
});

describe('keep-organizations: every table', () => {
  /**
   * One row per side in every table, made from the catalog: each reference names the row of its own side. CHECK
   * constraints are dropped and triggers are off while filling, so this proves the rules, the order of the deletes and
   * the foreign keys, not the CHECKs.
   */
  async function fillEveryTable(): Promise<string[]> {
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      const cat = await readCatalog(c);
      for (const r of (
        await c.query(`SELECT conrelid::regclass AS t, conname FROM pg_constraint WHERE contype = 'c'
        AND connamespace = 'public'::regnamespace`)
      ).rows)
        await c.query(`ALTER TABLE ${r.t} DROP CONSTRAINT "${r.conname}"`);
      for (const t of cat.tables) await c.query(`ALTER TABLE "${t}" DISABLE TRIGGER USER`);
      await c.query(`TRUNCATE ${cat.tables.map((t) => `"${t}"`).join(', ')}`);
      await c.query('BEGIN');
      // Foreign keys are checked by the wipe itself; here they only dictate an order the circles do not have.
      await c.query('SET LOCAL session_replication_role = replica');
      const columns = (
        await c.query(
          `SELECT c.relname AS t, a.attname AS col, format_type(a.atttypid, NULL) AS ty,
            y.typtype AS kind, a.attnotnull AS nn, a.attgenerated <> ''
            OR a.attidentity <> '' AS made
           FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
             JOIN pg_type y ON y.oid = a.atttypid
          WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname <> '${MARKER}'
            ORDER BY 1, a.attnum`,
        )
      ).rows;
      const sides = ['keep', 'gone'];
      for (const t of cat.tables) {
        for (const side of sides) {
          if (t === 'hadron_server' && side === 'gone') continue;
          const n = side === 'keep' ? 1 : 2;
          const idOf = (table: string) =>
            columns.find((x) => x.t === table && x.col === (cat.key.get(table) ?? 'id'))?.ty === 'text'
              ? `'${table}-${table === 'hadron_server' ? 'keep' : side}'`
              : `${n}`;
          const cols: string[] = [];
          const values: string[] = [];
          for (const x of columns.filter((y) => y.t === t && !y.made)) {
            const ref = cat.refs.find((r) => r.table === t && r.column === x.col);
            let v: string | null;
            if (cat.key.get(t) === x.col && !ref) v = idOf(t);
            else if (ref && ref.target !== t) v = ref.array ? `ARRAY[${idOf(ref.target)}]` : idOf(ref.target);
            else if (x.col === 'urn' || x.col === 'handle' || x.col === 'name') v = `'${t}-${side}'`;
            else if (t === 'urn_aliases' && x.col === 'entity_id') v = `'memories-${side}'`;
            else if (t === 'usage_activity_cells' && x.col === 'scope_id') v = `'apps-${side}'`;
            else if (!x.nn) v = null;
            else if (x.ty === 'text') v = `'${side}'`;
            else if (x.ty.endsWith('[]')) v = `'{}'`;
            else if (x.kind === 'e')
              v = t === 'urn_aliases' && x.col === 'entity_type' ? `'MEMORY'` : `(enum_range(NULL::${x.ty}))[1]`;
            else if (/^timestamp|^date/.test(x.ty)) v = 'now()';
            else if (x.ty === 'boolean') v = 'false';
            else if (x.ty === 'jsonb') v = `'{}'`;
            else if (x.ty === 'bytea') v = `'\\x0${n}'`;
            else if (x.ty === 'xid8') v = `'${n}'`;
            else v = `${n}`;
            if (v === null) continue;
            cols.push(`"${x.col}"`);
            values.push(v);
          }
          await c.query(`INSERT INTO "${t}" (${cols}) VALUES (${values})`).catch((e: Error) => {
            throw new Error(`${t}: ${e.message}`);
          });
        }
      }
      await c.query('COMMIT');
      for (const t of cat.tables) await c.query(`ALTER TABLE "${t}" ENABLE TRIGGER USER`);
      return cat.tables;
    } finally {
      await c.end();
    }
  }

  it('keeps exactly the row of the kept side, or none, and leaves no broken link', async () => {
    const tables = await fillEveryTable();
    const input: KeepInput = {
      keepOrganizations: ['organizations-keep'],
      fullPeopleOf: ['organizations-keep'],
      people: [],
      admins: ['users-keep'],
      removeApps: [],
      uninstallApps: [],
      keepCredentialsOfApps: ['apps-keep'],
      keepAgents: [],
      serverOrganization: 'organizations-keep',
      serverUrl: 'https://new.test',
    };
    const p = await plan(url, input, SAFE);
    // Taken from the rules, so this proves the engine. Whether a rule is right is for the rehearsal above.
    const expected = Object.fromEntries(
      tables.map((t) => [t, RULES[t] === 'none' ? 0 : t === 'hadron_server' ? 1 : RULES[t] === 'all' ? 2 : 1]),
    );
    // The shared tables keep both rows, and one of them names the other side's person: an empty account.
    expected.users = 2;
    expect(Object.fromEntries(Object.entries(p.tables).map(([t, n]) => [t, n.keep]))).toEqual(expected);
    await markCopy(url, SAFE);
    await apply(url, input, p.hash, SAFE);
    expect(await checked(url, input, SAFE, undefined, undefined, null, [])).toEqual([]);
    expect(await column('SELECT handle AS v FROM users ORDER BY 1')).toEqual(['removed-users-gone', 'users-keep']);
    for (const t of ['organizations', 'apps', 'agents', 'memories', 'nodes', 'workers', 'agent_tasks'])
      expect(await column(`SELECT id AS v FROM ${t}`), t).toEqual([`${t}-keep`]);
  });
});

describe('keep-organizations: a removed organization in a kept row (#7929)', () => {
  // Each seed is a value of the removed organization (`gone.test`, id `gone`) in a column of a kept row that no
  // reference rule reads.
  const LEAKS: Array<[string, string]> = [
    [
      'agents.boot_prompt_urn',
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:docs:boot'
        WHERE id = 'child'`,
    ],
    ['agent_schedules.entry_node_urn', `UPDATE agent_schedules SET entry_node_urn = 'hrn:node:gone.test:docs:entry'`],
    ['agents.surfaces', `UPDATE agents SET surfaces = ARRAY['web', 'hrn:mem:gone.test:docs'] WHERE id = 'child'`],
    [
      'agents.chat_turn_limits',
      `UPDATE agents SET chat_turn_limits = '{"from": {"memory": "gone.test:docs"}}'::jsonb WHERE id = 'child'`,
    ],
    ['sessions.outcome_ref', `UPDATE sessions SET outcome_ref = 'gone' WHERE id = 'ses-client'`],
  ];
  const cut = async () => {
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    await apply(url, INPUT, p.hash, SAFE);
    return p;
  };

  it('the plan names what goes, and its output does not print the values', async () => {
    const p = await plan(url, INPUT, SAFE);
    expect(p.removed).toEqual({ ids: ['gone'], urns: ['gone.test'], handles: ['eve', 'staff'] });
    expect(JSON.stringify({ ...p, removed: undefined })).not.toContain('gone.test');
  });

  it('the check reports each column that holds a removed value, as table.column and a count, and no value', async () => {
    const p = await cut();
    expect(
      await checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).toEqual([]);
    for (const [, seed] of LEAKS) await sql(url, seed);
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    const found = await checked(url, INPUT, SAFE, broken, undefined, p.removed, []);
    for (const [col] of LEAKS) expect(found, col).toContain(`${col} holds a removed organization's value: 1`);
    expect(found).toHaveLength(LEAKS.length);
    expect(found.join('\n')).not.toMatch(/gone/);
  });

  it('an id is read as a whole value: a JSON string or a list element equal to it, not a longer value that contains it', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(
      url,
      `UPDATE agents SET chat_turn_limits = '{"org": "gone"}'::jsonb, surfaces = ARRAY['gone'] WHERE id = 'child'`,
    );
    const found = await checked(url, INPUT, SAFE, broken, undefined, p.removed, []);
    expect([...found].sort()).toEqual([
      `agents.chat_turn_limits holds a removed organization's value: 1`,
      `agents.surfaces holds a removed organization's value: 1`,
    ]);
    await sql(
      url,
      `UPDATE agents SET chat_turn_limits = '{"org": "going"}'::jsonb, surfaces = ARRAY['gone-agent', 'ungone']
        WHERE id = 'child'`,
    );
    expect(await checked(url, INPUT, SAFE, broken, undefined, p.removed, [])).toEqual([]);
  });

  it('a kept organization in the same columns is not reported', async () => {
    const p = await cut();
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:client.test:docs:boot'
        , surfaces = ARRAY['hrn:mem:base.test:docs']
        , chat_turn_limits = '{"m": "client.test"}'::jsonb WHERE id = 'child';
      UPDATE agent_schedules SET entry_node_urn = 'hrn:node:base.test:docs:entry'; UPDATE sessions
        SET outcome_ref = 'client' WHERE id = 'ses-client'`,
    );
    expect(
      await checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).toEqual([]);
  });

  it('a column on the allow-list is not reported', async () => {
    const p = await cut();
    await sql(url, LEAKS[0][1]);
    const allowed = { ...INPUT, allowReferences: ['agents.boot_prompt_urn:1'] };
    expect(
      await checked(url, allowed, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).toEqual(['agents.boot_prompt_urn accepted: 1']);
  });

  it('an allowance larger than the hits is shown, and an equal one is not (#8000 item 5)', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(url, LEAKS[0][1]);
    const input = (allow: string) => ({ ...INPUT, allowReferences: [allow] });
    expect(await checked(url, input('agents.boot_prompt_urn:3'), SAFE, broken, undefined, p.removed, [])).toEqual([
      'agents.boot_prompt_urn accepted: 1 of 3 allowed',
    ]);
    expect(await checked(url, input('agents.boot_prompt_urn:1'), SAFE, broken, undefined, p.removed, [])).toEqual([
      'agents.boot_prompt_urn accepted: 1',
    ]);
  });

  it('an allowance with no hit is shown and does not fail (#8132 item 1)', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    const found = await check(
      url,
      { ...INPUT, allowReferences: ['agents.boot_prompt_urn:2'] },
      SAFE,
      broken,
      undefined,
      p.removed,
      [],
    );
    expect(found).toEqual([{ line: 'agents.boot_prompt_urn accepted: 0 of 2 allowed', failing: false }]);
    expect(failures(found)).toEqual([]);
  });

  it('a finding carries whether it fails, whatever its words end in (#8000 item 4)', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(url, LEAKS[0][1]);
    const input = (allow: string) => ({ ...INPUT, allowReferences: [allow] });
    expect(await check(url, input('agents.boot_prompt_urn:3'), SAFE, broken, undefined, p.removed, [])).toEqual([
      { line: 'agents.boot_prompt_urn accepted: 1 of 3 allowed', failing: false },
    ]);
    expect(await check(url, INPUT, SAFE, broken, undefined, p.removed, [])).toEqual([
      { line: `agents.boot_prompt_urn holds a removed organization's value: 1`, failing: true },
    ]);
    // What counts is the flag: a failing line that ends in ` accepted: 3` still fails (a name cannot hide a hit), an
    // accepted one does not.
    const found: Finding[] = [
      { line: 'x accepted: 3', failing: true },
      { line: 'y accepted: 1 of 3 allowed', failing: false },
      { line: 'z accepted: 1', failing: false },
    ];
    expect(failures(found)).toEqual(['x accepted: 3']);
  });

  it('removed has no default: leaving it out does not compile; null is no plan; a scan reports its time', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(url, LEAKS[0][1]);
    const skipped: ScanTiming = {};
    expect(await check(url, INPUT, SAFE, broken, undefined, null, [], skipped)).toEqual([]);
    expect(skipped.seconds).toBeUndefined();
    const ran: ScanTiming = {};
    expect((await check(url, INPUT, SAFE, broken, undefined, p.removed, [], ran)).map((f) => f.line)).toEqual([
      `agents.boot_prompt_urn holds a removed organization's value: 1`,
    ]);
    expect(ran.seconds).toBeGreaterThanOrEqual(0);
    // Neither tsconfig reads a test file under scripts/, so the omission is compiled here, with the compiler, where
    // `@ts-expect-error` is enforced: a default on `removed` turns each directive into TS2578 (unused) and fails this.
    // #8132 item 2: the paths come from this file (ROOT), not from where vitest was started.
    const virtual = join(ROOT, 'scripts/db/keep-organizations/removedRequired8000.snippet.ts');
    const snippet = [
      "import { check, findings } from './apply.js';",
      'declare const u: string; declare const i: never; declare const s: never; declare const c: never;',
      'declare const k: never;',
      'export const withNull = () => check(u, i, s, undefined, undefined, null, []);',
      '// @ts-expect-error removed has no default (#8000 item 1)',
      'export const omitted = () => check(u, i, s, undefined, undefined);',
      '// @ts-expect-error removed has no default (#8000 item 1)',
      'export const omittedFindings = () => findings(c, k, i);',
      '// @ts-expect-error renamed has no default (#7862, #8135 item 1)',
      'export const omittedRenamed = () => check(u, i, s, undefined, undefined, null);',
      '// @ts-expect-error renamed has no default (#7862, #8135 item 1)',
      'export const omittedRenamedFindings = () => findings(c, k, i, null);',
    ].join('\n');
    const config = ts.readConfigFile(join(ROOT, 'tsconfig.scripts.json'), ts.sys.readFile).config;
    const options = ts.parseJsonConfigFileContent(config, ts.sys, ROOT).options;
    const host = ts.createCompilerHost({ ...options, noEmit: true });
    const { getSourceFile, fileExists, readFile } = host;
    host.fileExists = (f) => f === virtual || fileExists.call(host, f);
    host.readFile = (f) => (f === virtual ? snippet : readFile.call(host, f));
    host.getSourceFile = (f, lang, ...rest) =>
      f === virtual ? ts.createSourceFile(f, snippet, lang) : getSourceFile.call(host, f, lang, ...rest);
    const program = ts.createProgram([virtual], { ...options, noEmit: true, skipLibCheck: true }, host);
    const mine = ts.getPreEmitDiagnostics(program).filter((d) => d.file?.fileName === virtual);
    expect(mine.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '))).toEqual([]);
  }, 180_000);

  it('a former URN of an organization that goes is scanned for, also when the alias row names an organization that is already gone', async () => {
    await sql(
      url,
      `INSERT INTO urn_aliases (id, urn, entity_type, entity_id, reason)
        VALUES ('al-org', 'old-gone.test', 'ORGANIZATION', 'gone', 'RENAME')
          , ('al-ghost', 'ghost.test', 'ORGANIZATION', 'no-longer-there', 'RENAME')`,
    );
    const p = await cut();
    expect(p.removed.urns).toEqual(['gone.test', 'ghost.test', 'old-gone.test'].sort());
    await sql(url, `UPDATE agents SET surfaces = ARRAY['hrn:mem:old-gone.test:docs'] WHERE id = 'child'`);
    expect(
      await checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).toEqual([`agents.surfaces holds a removed organization's value: 1`]);
  });

  it('an accepted count lets that many hits pass and fails one more, and a column the scan does not read is refused', async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(url, LEAKS[0][1]);
    const input = (...allow: string[]) => ({ ...INPUT, allowReferences: allow });
    expect(await checked(url, input('agents.boot_prompt_urn:1'), SAFE, broken, undefined, p.removed, [])).toEqual([
      'agents.boot_prompt_urn accepted: 1',
    ]);
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:x' WHERE id = 'mid'`,
    );
    expect(await checked(url, input('agents.boot_prompt_urn:1'), SAFE, broken, undefined, p.removed, [])).toEqual([
      `agents.boot_prompt_urn holds a removed organization's value: 2, 1 accepted`,
    ]);
    await expect(checked(url, input('agents.no_such_column:1'), SAFE, broken, undefined, p.removed, [])).rejects.toThrow(
      'the scan does not read: agents.no_such_column',
    );
    await expect(checked(url, input('agents.boot_prompt_urn'), SAFE, broken, undefined, p.removed, [])).rejects.toThrow(
      'is not table.column:count',
    );
  });

  it("a removed person's handle is read as the first part of a URN, in a text, a list and a JSON string, and not as a bare value or inside a longer name", async () => {
    const p = await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:staff:mem:boot'
        , surfaces = ARRAY['eve:docs'], chat_turn_limits = '{"m": "hrn:mem:eve:docs"}'::jsonb WHERE id = 'child'`,
    );
    expect([...(await checked(url, INPUT, SAFE, broken, undefined, p.removed, []))].sort()).toEqual([
      `agents.boot_prompt_urn holds a removed organization's value: 1`,
      `agents.chat_turn_limits holds a removed organization's value: 1`,
      `agents.surfaces holds a removed organization's value: 1`,
    ]);
    await sql(
      url,
      `UPDATE agents SET boot_prompt_urn = 'hrn:node:staffing:mem:boot', surfaces = ARRAY['eve', 'steve:docs']
        , chat_turn_limits = '{"m": "eve"}'::jsonb WHERE id = 'child'`,
    );
    expect(await checked(url, INPUT, SAFE, broken, undefined, p.removed, [])).toEqual([]);
  });

  it('a column of a text-like type the scan does not read is refused, not skipped', async () => {
    const p = await cut();
    await sql(url, `ALTER TABLE agents ADD COLUMN stray_label name`);
    await expect(
      checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).rejects.toThrow('does not read these columns: agents.stray_label');
    // A JSON array is not read either: the list branch compares text, and a jsonb element would be a SQL error, not a
    // refusal.
    await sql(url, `ALTER TABLE agents DROP COLUMN stray_label; ALTER TABLE agents ADD COLUMN stray_docs jsonb[]`);
    await expect(
      checked(url, INPUT, SAFE, { 'agent_tasks.assigned_by_agent_id > agents': 1 }, undefined, p.removed, []),
    ).rejects.toThrow('does not read these columns: agents.stray_docs');
  });

  it('apply passes a copy whose only hit the operator has accepted by count, and refuses it once the count is exceeded', async () => {
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:docs:boot'
        WHERE id = 'child'`,
    );
    const input = { ...INPUT, allowReferences: ['agents.boot_prompt_urn:1'] };
    const p = await plan(url, input, SAFE);
    await markCopy(url, SAFE);
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-root', boot_prompt_urn = 'hrn:node:gone.test:x' WHERE id = 'root'`,
    );
    await expect(apply(url, input, p.hash, SAFE)).rejects.toThrow(
      /boot_prompt_urn holds a removed organization's value: 2, 1 accepted/,
    );
    await sql(url, `UPDATE agents SET boot_prompt_node_id = NULL, boot_prompt_urn = NULL WHERE id = 'root'`);
    await expect(apply(url, input, p.hash, SAFE)).resolves.toMatchObject({ hash: p.hash });
  });

  it('a refused apply names every column over its allowance, and the next round passes on those counts (#8349)', async () => {
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:docs:boot'
        , surfaces = ARRAY['web', 'hrn:mem:gone.test:docs'] WHERE id = 'child'`,
    );
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    // Round one: one refusal, both columns, each with its count; nothing is changed.
    const refused = await apply(url, INPUT, p.hash, SAFE).then(
      () => '',
      (e: Error) => e.message,
    );
    expect(refused).toContain('nothing was changed');
    expect(refused).toContain("agents.boot_prompt_urn holds a removed organization's value: 1");
    expect(refused).toContain("agents.surfaces holds a removed organization's value: 1");
    // Round two, same database and input, the counts carried into allowReferences: it passes.
    const input = { ...INPUT, allowReferences: ['agents.boot_prompt_urn:1', 'agents.surfaces:1'] };
    const again = await plan(url, input, SAFE);
    await expect(apply(url, input, again.hash, SAFE)).resolves.toMatchObject({ hash: again.hash });
  });

  it('a handle is matched literally: a dot is not a wildcard, and a bracket does not break the scan', async () => {
    await cut();
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    await sql(url, `UPDATE agents SET surfaces = ARRAY['eve:docs'] WHERE id = 'child'`);
    expect(
      await checked(url, INPUT, SAFE, broken, undefined, { ids: [], urns: [], handles: ['e.e', 'a(b', 'c[d'] }, []),
    ).toEqual([]);
    await sql(url, `UPDATE agents SET surfaces = ARRAY['e.e:docs'] WHERE id = 'child'`);
    expect(
      await checked(url, INPUT, SAFE, broken, undefined, { ids: [], urns: [], handles: ['e.e', 'a(b', 'c[d'] }, []),
    ).toEqual([`agents.surfaces holds a removed organization's value: 1`]);
  });

  it('a plan that names only handles still scans', async () => {
    await cut();
    await sql(url, `UPDATE agents SET surfaces = ARRAY['eve:docs'] WHERE id = 'child'`);
    expect(
      await checked(
        url,
        INPUT,
        SAFE,
        { 'agent_tasks.assigned_by_agent_id > agents': 1 },
        undefined,
        { ids: [], urns: [], handles: ['eve'] },
        [],
      ),
    ).toEqual([`agents.surfaces holds a removed organization's value: 1`]);
  });

  it('a malformed allow-list entry is refused by plan, apply and check, also when the scan has nothing to look for', async () => {
    const bad = { ...INPUT, allowReferences: ['agents.boot_prompt_urn'] };
    await expect(plan(url, bad, SAFE)).rejects.toThrow('is not table.column:count');
    await expect(checked(url, bad, SAFE, undefined, undefined, null, [])).rejects.toThrow('is not table.column:count');
  });

  it('apply refuses a copy where such a value stays, and changes nothing', async () => {
    // The value sits in a kept row, in a column no rule clears: a leak the wipe itself cannot see.
    await sql(
      url,
      `UPDATE agents SET boot_prompt_node_id = 'n-s-child', boot_prompt_urn = 'hrn:node:gone.test:docs:boot'
        WHERE id = 'child'`,
    );
    const p = await plan(url, INPUT, SAFE);
    await markCopy(url, SAFE);
    const before = await fingerprint();
    await expect(apply(url, INPUT, p.hash, SAFE)).rejects.toThrow(
      /agents\.boot_prompt_urn holds a removed organization's value: 1/,
    );
    expect(await fingerprint()).toBe(before);
  });

  // #8342 item 1: a removed organization's URN counts only as a URN or address puts a root (Xan's CHECKED gate): a
  // segment (no atom character of cor:urn:010:01 on either side) that is followed by ':', or follows ':', '/' or '@', or
  // is the whole value. A bare root like `company` is too often an ordinary word to count anywhere else.
  describe('a removed organization URN is matched as a URN segment, not as a substring (#8342)', () => {
    const HITS = ['hrn:node:company:x:y', 'company:mem', 'see company:mem here', 'https://company/x', 'a@company',
      'company', 'hrn:org:company', 'x/company', 'see hrn:org:company.', 'x/company. Next',
      'a@company.', 'company.', '{"org":"company"}', '{"org":"company."}',
      // A JSON key, and a bare root in double quotes in prose: the whole-JSON-string arm (#8359 item 9, an accepted
      // over-hit).
      '{"company":"x"}', 'He said "company"'];
    const MISSES = ['company.example', 'accompany', 'company-x', 'companyname', 'the company is', 'company, Inc.',
      'Company:mem', 'a_company:mem', 'https://company.example/x', 'x.company:mem',
      'the company.', 'x/company.example',
      '{"org":"company-x"}', 'said "the company"',
      // Given up in the header of keep-organizations.ts (#8359 items 2, 5 and 6, Xan's gate).
      'acme-sub', 'company/x', 'org=company', "'company'", '[company]', ' company ', 'hrn%3Anode%3Acompany%3Ax'];
    const broken = { 'agent_tasks.assigned_by_agent_id > agents': 1 };
    const q = (v: string) => v.replace(/'/g, "''");
    // One value in a text column, a text[] element and a JSON string of a kept row, each read by the scan.
    const seed = (v: string) =>
      sql(
        url,
        `UPDATE agent_schedules SET entry_node_urn = '${q(v)}' WHERE id = 'sch';
        UPDATE agents SET surfaces = ARRAY['web', '${q(v)}'], chat_turn_limits = jsonb_build_object('v', '${q(v)}')
          WHERE id = 'child'`,
      );
    const COLUMNS = ['agent_schedules.entry_node_urn', 'agents.chat_turn_limits', 'agents.surfaces'];
    const hits = (found: string[]) =>
      found.map((f) => f.match(/^(\S+) holds a removed organization's value: (\d+)/)).filter(Boolean)
        .map((m) => `${m![1]}:${m![2]}`).sort();
    // The scan of a cut copy for these removed values, by name rather than as `checked`'s seven arguments (#8359
    // item 5).
    const scan = async (removed: Removed) =>
      hits(await checked(url, INPUT, SAFE, broken, undefined, removed, []));
    /** Each value seeded on its own: 1 is a hit in all three columns, 0 in none. */
    const expectHits = async (removed: Removed, cases: readonly (readonly [string, 0 | 1])[]) => {
      for (const [v, n] of cases) {
        await seed(v);
        expect(await scan(removed), v).toEqual(n ? COLUMNS.map((c) => `${c}:1`) : []);
      }
    };

    it('each hit form is found in text, text[] and jsonb; each other form in none', async () => {
      const p = await cut();
      const removed = { ...p.removed, urns: [...p.removed.urns, 'company'] };
      const seen: Record<string, string[]> = {};
      for (const v of [...HITS, ...MISSES]) {
        await seed(v);
        seen[v] = hits(await checked(url, INPUT, SAFE, broken, undefined, removed, []));
      }
      for (const v of HITS) expect(seen[v], v).toEqual(COLUMNS.map((c) => `${c}:1`));
      for (const v of MISSES) expect(seen[v], v).toEqual([]);
    });

    it('a dotted root, and a URN with colons, hit wherever they stand as a segment, prose included', async () => {
      const p = await cut();
      // p.removed.urns is ['gone.test']: dotted, as a real root such as baragaun.com (Xan's amendment: the segment bound
      // alone, so a domain without a scheme in prose is still a hit).
      for (const [v, n] of [['hrn:mem:gone.test:docs', 1], ['mail@gone.test', 1], ['https://gone.test/x', 1],
        ['visit gone.test today', 1], ['gone.test, Inc.', 1], ['gone.test', 1], ['visit gone.test.', 1],
        ['gone.test. Next', 1], ['gone.test...', 1],
        ['x.gone.test', 1], ['a.b.gone.test', 1], ['srv.gone.test', 1], ['a@mail.gone.test', 1],
        ['https://srv.gone.test/x', 1],
        ['gone.testing:mem', 0], ['notgone.test:mem', 0], ['notgone.test', 0], ['gone.test.example', 0],
        // The `.` of a removed URN is escaped, not a wildcard (#8359 item 7).
        ['gone.test..x', 0], ['goneXtest:mem', 0], ['goneXtest', 0]] as const) {
        await seed(v);
        expect(hits(await checked(url, INPUT, SAFE, broken, undefined, p.removed, [])), v)
          .toEqual(n ? COLUMNS.map((c) => `${c}:1`) : []);
      }
      // A removed URN that holds colons itself (a former form): any segment bound counts, prose included.
      const removed = { ...p.removed, urns: ['hrn:org:company'] };
      // With no `.` in it, a `.` on its left is not a bound (#8359 item 11).
      for (const [v, n] of [['see hrn:org:company now', 1], ['hrn:org:company:mem', 1], ['hrn:org:companyx', 0],
        ['xhrn:org:company', 0], ['x.hrn:org:company', 0]] as const) {
        await seed(v);
        expect(hits(await checked(url, INPUT, SAFE, broken, undefined, removed, [])), v)
          .toEqual(n ? COLUMNS.map((c) => `${c}:1`) : []);
      }
    });

    it('a colon-form URN with a dotted root takes the dotted bound; a mixed list keeps both bounds (#8359)', async () => {
      await cut();
      // `u.includes('.')` reads the whole URN: the safe side, kept on purpose (Xan's gate on #8359 item 12).
      await expectHits({ ids: [], urns: ['hrn:org:acme.corp'], handles: [] }, [
        ['x.hrn:org:acme.corp', 1], ['see hrn:org:acme.corp now', 1], ['xhrn:org:acme.corp', 0],
        ['hrn:org:acme.corpx', 0],
      ]);
      // One removed list with a dotted root and a colon-only former URN: each keeps its own left bound.
      await expectHits({ ids: [], urns: ['gone.test', 'hrn:org:company'], handles: [] }, [
        ['srv.gone.test', 1], ['see hrn:org:company now', 1], ['x.hrn:org:company', 0], ['notgone.test', 0],
      ]);
      // `+`, `(` and `)` of a removed URN are escaped as `.` is (#8459 item 2): unescaped, `a+b.test` would match
      // `aab.test` and `a(b).test` would match `ab.test`. Only these four are pinned; `esc` in apply.ts escapes every
      // other regex metacharacter too.
      await expectHits({ ids: [], urns: ['a+b.test', 'a(b).test'], handles: [] }, [
        ['a+b.test', 1], ['see a(b).test now', 1], ['aab.test', 0], ['ab.test', 0],
      ]);
    });

    it('a removed list longer than one chunk of 300 is read in full, in each list (#8359 items 5, 8, 11)', async () => {
      await cut();
      const n300 = (f: (i: number) => string) => Array.from({ length: 300 }, (_, i) => f(i));
      // 301 of each kind: the last of the first chunk (299) and the first of the second (the 301st) must both be read.
      const removed = {
        ids: [],
        urns: [...n300((i) => `bare${i}`), 'barelast', ...n300((i) => `dom${i}.test`), 'gone.test',
          ...n300((i) => `hrn:org:col${i}`), 'hrn:org:collast'],
        handles: [],
      };
      await expectHits(removed, [
        ['bare299:mem', 1], ['barelast:mem', 1], ['srv.dom299.test', 1], ['srv.gone.test', 1],
        ['see hrn:org:col299 now', 1], ['see hrn:org:collast now', 1], ['bare300:mem', 0],
      ]);
    });

    // #8359 item 3: an empty URN builds `()` patterns that match every value, so every kept row would count as a hit.
    // `organizations.urn` cannot hold one today; the scan refuses it loudly instead of reading the copy.
    it('an empty removed URN is refused, not scanned', async () => {
      await cut();
      await expect(
        checked(url, INPUT, SAFE, broken, undefined, { ids: [], urns: ['gone.test', ''], handles: [] }, []),
      ).rejects.toThrow('an empty URN');
    });

    // #8459 item 3 (Xan's gate): an empty handle builds `^(hrn:[a-z]+:)?():`, which every value starting with `:`
    // matches, and an empty id matches every empty value or empty JSON string. Neither comes from the engine today; both
    // are refused loudly, like the empty URN. A whitespace-only value is not guarded: that would change what hits.
    it('an empty removed handle or id is refused, not scanned', async () => {
      await cut();
      await expect(
        checked(url, INPUT, SAFE, broken, undefined, { ids: [], urns: [], handles: ['eve', ''] }, []),
      ).rejects.toThrow('an empty handle');
      await expect(
        checked(url, INPUT, SAFE, broken, undefined, { ids: ['org-gone', ''], urns: [], handles: [] }, []),
      ).rejects.toThrow('an empty id');
    });
  });
});
