/**
 * hadron-server#4574, stage 3: the stored `apps.role` column and its enum type `AppMembershipRole` are physically gone.
 *
 * Stage 1 (#4469) made the `role` argument accepted-and-ignored and `App.role` a constant READER; stage 2 (#7791, deployed
 * as e15bc4898e) removed both from the SDL. Nothing reads or writes the column any more. Shape follows #3695
 * (s7ColumnDrop3695.test.ts) and #6254 (nodeMintColumnDrop6254.test.ts):
 *
 * - D1: a database built from empty has no `apps.role` and no `AppMembershipRole` type, and keeps its neighbours.
 * - D1b: the generated Prisma client no longer selects `App.role` (a stale scalar is a P2022 on every App read) and has
 *   no `AppMembershipRole` enum.
 * - D2: the migration, replayed on a populated old shape, drops exactly the column and the type, changes no other value,
 *   and a second run is a no-op.
 * - D3: the HDPRF preflight refuses (and leaves the column) while a view, a trigger or a function still reads
 *   `apps.role`, or while another column, function, array column, domain or composite type still uses the enum type (a plain 2BP01 on the drop is turned into the same refusal). The function match is on body text and
 *   over-refuses on purpose (the header of the migration).
 * - D4: a busy `apps` table is the HDPRF refusal, not a lock timeout that stops boot.
 */
