/** #4540: upgrade populated, migrationless pre-edge-first-class databases without resetting them. */
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { isLocalDbHost, quoteDbIdent, scratchDbName } from '../../../../shared/test/dbWorkers.js';
import { emptyTemplate } from '../../../../shared/test/schemaTemplate.js';
import { deriveEdgeLoc } from '../../lib/edgeLoc.js';

const prisma = fileURLToPath(new URL('../../../../../prisma/', import.meta.url));
const migration = readFileSync(resolve(prisma, 'migrations/20260620120000_edge_first_class/migration.sql'), 'utf8');

/** Execute the shipped pre-push entry point, including its relative includes, in the private schema. */
function expandedSql(file: string): string {
  return readFileSync(file, 'utf8').replace(/^\\ir (\S+)\s*$/gm, (_, child: string) => expandedSql(resolve(dirname(file), child)));
}

async function scratch(fn: (c: pg.Client) => Promise<void>, makeClient = (url: string) => new pg.Client({ connectionString: url })): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required for the private edge transition test');
  const c = makeClient(url);
  let failure: unknown;
  let failed = false;
  try {
    await c.connect();
    await c.query('BEGIN');
    const schema = `edge4540_${generateId().replaceAll('-', '')}`;
    await c.query(`CREATE SCHEMA "${schema}"`);
    await c.query(`SET LOCAL search_path TO "${schema}"`);
    await c.query("SET LOCAL statement_timeout = '10s'");
    await fn(c);
  } catch (error) {
    failure = error;
    failed = true;
  } finally {
    try { await c.query('ROLLBACK'); } catch (error) { if (!failed) { failure = error; failed = true; } }
    try { await c.end(); } catch (error) { if (!failed) { failure = error; failed = true; } }
  }
  if (failed) throw failure;
}

const prePush = (c: pg.Client) => c.query(expandedSql(resolve(prisma, 'pre-push.sql')));
const shape = async (c: pg.Client) => (await c.query(`
  SELECT column_name, is_nullable FROM information_schema.columns
   WHERE table_schema = current_schema() AND table_name = 'edges'
     AND column_name IN ('memory_id', 'loc') ORDER BY column_name`)).rows;
const image = async (c: pg.Client) => (await c.query('SELECT to_jsonb(e) AS row FROM edges e ORDER BY id')).rows;

