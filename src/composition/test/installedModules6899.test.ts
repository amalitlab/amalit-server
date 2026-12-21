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
/** The modules of 2026-12-21, which the migration records. Like the migration, this list never changes. */
const MIGRATED = ['analytics', 'auth', 'billing', 'chatbot', 'core', 'fed', 'gh', 'platform', 'proj', 'specs', 'team'];
const recorded = async () => (await db.installedModule.findMany({ orderBy: { name: 'asc' } })).map((r) => r.name);

beforeEach(async () => { await cleanDb(db); });
afterAll(async () => { await cleanDb(db); });

describe('#6899 the one list of module names', () => {
  it('holds every module folder and tools/gh (as gh), each once', () => {
    const folders = readdirSync(new URL('../../modules/', import.meta.url), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(existsSync(new URL('../../tools/gh/', import.meta.url))).toBe(true);
    expect(names).toEqual([...folders, 'gh'].sort());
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
  beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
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

  // A module added later is not in the migration: the start check records it.
  it('records the modules of its day on a database that has a user', async () => {
    await db.user.create({ data: { id: generateId(), githubId: 689900, githubUsername: 'installed-modules' } });
    expect(await migrated()).toEqual(MIGRATED);
  });

  it('records no name this build lacks: removing or renaming a module makes every existing database refuse the server', () => {
    expect(MIGRATED.filter((name) => !names.includes(name))).toEqual([]);
  });

  it('counts a deleted user too: the database was in use', async () => {
    await db.user.create({ data: { id: generateId(), githubId: 689901, githubUsername: 'installed-modules-deleted', deletedAt: new Date() } });
    expect(await migrated()).toEqual(MIGRATED);
  });
});
