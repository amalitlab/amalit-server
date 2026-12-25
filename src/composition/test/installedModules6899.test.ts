/**
 * #6899 pull request 3 (decision D-2026-12-05-005): the database records the modules installed in it, and a server that
 * lacks one of them refuses to start. The migration writes today's modules for a database already in use, and nothing for
 * an empty one, so a server with fewer modules cannot start on an existing deployment's database.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { recordInstalledModules } from '../../modules/auth/lib/installedModules.js';
import { INSTALLED_MODULE_NAMES, modules } from '../modules.js';
import { createServer } from '../server.js';

const MIGRATION = readFileSync(new URL('../../../prisma/migrations/20261221090000_installed_modules/migration.sql', import.meta.url), 'utf8');
const names: string[] = [...INSTALLED_MODULE_NAMES].sort();
/**
 * The eleven modules the migration `20261221090000_installed_modules` writes, as the literal it holds. A merged migration never
 * changes, so the migration tests compare with this list and not with the live one: a module added later is recorded by the
 * start check, not by the migration (#7717).
 */
const MIGRATION_NAMES = ['analytics', 'auth', 'billing', 'chatbot', 'core', 'fed', 'gh', 'platform', 'proj', 'specs', 'team'];
const recorded = async () => (await db.installedModule.findMany({ orderBy: { name: 'asc' } })).map((r) => r.name);

beforeEach(async () => { await cleanDb(db); });
afterAll(async () => { await cleanDb(db); });