/** A new, local, disposable database owned by this test; never points db push at the test worker or dev database. */
async function privatePushDb(fn: (c: pg.Client, url: string) => Promise<void>): Promise<void> {
  const source = process.env.DATABASE_URL;
  if (!source || !process.env.AMALIT_TEST_RUN_ID || !isLocalDbHost(source)) {
    throw new Error('A local test-run database is required for the private db-push test');
  }
  // Under the base test database, built from its empty template (#8028: the merge train's role reaches only databases
  // named under its base, and cannot create pgvector itself). scratchDbName checks the shape and the length.
  const name = scratchDbName('edge4590');
  const maintenance = new URL(source);
  maintenance.pathname = '/postgres';
  maintenance.search = '';
  const url = new URL(source);
  url.pathname = `/${name}`;
  url.search = '';
  const admin = new pg.Client({ connectionString: maintenance.toString() });
  let c: pg.Client | undefined;
  let created = false;
  let failure: unknown;
  let failed = false;
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE ${quoteDbIdent(name)} TEMPLATE ${quoteDbIdent(emptyTemplate())}`);
    created = true;
    await dbPush(url.toString());
    c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    await fn(c, url.toString());
  } catch (error) { failure = error; failed = true; }
  finally {
    try { if (c) await c.end(); } catch (error) { if (!failed) { failure = error; failed = true; } }
    try { if (created) await admin.query(`DROP DATABASE ${quoteDbIdent(name)}`); }
    catch (error) { if (!failed) { failure = error; failed = true; } }
    try { await admin.end(); } catch (error) { if (!failed) { failure = error; failed = true; } }
  }
  if (failed) throw failure;
}

const execFileAsync = promisify(execFile);
async function dbPush(url: string): Promise<void> {
  await execFileAsync(process.execPath, [resolve(prisma, '../node_modules/prisma/build/index.js'), 'db', 'push', '--skip-generate'], {
    cwd: resolve(prisma, '..'), env: { ...process.env, DATABASE_URL: url }, timeout: 120_000,
  });
}

async function pushFixture(url: string): Promise<void> {
  const p = new PrismaClient({ datasources: { db: { url } } });
  try {
    await p.organization.create({ data: { id: 'org', urn: 'edge-push', name: 'edge-push' } });
    await p.memory.create({ data: { id: 'mem', organizationId: 'org', urn: 'edge-push:mem', name: 'mem', class: 'knowledge' } });
    await p.node.createMany({ data: [
      { id: 's', memoryId: 'mem', name: 'source', loc: 'from:root' },
      { id: 't', memoryId: 'mem', name: 'target', loc: 'to:leaf' },
    ] });
  } finally { await p.$disconnect(); }
}

async function legacy(c: pg.Client): Promise<void> {
  await c.query(`
    CREATE TABLE nodes (id text PRIMARY KEY, memory_id text NOT NULL, loc text NOT NULL);
    INSERT INTO nodes(id, memory_id, loc) VALUES ('s1', 'source-memory', 'from:root'), ('s2', 'other-memory', 'from:root'),
      ('t', 'target-memory', 'to:leaf');
    CREATE TABLE edges (id text PRIMARY KEY, source_id text NOT NULL, target_id text NOT NULL,
      label text NOT NULL, data jsonb NOT NULL DEFAULT '{}');
    CREATE UNIQUE INDEX edges_source_id_target_id_label_key ON edges(source_id, target_id, label);
  `);
}

describe('#4540 edge-first-class pre-push transition', () => {
  it('refuses a missing database URL before making a client', async () => {
    const makeClient = vi.fn();
    vi.stubEnv('DATABASE_URL', '');
    try { await expect(scratch(async () => {}, makeClient)).rejects.toThrow('DATABASE_URL is required'); }
    finally { vi.unstubAllEnvs(); }
    expect(makeClient).not.toHaveBeenCalled();
  });

  it('preserves the original error when rollback fails and still closes the client', async () => {
    const original = new Error('test body');
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (sql === 'ROLLBACK') throw new Error('rollback failed');
      }),
      end: vi.fn().mockResolvedValue(undefined),
    };
    await expect(scratch(async () => { throw original; }, () => client as unknown as pg.Client)).rejects.toBe(original);
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('fills required columns on populated legacy edges, preserves names/data and uses the SOURCE memory', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`INSERT INTO edges(id,source_id,target_id,label,data) VALUES ('e1', 's1', 't', 'depends on', '{"kept":42}')`);
      await prePush(c);
      expect(await shape(c), 'pre-push must prepare the required columns before db push').toEqual([
        { column_name: 'loc', is_nullable: 'NO' }, { column_name: 'memory_id', is_nullable: 'NO' },
      ]);
      expect((await c.query('SELECT * FROM edges')).rows).toEqual([
        { id: 'e1', source_id: 's1', target_id: 't', name: 'depends on', data: { kept: 42 },
          memory_id: 'source-memory', loc: deriveEdgeLoc('from:root', 'depends on', 'to:leaf') },
      ]);
    });
  });

  it('keeps SQL loc derivation in parity with TypeScript, including trim, fallback, cap and Unicode', async () => {
    await scratch(async (c) => {
      await legacy(c);
      const names = ['depends-on', 'has space', 'a:b', '!leading_', '', '!!!', 'éclair', 'a😀b',
        'a'.repeat(63) + '-tail', 'a'.repeat(63) + '😀' + 'x', 'x'.repeat(80)];
      for (const [i, name] of names.entries()) {
        // Different source locs isolate sanitizer parity from collision suffixing.
        await c.query('INSERT INTO nodes(id, memory_id, loc) VALUES ($1, $2, $3)', [`n${i}`, 'source-memory', `src:${i}`]);
        await c.query('INSERT INTO edges(id, source_id, target_id, label) VALUES ($1,$2,$3,$4)', [`e${i}`, `n${i}`, 't', name]);
      }
      await prePush(c);
      expect(await shape(c)).toHaveLength(2);
      for (const [i, name] of names.entries()) {
        expect((await c.query('SELECT loc FROM edges WHERE id=$1', [`e${i}`])).rows[0]?.loc, `name ${JSON.stringify(name)}`)
          .toBe(deriveEdgeLoc(`src:${i}`, name, 'to:leaf'));
      }
    });
  });

  it('disambiguates sanitized collisions by id within each SOURCE memory, as the migration does', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`INSERT INTO edges(id,source_id,target_id,label) VALUES
        ('b','s1','t','has:space'), ('a','s1','t','has space'), ('c','s2','t','has space')`);
      await prePush(c);
      expect(await shape(c)).toHaveLength(2);
      expect((await c.query('SELECT id, memory_id, loc FROM edges ORDER BY id')).rows).toEqual([
        { id: 'a', memory_id: 'source-memory', loc: 'from:root:has-space:to:leaf' },
        { id: 'b', memory_id: 'source-memory', loc: 'from:root:has-space:to:leaf:2' },
        { id: 'c', memory_id: 'other-memory', loc: 'from:root:has-space:to:leaf' },
      ]);
    });
  });

  it('refuses suffix-vs-natural-loc collisions atomically, preserving legacy rows for repair and retry', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`INSERT INTO nodes(id,memory_id,loc) VALUES ('t2','target-memory','to:leaf:2');
        INSERT INTO edges(id,source_id,target_id,label) VALUES
          ('a','s1','t','has space'), ('b','s1','t','has:space'), ('c','s1','t2','has space')`);
      const before = await image(c);
      await c.query('SAVEPOINT transition');
      await expect(prePush(c)).rejects.toThrow(/edge loc collision.*b.*c/);
      await c.query('ROLLBACK TO SAVEPOINT transition');
      expect(await shape(c)).toEqual([]);
      expect(await image(c)).toEqual(before);
      // Resolve the ambiguous legacy label, then retry the shipped entry point.
      await c.query("UPDATE edges SET label='distinct' WHERE id='c'");
      await prePush(c);
      await c.query('CREATE UNIQUE INDEX edges_loc_memory_key ON edges(loc, memory_id)');
      expect((await c.query('SELECT count(*)::int AS n FROM edges')).rows).toEqual([{ n: 3 }]);
      expect((await c.query("SELECT name FROM edges WHERE id='c'")).rows).toEqual([{ name: 'distinct' }]);
      const upgraded = await image(c);
      await prePush(c);
      expect(await image(c)).toEqual(upgraded);
    });
  });

  it('refuses in autocommit with the exact SQLSTATE, hint and capped diagnostic; a new connection sees unchanged rows', async () => {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required for the private edge transition test');
    const schema = `edge4540_${generateId().replaceAll('-', '')}`;
    const c = new pg.Client({ connectionString: url });
    const reader = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      await c.query(`CREATE SCHEMA "${schema}"`);
      await c.query(`SET search_path TO "${schema}"`);
      await legacy(c);
      await c.query("INSERT INTO nodes(id,memory_id,loc) VALUES ('t2','target-memory','to:leaf:2')");
      for (let i = 0; i < 11; i++) {
        const n = String(i).padStart(2, '0');
        await c.query('INSERT INTO nodes(id,memory_id,loc) VALUES ($1,$2,$3)', [`src${n}`, 'source-memory', `src:${n}`]);
        await c.query(`INSERT INTO edges(id,source_id,target_id,label) VALUES
          ($1,$4,'t','has space'), ($2,$4,'t','has:space'), ($3,$4,'t2','has space')`, [`a${n}`, `b${n}`, `c${n}`, `src${n}`]);
      }
      const before = await image(c);
      const failure = await prePush(c).then(() => null, (error: unknown) => error as pg.DatabaseError);
      expect(failure).toMatchObject({
        code: '23505',
        hint: 'No edge transition was committed. Resolve the ambiguous legacy labels or endpoint locs, then rerun db:dev-setup.',
      });
      const ids = (failure as pg.DatabaseError).message.replace('edge loc collision; conflicting edge ids (up to 20): ', '').split(', ');
      expect(ids).toEqual([...Array.from({ length: 11 }, (_, i) => `b${String(i).padStart(2, '0')}`), ...Array.from({ length: 9 }, (_, i) => `c${String(i).padStart(2, '0')}`)]);
      await reader.connect();
      await reader.query(`SET search_path TO "${schema}"`);
      expect(await shape(reader)).toEqual([]);
      expect(await image(reader)).toEqual(before);
    } finally {
      await reader.end().catch(() => {});
      try { await c.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await c.end(); }
    }
  });

  it('is a no-op on a second run, preserving a person-authored loc/name and row metadata', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query("INSERT INTO edges(id,source_id,target_id,label) VALUES ('e','s1','t','rel')");
      await prePush(c);
      expect(await shape(c)).toHaveLength(2);
      await c.query("UPDATE edges SET loc='person:authored', name='Edited', data='{\"edited\":true}'");
      const before = await image(c);
      await prePush(c);
      expect(await image(c)).toEqual(before);
    });
  });

  it('is a no-op on already-migrated edges even when an authored loc differs from its derivation', async () => {
    await scratch(async (c) => {
      await c.query(`CREATE TABLE edges(id text PRIMARY KEY, memory_id text NOT NULL, loc text NOT NULL, name text);
        INSERT INTO edges(id,memory_id,loc,name) VALUES ('e','m','person:authored','Edited')`);
      const before = await image(c);
      await prePush(c);
      expect(await image(c)).toEqual(before);
      expect((await c.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'edges_loc_memory_id_key'")).rowCount).toBe(1);
      expect(await shape(c)).toEqual([
        { column_name: 'loc', is_nullable: 'NO' }, { column_name: 'memory_id', is_nullable: 'NO' },
      ]);
    });
  });

  it('preserves an existing memory column when only loc needs adding, including unnamed edges', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`ALTER TABLE edges RENAME COLUMN label TO name;
        ALTER TABLE edges ALTER COLUMN name DROP NOT NULL;
        ALTER TABLE edges ADD COLUMN memory_id text NOT NULL DEFAULT 'retained-memory';
        INSERT INTO edges(id,source_id,target_id,name) VALUES ('e','s1','t',NULL)`);
      await prePush(c);
      expect((await c.query('SELECT memory_id, loc, name FROM edges')).rows).toEqual([
        { memory_id: 'retained-memory', loc: deriveEdgeLoc('from:root', null, 'to:leaf'), name: null },
      ]);
    });
  });

  it('preserves an existing authored loc when only memory needs adding', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`ALTER TABLE edges ADD COLUMN loc text NOT NULL DEFAULT 'person:authored';
        INSERT INTO edges(id,source_id,target_id,label) VALUES ('e','s1','t','rel')`);
      await prePush(c);
      expect((await c.query('SELECT memory_id, loc, name FROM edges')).rows).toEqual([
        { memory_id: 'source-memory', loc: 'person:authored', name: 'rel' },
      ]);
    });
  });

  it('repairs nullable columns and null values while preserving authored locs and names', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`ALTER TABLE edges ADD COLUMN memory_id text;
        ALTER TABLE edges ADD COLUMN loc text;
        INSERT INTO edges(id,source_id,target_id,label,memory_id,loc) VALUES
          ('e1','s1','t','first',NULL,NULL),
          ('e2','s2','t','Edited','kept-memory','person:authored')`);
      await prePush(c);
      expect(await shape(c)).toEqual([
        { column_name: 'loc', is_nullable: 'NO' }, { column_name: 'memory_id', is_nullable: 'NO' },
      ]);
      expect((await c.query('SELECT id, memory_id, loc, name FROM edges ORDER BY id')).rows).toEqual([
        { id: 'e1', memory_id: 'source-memory', loc: deriveEdgeLoc('from:root', 'first', 'to:leaf'), name: 'first' },
        { id: 'e2', memory_id: 'kept-memory', loc: 'person:authored', name: 'Edited' },
      ]);
    });
  });

  it('derives nullable locs independently of unrelated authored locs, including unnamed edges', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`ALTER TABLE edges RENAME COLUMN label TO name;
        ALTER TABLE edges ALTER COLUMN name DROP NOT NULL;
        ALTER TABLE edges ADD COLUMN memory_id text;
        ALTER TABLE edges ADD COLUMN loc text;
        INSERT INTO edges(id,source_id,target_id,name,memory_id,loc) VALUES
          ('a','s1','t','first!','source-memory','person:authored'),
          ('b','s1','t','first?','source-memory',NULL),
          ('c','s2','t',NULL,'source-memory',NULL),
          ('d','s1','t','first#','source-memory',NULL)`);
      await prePush(c);
      expect((await c.query('SELECT id,loc FROM edges ORDER BY id')).rows).toEqual([
        { id: 'a', loc: 'person:authored' },
        { id: 'b', loc: deriveEdgeLoc('from:root', 'first?', 'to:leaf') },
        { id: 'c', loc: deriveEdgeLoc('from:root', null, 'to:leaf') },
        { id: 'd', loc: `${deriveEdgeLoc('from:root', 'first#', 'to:leaf')}:2` },
      ]);
    });
  });

  it('sets already-filled nullable columns NOT NULL without requiring legacy source columns', async () => {
    await scratch(async (c) => {
      await c.query(`CREATE TABLE edges(id text PRIMARY KEY, memory_id text, loc text, name text);
        INSERT INTO edges(id,memory_id,loc,name) VALUES ('e','m','person:authored','Edited')`);
      const before = await image(c);
      await prePush(c);
      expect(await image(c)).toEqual(before);
      expect(await shape(c)).toEqual([
        { column_name: 'loc', is_nullable: 'NO' }, { column_name: 'memory_id', is_nullable: 'NO' },
      ]);
    });
  });

  it('refuses a generated loc colliding with an authored loc without changing either row', async () => {
    await scratch(async (c) => {
      await legacy(c);
      await c.query(`ALTER TABLE edges ADD COLUMN memory_id text;
        ALTER TABLE edges ADD COLUMN loc text;
        INSERT INTO edges(id,source_id,target_id,label,memory_id,loc) VALUES
          ('e1','s1','t','first',NULL,NULL),
          ('e2','s1','t','Edited','source-memory','from:root:first:to:leaf')`);
      const before = await image(c);
      await c.query('SAVEPOINT transition');
      await expect(prePush(c)).rejects.toMatchObject({ code: '23505' });
      await c.query('ROLLBACK TO SAVEPOINT transition');
      expect(await image(c)).toEqual(before);
    });
  });

  for (const scenario of ['legacy', 'nullable partial', 'completed without index'] as const) {
    it(`runs the real Prisma db push after the ${scenario} edge transition`, async () => {
      await privatePushDb(async (c, url) => {
        await pushFixture(url);
        if (scenario === 'nullable partial') {
          await c.query(`ALTER TABLE edges ALTER COLUMN memory_id DROP NOT NULL;
            ALTER TABLE edges ALTER COLUMN loc DROP NOT NULL;
            INSERT INTO edges(id,source_id,target_id,name,memory_id,loc)
              VALUES ('e','s','t','link',NULL,NULL)`);
        } else if (scenario === 'legacy') {
          // This database was created for this test alone; only its Edge shape is taken back to the legacy form.
          await c.query(`ALTER TABLE edges DROP COLUMN memory_id CASCADE;
            ALTER TABLE edges DROP COLUMN loc CASCADE;
            ALTER TABLE edges RENAME COLUMN name TO label;
            INSERT INTO edges(id,source_id,target_id,label) VALUES ('e','s','t','link')`);
        } else {
          await c.query(`DROP INDEX edges_loc_memory_id_key;
            INSERT INTO edges(id,source_id,target_id,name,memory_id,loc)
              VALUES ('e','s','t','link','mem','from:root:link:to:leaf')`);
        }
        await prePush(c);
        await dbPush(url);
        expect(await shape(c)).toEqual([
          { column_name: 'loc', is_nullable: 'NO' }, { column_name: 'memory_id', is_nullable: 'NO' },
        ]);
        expect((await c.query('SELECT memory_id, loc, name FROM edges WHERE id = $1', ['e'])).rows).toEqual([
          { memory_id: 'mem', loc: deriveEdgeLoc('from:root', 'link', 'to:leaf'), name: 'link' },
        ]);
        expect((await c.query("SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'edges' AND indexname = 'edges_loc_memory_id_key'")).rowCount).toBe(1);
      });
    }, 300_000);
  }

  it('is a no-op on an empty database, leaving the test-template path free to push its schema', async () => {
    await scratch(async (c) => {
      await prePush(c);
      expect((await c.query("SELECT to_regclass('edges')::text AS edges")).rows).toEqual([{ edges: null }]);
    });
  });

  it('carries the historical memory and loc backfill statements verbatim', () => {
    const sql = expandedSql(resolve(prisma, 'pre-push.sql'));
    const memoryBackfill = migration.match(/UPDATE "edges" e[\s\S]*?ALTER TABLE "edges" ALTER COLUMN "memory_id" SET NOT NULL;/)?.[0];
    const locBackfill = migration.match(/WITH derived AS \([\s\S]*?ALTER TABLE "edges" ALTER COLUMN "loc" SET NOT NULL;/)?.[0];
    expect(memoryBackfill).toBeTruthy();
    expect(locBackfill).toBeTruthy();
    expect(sql).toContain(memoryBackfill);
    expect(sql).toContain(locBackfill);
  });
});
