/**
 * hadron-server#8028 gate conditions 2 and 3: the suite stays runnable by the merge train's role (not a superuser, no
 * CREATEROLE, admitted by pg_hba only to its base test database and the databases named under it).
 * - Every database a test creates is named by `scratchDbName` (dbWorkers.ts), under the base. A file that runs
 *   `CREATE DATABASE` without it is refused here, unless it is one of the harness or tool files listed with its reason.
 * - Every skip on the role's capabilities is listed in ROLE_SKIPS (roleCapabilities.ts), one skip site per file.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { scratchDbName, baseDbName } from './dbWorkers.js';
import { ROLE_SKIPS, suiteRoleCapabilities } from './roleCapabilities.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Files that create databases under names of their own, and why that is right for them. */
const OWN_NAMES: Record<string, string> = {
  'src/shared/test/dbWorkers.ts': 'the harness: worker clones and run templates, named under the base by workerDbName and runTemplateDbName',
  'src/shared/test/schemaTemplate.ts': 'the harness: per-schema templates, named under the base by schemaTemplateDbName',
  'src/shared/test/globalSetup.ts': 'the harness: provisions through dbWorkers.ts and schemaTemplate.ts',
  'src/shared/test/pruneLegacyTestDbs.ts': 'the harness: drops legacy clones, creates none',
  'src/shared/test/schemaTemplate8028.test.ts': 'reads the CREATE DATABASE text a fake admin connection is given; creates no database',
  'scripts/db/migration-replay.ts': 'a tool run by the Migration Replay workflow with its own admin URL (MIGRATION_REPLAY_ADMIN_URL), not by the suite',
  'scripts/db/children-parent-plan3315.ts': 'a hand-run script, not run by the suite',
  'scripts/ops/restore-with-rebase.ts': 'an operations tool; its test runs it on private clusters it starts itself',
  'scripts/ops/restoreFixture.ts': 'the private-cluster fixture of restore-with-rebase.test.ts',
  'scripts/ops/restore-with-rebase.test.ts': 'runs on private clusters it starts itself (scripts/ops/privateCluster.ts), never the test cluster',
};

const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|mjs)$/.test(f) && !f.includes('node_modules') && !f.startsWith('generated/'))
    .map((f) => join(dir, f));

describe('#8028: databases a test creates are named under the base', () => {
  it('names a scratch database under the base, outside the worker-clone and template shapes, within 63 bytes', () => {
    const name = scratchDbName('probe', 'hadron_train_test');
    expect(name).toMatch(/^hadron_train_test_xprobe_[0-9a-f]{8}$/);
    expect(scratchDbName('probe')).toMatch(new RegExp(`^${baseDbName()}_xprobe_`));
    // A schema template built on a scratch base (schemaTemplate.test.ts) still fits: <name>_s<16 hex>_build.
    expect(Buffer.byteLength(`${scratchDbName('t1922', 'hadron_train_test')}_s${'0'.repeat(16)}_build`)).toBeLessThanOrEqual(63);
    for (const bad of ['', 'Upper', 'a_b', 'x'.repeat(13)]) expect(() => scratchDbName(bad), bad).toThrow(/tag/);
  });

  it('every file that runs CREATE DATABASE names it with scratchDbName, or is a listed harness or tool file', () => {
    const creating = [...sources('src'), ...sources('scripts')]
      .filter((f) => f !== 'src/shared/test/scratchDatabases8028.test.ts')
      .filter((f) => /CREATE DATABASE/.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(creating.length).toBeGreaterThan(15);
    const unnamed = creating.filter((f) => !(f in OWN_NAMES) && !readFileSync(join(ROOT, f), 'utf8').includes('scratchDbName('));
    expect(unnamed).toEqual([]);
    // The exemptions stay true: each still exists and still creates (or drops) databases.
    expect(Object.keys(OWN_NAMES).filter((f) => !/(CREATE|DROP) DATABASE/.test(readFileSync(join(ROOT, f), 'utf8')))).toEqual([]);
  });
});

describe('#8028: every skip on the role\'s capabilities is listed, one skip site per file', () => {
  const callers = [...sources('src'), ...sources('scripts')]
    .filter((f) => !['src/shared/test/roleCapabilities.ts', 'src/shared/test/scratchDatabases8028.test.ts'].includes(f))
    .filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('suiteRoleCapabilities('));

  // Gate condition 3: in hosted CI none of the listed skips fires, because its role may do everything they need. A CI
  // whose role loses superuser or CREATEROLE turns this red instead of skipping those tests quietly.
  it('in hosted CI the suite role is a superuser, so every listed test runs there', async () => {
    const caps = await suiteRoleCapabilities();
    if (process.env.GITHUB_ACTIONS === 'true') expect(caps).toEqual({ superuser: true, createRole: true });
    expect(ROLE_SKIPS).toHaveLength(10);
  });

  it('the files that ask are exactly the listed ones', () => {
    expect(callers.sort()).toEqual(ROLE_SKIPS.map((s) => s.file).sort());
  });

  it.each(ROLE_SKIPS.map((s) => [s.file, s.needs] as const))('%s has one skip site, on %s', (file, needs) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const sites = text.match(/it\.skipIf\(!caps\.\w+\)|!caps\.\w+\) ctx\.skip\(\)/g) ?? [];
    expect(sites).toHaveLength(1);
    expect(sites[0]).toContain(`caps.${needs}`);
    expect(text).toMatch(/#8028/);
  });
});