describe('#6899 the one list of module names', () => {
  it('holds every module folder and tools/gh (as gh), each once', () => {
    const folders = readdirSync(new URL('../../modules/', import.meta.url), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(existsSync(new URL('../../tools/gh/', import.meta.url))).toBe(true);
    expect(names).toEqual([...folders, 'gh'].sort());
  });

  it('the literal of the migration is the list its SQL inserts', () => {
    const values = MIGRATION.match(/FROM \(VALUES (.+?)\) AS m\("name"\)/s)![1];
    expect([...values.matchAll(/\('([a-z]+)'\)/g)].map((m) => m[1]).sort()).toEqual(MIGRATION_NAMES);
  });

  it('holds each name once, and every name of the migration (a removed or renamed one makes every database refuse the server)', () => {
    expect(new Set(INSTALLED_MODULE_NAMES).size).toBe(INSTALLED_MODULE_NAMES.length);
    expect(MIGRATION_NAMES.filter((n) => !names.includes(n))).toEqual([]);
  });

  it('holds every manifest the server is composed from', () => {
    expect(modules.map((m) => m.name).filter((n) => !names.includes(n))).toEqual([]);
  });
});

describe('#6899 the start check', () => {
  it('records the modules of a server that starts on an empty record', async () => {
    await recordInstalledModules(db, INSTALLED_MODULE_NAMES);
    expect(await recorded()).toEqual(names);
  });

  it('adds only the modules not recorded yet and keeps the time of the others', async () => {
    const installedAt = new Date('2026-01-02T03:04:05.000Z');
    await db.installedModule.create({ data: { name: 'auth', installedAt } });
    await recordInstalledModules(db, INSTALLED_MODULE_NAMES);
    await recordInstalledModules(db, INSTALLED_MODULE_NAMES);
    expect(await recorded()).toEqual(names);
    expect((await db.installedModule.findUniqueOrThrow({ where: { name: 'auth' } })).installedAt).toEqual(installedAt);
  });

  it('refuses, names every module the server lacks, and writes nothing', async () => {
    await db.installedModule.createMany({ data: [{ name: 'auth' }, { name: 'gh' }, { name: 'team' }] });
    await expect(recordInstalledModules(db, ['auth', 'core'])).rejects.toThrow(/does not have: gh, team\./);
    expect(await recorded()).toEqual(['auth', 'gh', 'team']);
  });

  it('says the way back: start a build with the module, or delete its row once the module and its data are gone (#7717 F3)', async () => {
    await db.installedModule.createMany({ data: [{ name: 'auth' }, { name: 'gh' }, { name: 'team' }] });
    const message = await recordInstalledModules(db, ['auth', 'core']).then(() => '', (e: Error) => e.message);
    expect(message).toMatch(/Start a server that has every recorded module/);
    expect(message).toContain('after a rollback, that is the build you rolled back from');
    expect(message).toContain("DELETE FROM installed_modules WHERE name IN ('gh', 'team')");
    expect(message).toMatch(/Only when a module is removed for good, with its data, delete its row/);
    expect(message).toMatch(/the row is what protects that data/);
    const quoted = await recordInstalledModules(db, ['auth']).then(() => '', (e: Error) => e.message);
    expect(quoted).toContain("name IN ('gh', 'team')");
    await db.installedModule.create({ data: { name: "it's" } });
    expect(await recordInstalledModules(db, ['auth']).then(() => '', (e: Error) => e.message)).toContain("'it''s'");
  });

  it('two servers that start at the same time both start', async () => {
    await Promise.all(Array.from({ length: 6 }, () => recordInstalledModules(db, INSTALLED_MODULE_NAMES)));
    expect(await recorded()).toEqual(names);
  });

  it('one that lost the race to record is not refused: both read an empty record before either writes', async () => {
    let arrived = 0;
    let open!: () => void;
    const bothRead = new Promise<void>((resolve) => { open = resolve; });
    const racing = {
      installedModule: {
        findMany: async (args: Parameters<typeof db.installedModule.findMany>[0]) => {
          const rows = await db.installedModule.findMany(args);
          if (++arrived === 2) open();
          await bothRead;
          return rows;
        },
        createMany: (args: Parameters<typeof db.installedModule.createMany>[0]) => db.installedModule.createMany(args),
      },
    } as unknown as typeof db;
    await Promise.all([recordInstalledModules(racing, INSTALLED_MODULE_NAMES), recordInstalledModules(racing, INSTALLED_MODULE_NAMES)]);
    expect(await recorded()).toEqual(names);
  });
});

describe('#6899 the server asks it when it starts', () => {
  it('createServer opens no listener, so there is nothing to close (#7717 F6)', async () => {
    // Its loops are off under NODE_ENV=test and it never calls listen. Timers are not compared: other work of the worker owns them.
    const listeners = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
    const before = listeners();
    await createServer();
    await createServer();
    expect(listeners()).toBe(before);
  });

  it('createServer records this build\'s modules', async () => {
    await createServer();
    expect(await recorded()).toEqual(names);
  });

  it('createServer refuses on a module this build lacks, before it writes anything', async () => {
    await db.installedModule.create({ data: { name: 'a-module-of-another-build' } });
    const policies = () => db.rateLimitPolicy.count();
    await db.rateLimitPolicy.deleteMany();
    await expect(createServer()).rejects.toThrow(/a-module-of-another-build/);
    expect(await recorded()).toEqual(['a-module-of-another-build']);
    // The first start step that writes seeds the rate-limit metadata; the refusal comes before it.
    expect(await policies()).toBe(0);
  });
});

describe('#6899 the migration', () => {
  let pg: Client;
  /**
   * This file drops `installed_modules` inside a transaction, so it needs a database no other test file uses at that moment.
   * It has one: a parallel run gives each worker its own clone of the test template (`DATABASE_URL` is the worker's), and a
   * serial run (`AMALIT_TEST_PARALLEL=0`) runs the files one after the other. `pg` ignores Prisma's `?schema=` parameter, so it is
   * taken out of the URL and set as the search path, as Prisma does (#7717 F5).
   */
  function clientConfig() {
    const url = new URL(process.env.DATABASE_URL!);
    const schema = url.searchParams.get('schema');
    url.searchParams.delete('schema');
    return { connectionString: url.toString(), ...(schema ? { options: `-c search_path=${schema}` } : {}) };
  }
  beforeAll(async () => { pg = new Client(clientConfig()); await pg.connect(); });
  afterAll(async () => { await pg.end(); });

  /** Runs the migration on this database without the table, and rolls everything back. */
  async function migrated(): Promise<string[]> {
    await pg.query('BEGIN');
    try {
      await pg.query('DROP TABLE installed_modules');
      await pg.query(MIGRATION);
      return (await pg.query('SELECT name FROM installed_modules ORDER BY name')).rows.map((r: { name: string }) => r.name);
    } finally {
      await pg.query('ROLLBACK');
    }
  }

  it('records nothing on a database with no user', async () => {
    expect(await db.user.count()).toBe(0);
    expect(await migrated()).toEqual([]);
  });

  it('records every module of 2026-12-21 on a database that has a user, and none added since (#7717 F1)', async () => {
    await db.user.create({ data: { id: generateId(), githubId: 689900, githubUsername: 'installed-modules' } });
    expect(await migrated()).toEqual(MIGRATION_NAMES);
  });

  it('counts a deleted user too: the database was in use', async () => {
    await db.user.create({ data: { id: generateId(), githubId: 689901, githubUsername: 'installed-modules-deleted', deletedAt: new Date() } });
    expect(await migrated()).toEqual(MIGRATION_NAMES);
  });
});