import { existsSync, readFileSync } from 'node:fs';
import { Client } from 'pg';
import { Prisma } from '../../../../generated/prisma/index.js';
import { describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../shared/lib/id.js';

const MIGRATION = '20261222010000_drop_apps_role';
const migrationPath = new URL(`../../../../../prisma/migrations/${MIGRATION}/migration.sql`, import.meta.url);
const historical = (name: string) => readFileSync(new URL(`../../../../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8');

/** The migration's statements, split on top-level semicolons (a dollar-quoted body, `$$` or `$tag$`, is one statement). */
const statements = (sql: string) => {
  const body = sql.replace(/^\s*--.*$/gm, '');
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const tag = /^\$[A-Za-z_]*\$/.exec(body.slice(i))?.[0];
    if (tag && (quote === null || tag === quote)) { quote = quote === null ? tag : null; cur += tag; i += tag.length - 1; continue; }
    const ch = body[i]!;
    if (ch === ';' && quote === null) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out.filter(s => s && !/^(BEGIN|COMMIT)$/i.test(s));
};

const columnsOf = async (table: string) =>
  (await db.$queryRaw<Array<{ column_name: string }>>`
    SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${table}`)
    .map(r => r.column_name);

const enumExists = async (tx: Pick<typeof db, '$queryRaw'> = db) =>
  (await tx.$queryRaw<Array<{ t: string | null }>>`SELECT to_regtype('"AppMembershipRole"')::text AS t`)[0]!.t !== null;

/** Rebuild the pre-#4574 shape: the enum type (if the migration already dropped it) and a temp `apps` carrying `role`. */
async function oldShape(tx: Prisma.TransactionClient) {
  await tx.$executeRawUnsafe(`DO $$ BEGIN
    IF to_regtype('"AppMembershipRole"') IS NULL THEN
      CREATE TYPE "AppMembershipRole" AS ENUM ('OWNER', 'ADMIN', 'CONTRIBUTOR', 'READER');
    END IF; END $$`);
  await tx.$executeRawUnsafe('CREATE TEMP TABLE apps (LIKE public.apps INCLUDING DEFAULTS) ON COMMIT DROP');
  await tx.$executeRawUnsafe(`DO $$ DECLARE c text; BEGIN FOR c IN SELECT attname FROM pg_attribute
    WHERE attrelid = 'pg_temp.apps'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'id'
    LOOP EXECUTE format('ALTER TABLE pg_temp.apps ALTER COLUMN %I DROP NOT NULL', c); END LOOP; END $$`);
  await tx.$executeRawUnsafe(`ALTER TABLE pg_temp.apps ADD COLUMN IF NOT EXISTS role "AppMembershipRole" NOT NULL DEFAULT 'READER'`);
}

const tempRole = async (tx: Prisma.TransactionClient) =>
  (await tx.$queryRawUnsafe<Array<{ attname: string }>>(`SELECT attname FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped
    AND attrelid = 'pg_temp.apps'::regclass AND attname = 'role'`)).map(r => r.attname);

describe('#4574 stage 3: apps.role is dropped', () => {
  it('D1: a database built from empty has no apps.role and no AppMembershipRole type, and keeps its neighbours', async () => {
    const apps = await columnsOf('apps');
    expect(apps, 'apps.role must be dropped').not.toContain('role');
    expect(apps).toEqual(expect.arrayContaining(['app_type', 'description', 'agent_tools']));
    expect(await enumExists(), 'the AppMembershipRole type must be dropped').toBe(false);
  });

  it('D1b: the generated Prisma client no longer selects App.role and has no AppMembershipRole enum', () => {
    const fields = Prisma.dmmf.datamodel.models.find(m => m.name === 'App')!.fields.map(f => f.name);
    expect(fields).not.toContain('role');
    expect(fields).toEqual(expect.arrayContaining(['appType', 'description', 'agentTools']));
    expect(Prisma.dmmf.datamodel.enums.map(e => e.name)).not.toContain('AppMembershipRole');
  });

  it('D2: the migration drops exactly the column and the type from a populated old shape and is a no-op the second time', async () => {
    expect(historical('20260519180903_baseline_init')).toContain('"role" "AppMembershipRole" NOT NULL DEFAULT \'READER\'');
    expect(existsSync(migrationPath), `${MIGRATION}/migration.sql must exist`).toBe(true);
    const sql = readFileSync(migrationPath, 'utf8');
    expect(sql, 'no tool banner pasted into the migration').not.toMatch(/[─-╿]/);
    expect(sql, 'a lock timeout before the ACCESS EXCLUSIVE drop').toMatch(/SET LOCAL lock_timeout/);

    await db.$transaction(async tx => {
      const publicApps = Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM public.apps`)[0]!.n);
      await oldShape(tx);
      const [a1, a2, a3] = [generateId(), generateId(), generateId()];
      await tx.$executeRawUnsafe(`INSERT INTO pg_temp.apps (id, name, role, description) VALUES
        ('${a1}', 'reader', 'READER', 'one'), ('${a2}', 'owner', 'OWNER', NULL), ('${a3}', 'default', DEFAULT, 'three')`);
      const snap = () => tx.$queryRawUnsafe<unknown[]>(`SELECT to_jsonb(t) - 'role' AS r FROM pg_temp.apps t ORDER BY id`);
      const before = await snap();
      expect(before).toHaveLength(3);

      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await snap()).toEqual(before);
      expect(await tempRole(tx)).toEqual([]);
      expect(await enumExists(tx), 'the type is dropped with its only column').toBe(false);

      // A second run is a no-op: nothing refuses, nothing changes.
      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await snap()).toEqual(before);

      // The statements hit the temp table, never the real one.
      expect(Number((await tx.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM public.apps`)[0]!.n)).toBe(publicApps);
      throw new Error('rollback');
    }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
  });

  describe('D3: the HDPRF preflight refuses while something still reads apps.role or uses the type', () => {
    const readers: Array<[string, string]> = [
      ['a view', `CREATE TEMP VIEW role_reader_4574 AS SELECT id FROM pg_temp.apps WHERE role IS NOT NULL`],
      ['a trigger on UPDATE OF role', `CREATE TRIGGER role_reader_4574 BEFORE UPDATE OF role ON pg_temp.apps
        FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()`],
      ['a public function whose body names apps and role', `CREATE FUNCTION public.role_reader_4574() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM pg_temp.apps WHERE role IS NOT NULL'`],
      ['an upper-case reader (APPS.ROLE)', `CREATE FUNCTION public.role_reader_4574() RETURNS bigint LANGUAGE sql
        AS 'SELECT count(*) FROM pg_temp.APPS WHERE APPS.ROLE IS NOT NULL'`],
      ['a trigger function reading NEW.role on a plain AFTER UPDATE trigger', `CREATE FUNCTION public.role_reader_4574() RETURNS trigger
        LANGUAGE plpgsql AS $f$ BEGIN IF NEW.role IS NOT NULL THEN RAISE NOTICE 'apps'; END IF; RETURN NULL; END $f$;;
        CREATE TRIGGER role_reader_4574 AFTER UPDATE ON pg_temp.apps FOR EACH ROW EXECUTE FUNCTION public.role_reader_4574()`],
      ['a SQL-standard body (matched on its dependency)', `CREATE FUNCTION role_reader_4574() RETURNS bigint LANGUAGE sql
        BEGIN ATOMIC SELECT count(*) FROM pg_temp.apps WHERE role IS NOT NULL; END`],
      ['another column of the enum type', `CREATE TEMP TABLE role_user_4574 (id text, r "AppMembershipRole")`],
      // Belinda, LOCAL at ff4f4d09: each passes the reader check and stops the plain DROP TYPE with 2BP01.
      ['an array column of the enum type', `CREATE TEMP TABLE role_arr_4574 (id text, r "AppMembershipRole"[])`],
      ['a domain over the enum type', `CREATE DOMAIN public.role_dom_4574 AS "AppMembershipRole"`],
      ['a composite type with an enum attribute', `CREATE TYPE public.role_comp_4574 AS (r "AppMembershipRole")`],
      ['a function taking the enum type', `CREATE FUNCTION public.role_user_4574(r "AppMembershipRole") RETURNS text LANGUAGE sql AS 'SELECT 1::text'`],
    ];
    for (const [what, ddl] of readers) {
      it(`refuses with HDPRF for ${what} and leaves the column in place`, async () => {
        const sql = readFileSync(migrationPath, 'utf8');
        await db.$transaction(async tx => {
          await oldShape(tx);
          for (const statement of ddl.split(';;')) await tx.$executeRawUnsafe(statement);
          await tx.$executeRawUnsafe('SAVEPOINT preflight');
          let code: string | undefined;
          try {
            for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
          } catch (e) {
            code = (e as { meta?: { code?: string } }).meta?.code ?? String(e);
          }
          expect(code, `the migration must refuse for ${what}`).toMatch(/HDPRF/);
          await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT preflight');
          expect(await tempRole(tx)).toEqual(['role']);
          expect(await enumExists(tx)).toBe(true);
          throw new Error('rollback');
        }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
      });
    }
  });

  it('D3b: a trigger function that reads the whole row names no role column and does not refuse', async () => {
    const sql = readFileSync(migrationPath, 'utf8');
    await db.$transaction(async tx => {
      await oldShape(tx);
      await tx.$executeRawUnsafe(`CREATE FUNCTION public.row_reader_4574() RETURNS trigger LANGUAGE plpgsql
        AS $f$ BEGIN RAISE NOTICE '%', to_jsonb(NEW); RETURN NULL; END $f$`);
      await tx.$executeRawUnsafe(`CREATE TRIGGER row_reader_4574 AFTER UPDATE ON pg_temp.apps
        FOR EACH ROW EXECUTE FUNCTION public.row_reader_4574()`);
      for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
      expect(await tempRole(tx)).toEqual([]);
      throw new Error('rollback');
    }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
  });

  it('D4: a busy apps table is the HDPRF refusal, not a lock timeout that stops boot', async () => {
    // pg_temp.apps is private to the test's session, so the lock the file takes must be on the real table: the file is run
    // against it with the real name qualified away, i.e. the temp shadow is dropped first.
    const sql = readFileSync(migrationPath, 'utf8').replace(/SET LOCAL lock_timeout = '10s'/, "SET LOCAL lock_timeout = '200ms'");
    expect(sql).toMatch(/lock_timeout = '200ms'/);
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE public.apps IN ACCESS SHARE MODE');
      await db.$transaction(async tx => {
        await oldShape(tx);
        await tx.$executeRawUnsafe('DROP TABLE pg_temp.apps'); // the file's unqualified "apps" now means public.apps, held by the other session
        await tx.$executeRawUnsafe('SAVEPOINT preflight');
        let code: string | undefined;
        try {
          for (const statement of statements(sql)) await tx.$executeRawUnsafe(statement);
        } catch (e) {
          code = (e as { meta?: { code?: string } }).meta?.code ?? String(e);
        }
        expect(code, 'the migration must refuse while apps is held').toMatch(/HDPRF/);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT preflight');
        throw new Error('rollback');
      }, { timeout: 60_000 }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });
});
