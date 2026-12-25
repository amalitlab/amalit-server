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
import { scratchDbName, baseDbName, isTestDatabaseName } from './dbWorkers.js';
import { ROLE_SKIPS, suiteRoleCapabilities } from './roleCapabilities.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Files that create databases under names of their own, and why that is right for them. */
const OWN_NAMES: Record<string, string> = {
  'src/shared/test/dbWorkers.ts': 'the harness: worker clones and run templates, named under the base by workerDbName and runTemplateDbName',
  'src/shared/test/schemaTemplate.ts': 'the harness: per-schema templates, named under the base by schemaTemplateDbName',
  'src/shared/test/perWorkerDb.ts': 'the harness: a worker clone through createDatabaseFromTemplate, named by workerDbName',
  'src/shared/test/globalSetup.ts': 'the harness: provisions through dbWorkers.ts and schemaTemplate.ts',
  'src/shared/test/pruneLegacyTestDbs.ts': 'the harness: drops legacy clones, creates none',
  'src/shared/test/schemaTemplate8028.test.ts': 'reads the CREATE DATABASE text a fake admin connection is given; creates no database',
  'scripts/db/migration-replay.ts': 'a tool run by the Migration Replay workflow with its own admin URL (MIGRATION_REPLAY_ADMIN_URL), not by the suite',
  'scripts/db/children-parent-plan3315.ts': 'a hand-run script, not run by the suite',
  'scripts/ops/restore-with-rebase.ts': 'an operations tool; its test runs it on private clusters it starts itself',
  'scripts/ops/restoreFixture.ts': 'the private-cluster fixture of restore-with-rebase.test.ts',
  'scripts/ops/restore-with-rebase.test.ts': 'runs on private clusters it starts itself (scripts/ops/privateCluster.ts), never the test cluster',
  'scripts/ops/restore-with-rebase8419.test.ts': 'runs on a private cluster it starts itself (scripts/ops/privateCluster.ts), never the test cluster',
  'scripts/restore-db-from-remote.sh': 'a hand-run script that restores a dump into a local database of its own',
  'scripts/dev-from-prod-snapshot.sh': 'a hand-run script that builds a dev database from a snapshot',
  'scripts/db/serve-role-lane.sh': 'the serve-role-smoke CI lane, on the CI cluster with its own admin URL, not run by the suite',
};

/** Every source file the suite or the repository's scripts can run (BLIND F3 on #8218: .cjs/.cts/.js and shell too). */
const sources = (dir: string): string[] =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|mts|cts|js|mjs|cjs|sh)$/.test(f) && !f.includes('node_modules') && !f.startsWith('generated/'))
    .map((f) => join(dir, f));

const SELF = 'src/shared/test/scratchDatabases8028.test.ts';

/**
 * Each `CREATE DATABASE` in code (any case, split over lines) whose name is not one `scratchDbName` gave: the name must be
 * `${V}`, `"${V}"` or `${quoteDbIdent(V)}`, with V declared before it as `scratchDbName(...)`, or as a template literal
 * that starts with `${W}` or `${schemaTemplateDbName(_, W)}`, or as `schemaTemplateDbName(_, W)`, W such a name in turn.
 * Lines that are comments are not code. Returns the offending sites as `line: text`.
 */
function unnamedCreates(text: string): string[] {
  const lines = text.split('\n');
  const lineOf = (index: number) => text.slice(0, index).split('\n').length;
  const isComment = (n: number) => /^\s*(\/\/|\*|\/\*|#)/.test(lines[n - 1]);
  const declared = (name: string, before: number, seen = new Set<string>()): boolean => {
    if (seen.has(name)) return false;
    seen.add(name);
    let rhs: string | undefined;
    for (const m of text.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]+)`, 'g'))) {
      if (lineOf(m.index!) < before) rhs = m[1].trim();
    }
    if (rhs === undefined) return false;
    if (/^scratchDbName\(/.test(rhs)) return true;
    const from = rhs.match(/^`\$\{(?:schemaTemplateDbName\([^,()]+,\s*)?(\w+)\)?\}/) ?? rhs.match(/^schemaTemplateDbName\([^,()]+,\s*(\w+)\)/);
    return !!from && declared(from[1], before, seen);
  };
  const out: string[] = [];
  for (const m of text.matchAll(/create\s+database\s+(\S*)/gi)) {
    const at = lineOf(m.index!);
    if (isComment(at)) continue;
    const name = m[1].match(/^(?:"?\$\{(\w+)\}"?|\$\{quoteDbIdent\((\w+)\)\})/);
    const v = name && (name[1] ?? name[2]);
    if (!v || !declared(v, at)) out.push(`${at}: ${lines[at - 1].trim()}`);
  }
  // The harness's own create, dbWorkers.ts createDatabaseFromTemplate(admin, name, template): its name is the second
  // argument (#8218: edgeMarkPlan6720/6795 named their clones by hand through it, and the train's role was refused).
  for (const m of text.matchAll(/\bcreateDatabaseFromTemplate\(\s*[\w!.]+\s*,\s*([^,)]*)/g)) {
    const at = lineOf(m.index!);
    if (isComment(at) || /^\s*(export\s+)?(async\s+)?function\b/.test(lines[at - 1])) continue;
    const v = m[1].trim().match(/^(\w+)$/)?.[1];
    if (!v || !declared(v, at)) out.push(`${at}: ${lines[at - 1].trim()}`);
  }
  return out;
}

/**
 * The skip sites on the role's capabilities in one file (BLIND F4 on #8218): `<it|test|describe|suite>[.x].skipIf(!caps.X)`
 * or `.runIf(caps.X)`, and `... caps.X) ctx.skip()`. Every other use of `caps` must be a hook's `if (!caps.X) return;`
 * (the whole-file skips): anything else, an alias or a destructuring among them, is returned as `other`.
 */
function skipSites(text: string): { sites: string[]; other: string[] } {
  const sites: string[] = [], other: string[] = [];
  const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  for (const m of code.matchAll(/(\b(?:it|test|describe|suite)(?:\.\w+)*\.(?:skipIf\(\s*!\s*|runIf\(\s*)caps\.(\w+)\s*\))|(!\s*caps\.(\w+)\s*\)\s*ctx\.skip\(\))|(if\s*\(\s*!\s*caps\.\w+\s*\)\s*return\s*;)|(\bconst\s+caps\s*=\s*await\s+suiteRoleCapabilities\(\))|(\bcaps\b)/g)) {
    if (m[1]) sites.push(`caps.${m[2]}`);
    else if (m[3]) sites.push(`caps.${m[4]}`);
    else if (m[5] || m[6]) continue;
    else other.push(code.slice(Math.max(0, m.index! - 30), m.index! + 30).replace(/\s+/g, ' '));
  }
  return { sites, other };
}

/** Whether a source spells its own test-database name pattern (#8028 8.F2: the one place is `isTestDatabaseName`). */
function spellsOwnTestDbPattern(text: string): boolean {
  return /\/\^hadron_(?:train_)?test/.test(text);
}

describe('#8028: the inventory checks catch what BLIND F3 and F4 named (AT0.17444.1.2)', () => {
  const ok = "const n = scratchDbName('a');\nawait c.query(`CREATE DATABASE ${quoteDbIdent(n)}`);\n";
  it.each([
    ['lower case', "const n = scratchDbName('a');\nawait c.query(`create database ${quoteDbIdent(n)}`);\nawait c.query(`create database hand_named`);"],
    ['split over lines', "await c.query(`CREATE\n  DATABASE hand_named`);"],
    ['a second, hand-named site', ok + "await c.query(`CREATE DATABASE \"hand_named\"`);"],
    ['a name that is not from the helper', "const n = 'hand_named';\nawait c.query(`CREATE DATABASE \"${n}\"`);"],
    ['a name derived from a hand name', "const n = 'x';\nconst m = `${n}_y`;\nawait c.query(`CREATE DATABASE \"${m}\"`);"],
    ['a name declared after the site', "await c.query(`CREATE DATABASE \"${n}\"`);\nconst n = scratchDbName('a');"],
    ['a hand name through the harness create', "const name = `em6720_${generateId()}`;\nawait createDatabaseFromTemplate(admin, name, template);"],
    ['an expression through the harness create', "await createDatabaseFromTemplate(admin!, `x_${id}`, template);"],
    // #8238 item 1: a block comment that ends before the code on the same line is not a comment line.
    ['code after a block comment', "/* c */ await q(\"create database hand\");"],
    ['a harness create after a block comment', "/* c */ await createDatabaseFromTemplate(admin, 'hand', template);"],
    // item 2: the name is bound by scope, once.
    ['a parameter that shadows a helper name', "const n = scratchDbName('a');\nasync function f(n) { await q(`CREATE DATABASE ${quoteDbIdent(n)}`); }"],
    ['a reassigned helper name', "let n = scratchDbName('a');\nn = 'hand';\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);"],
    ['a helper name reassigned after the site', "let n = scratchDbName('a');\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);\nn = 'hand';"],
    ['a name declared in another block', "{ const n = scratchDbName('a'); }\nawait q(`CREATE DATABASE ${quoteDbIdent(n)}`);"],
    // item 3: creates that do not spell CREATE DATABASE in one piece.
    ['createdb through execFileSync', "execFileSync('createdb', [name]);"],
    ['createdb in a shell line', "createdb hand_named"],
    ['a split string', "await q('CREATE ' + 'DATABASE hand_named');"],
    ['a split template', "await q(`CREATE ` + `DATABASE ${hand}`);"],
    // item 7 F1: the first argument of the harness create is any expression.
    ['a call as the first argument', "const n = 'hand';\nawait createDatabaseFromTemplate(pool.admin(), n, template);"],
    ['a cast as the first argument', "await createDatabaseFromTemplate(admin as Client, `x_${id}`, template);"],
    // item 7 F2: a function line is not a skipped line.
    ['a one-line function body', "function make() { return createDatabaseFromTemplate(admin, 'hand', template); }"],
    // item 7 F3: an alias, and a parameter that shadows a helper name.
    ['an import alias', "import { createDatabaseFromTemplate as mk } from './dbWorkers.js';\nawait mk(admin, 'hand', template);"],
    ['a const alias', "const mk = createDatabaseFromTemplate;\nawait mk(admin, 'hand', template);"],
    ['a parameter that shadows a helper name in a harness create', "const name = scratchDbName('a');\nasync function make(name) { await createDatabaseFromTemplate(admin, name, template); }"],
  ])('refuses %s', (_what, text) => {
    expect(unnamedCreates(text)).not.toEqual([]);
  });

  it('admits what is not a create: comments, the definition of the harness create, shared names and inner uses', () => {
    for (const text of [
      '/* CREATE DATABASE hand */ const x = 1;',
      '/*\n * createdb hand\n */\nconst x = 1;',
      "export async function createDatabaseFromTemplate(admin: Client, name: string, template: string) { await admin.query('x'); }",
      "const a = scratchDbName('a');\nit('1', async () => { const n = scratchDbName('b'); await q(`CREATE DATABASE ${n}`); });\nit('2', async () => { const n = scratchDbName('c'); await q(`CREATE DATABASE ${n}`); });",
      "const n = scratchDbName('a');\nfunction f() { return q(`CREATE DATABASE ${quoteDbIdent(n)}`); }",
      "import { createDatabaseFromTemplate as mk } from './dbWorkers.js';\nconst name = scratchDbName('a');\nawait mk(pool.admin(), name, template);",
      "# createdb is a comment in a shell file\necho ok",
    ]) expect(unnamedCreates(text), text).toEqual([]);
  });

  it('admits a helper name through the harness create', () => {
    expect(unnamedCreates("const name = scratchDbName('em6720');\nawait createDatabaseFromTemplate(admin!, name, template);")).toEqual([]);
  });

  it('admits a helper name, a name under one, a schema template under one, and comments', () => {
    expect(unnamedCreates(ok + "const b = `${n}_bad`;\nawait c.query(`CREATE DATABASE ${b}`);\nconst t = `${schemaTemplateDbName(fp, n)}_build`;\nawait c.query(`CREATE DATABASE ${quoteDbIdent(t)}`);\n// CREATE DATABASE anything\n * CREATE DATABASE anything")).toEqual([]);
  });

  it.each([
    ['describe.skipIf', "it.skipIf(!caps.createRole)('a', f);\ndescribe.skipIf(!caps.createRole)('b', f);", 2],
    ['an alias', "const cr = caps.createRole;\nit.skipIf(!cr)('a', f);", 0],
    ['runIf and ctx.skip together', "it.runIf(caps.superuser)('a', f);\nbeforeEach((ctx) => { if (!caps.createRole) ctx.skip(); });", 2],
    // #8238 item 1: a block comment that ends before the code is not a comment line.
    ['a skip after a block comment', "/* c */ it.skipIf(!caps.createRole)('a', f);", 1],
  ])('counts every skip site and refuses other uses of caps: %s', (_what, text, n) => {
    const { sites, other } = skipSites(text);
    expect(sites).toHaveLength(n);
    if (n === 0) expect(other).not.toEqual([]);
  });

  // #8238 item 4: `if (!caps.X) return;` in a test body is a skip that reports a pass.
  it.each([
    ['a test body', "it('a', async () => {\n  if (!caps.createRole) return;\n  await f();\n});"],
    ['a test body, braced', "test('a', async () => { if (!caps.createRole) { return; } await f(); });"],
    ['a helper', "async function arrange() { if (!caps.createRole) return; }"],
    ['an alias after a block comment', "/* c */ const cr = caps.createRole;"],
    ['a destructuring', "const { createRole } = caps;"],
  ])('refuses a silent skip in %s', (_what, text) => {
    expect(skipSites(text).other).not.toEqual([]);
  });

  it.each(['beforeAll', 'afterAll', 'beforeEach', 'afterEach'])('admits the guard in %s', (hook) => {
    expect(skipSites(`${hook}(async () => { if (!caps.createRole) return; await f(); });`)).toEqual({ sites: [], other: [] });
  });

  it('a whole-file skip is one site with guarded hooks', () => {
    expect(skipSites("const caps = await suiteRoleCapabilities();\nbeforeEach((ctx) => { if (!caps.createRole) ctx.skip(); });\nbeforeAll(async () => { if (!caps.createRole) return; });")).toEqual({ sites: ['caps.createRole'], other: [] });
  });
});

describe('#8238 item 8.F2: a source that spells its own test-database name pattern is found in any spelling', () => {
  it.each([
    ['a regex literal', "const r = /^hadron_(?:train_)?test/;"],
    ['a group without the non-capturing mark', "const r = /^hadron_(train_)?test/;"],
    ['a wildcard in the middle', "const r = /^hadron_\\w*test/;"],
    ['startsWith', "if (name.startsWith('hadron_test')) return true;"],
    ['startsWith of the train base', "name.startsWith(\"hadron_train_test\")"],
    ['a RegExp built from a string', "new RegExp('^hadron_test(?:_|$)').test(name)"],
    ['a template RegExp', "new RegExp(`^hadron_(?:train_)?test`)"],
  ])('finds %s', (_what, text) => {
    expect(spellsOwnTestDbPattern(text)).toBe(true);
  });

  it.each([
    ['a database URL', "const url = 'postgresql://holger@localhost:5432/hadron_test';"],
    ['a name with the base in it', "const base = 'hadron_train_test';"],
    ['the helper itself', "if (isTestDatabaseName(name)) return;"],
  ])('does not mistake %s for a pattern', (_what, text) => {
    expect(spellsOwnTestDbPattern(text)).toBe(false);
  });
});

describe('#8028: databases a test creates are named under the base', () => {
  it('names a scratch database under the base, outside the worker-clone and template shapes, within 63 bytes', () => {
    const name = scratchDbName('probe', 'hadron_train_test');
    expect(name).toMatch(/^hadron_train_test_xprobe_[0-9a-f]{8}$/);
    expect(scratchDbName('probe')).toMatch(new RegExp(`^${baseDbName()}_xprobe_`));
    // A schema template built on a scratch base (schemaTemplate.test.ts) still fits: <name>_s<16 hex>_build.
    expect(Buffer.byteLength(`${scratchDbName('t1922', 'hadron_train_test')}_s${'0'.repeat(16)}_build`)).toBeLessThanOrEqual(63);
    for (const bad of ['', 'Upper', 'a_b', 'x'.repeat(13)]) expect(() => scratchDbName(bad), bad).toThrow(/tag/);
  });

  it('every CREATE DATABASE outside the listed harness and tool files names a database scratchDbName gave', () => {
    const files = [...sources('src'), ...sources('scripts')].filter((f) => f !== SELF);
    const creating = files.filter((f) => /create\s+database|\bcreateDatabaseFromTemplate\(/i.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(creating.length).toBeGreaterThan(15);
    const unnamed = creating.filter((f) => !(f in OWN_NAMES))
      .flatMap((f) => unnamedCreates(readFileSync(join(ROOT, f), 'utf8')).map((site) => `${f}:${site}`));
    expect(unnamed).toEqual([]);
    // The exemptions stay true: each still exists and still creates (or drops) databases.
    expect(Object.keys(OWN_NAMES).filter((f) => !/(create|drop)\s+database|\bcreateDatabaseFromTemplate\(/i.test(readFileSync(join(ROOT, f), 'utf8')))).toEqual([]);
  });
});

describe('#8028: every skip on the role\'s capabilities is listed, one skip site per file', () => {
  const callers = [...sources('src'), ...sources('scripts')]
    .filter((f) => !['src/shared/test/roleCapabilities.ts', SELF].includes(f))
    .filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('suiteRoleCapabilities('));

  // Gate condition 3: in hosted CI none of the listed skips fires, because its role may do everything they need. A CI
  // whose role loses superuser or CREATEROLE turns this red instead of skipping those tests quietly.
  it('in hosted CI the suite role is a superuser, so every listed test runs there', async () => {
    const caps = await suiteRoleCapabilities();
    if (process.env.GITHUB_ACTIONS === 'true') expect(caps).toEqual({ superuser: true, createRole: true });
    expect(ROLE_SKIPS).toHaveLength(14);
  });

  it('the files that ask are exactly the listed ones', () => {
    expect(callers.sort()).toEqual(ROLE_SKIPS.map((s) => s.file).sort());
  });

  it.each(ROLE_SKIPS.map((s) => [s.file, s.needs] as const))('%s has one skip site, on %s', (file, needs) => {
    const text = readFileSync(join(ROOT, file), 'utf8');
    const { sites, other } = skipSites(text);
    expect(other).toEqual([]);
    expect(sites).toEqual([`caps.${needs}`]);
    expect(text).toMatch(/#8028/);
  });
});

// Colette's QA FAIL at ffd9c5aa (AT0.17444.1.12): two guards that refuse to touch anything but a test database named
// only `hadron_test`, so they refused the train's `hadron_train_test_<fp>`. A guard asks the one helper instead.
describe('#8028: a guard knows the train\'s test databases as test databases', () => {
  it('both bases and the databases named under them are test databases; nothing else is', () => {
    for (const name of ['hadron_test', 'hadron_test_s0123456789abcdef', 'hadron_test_rabc_p1_2', 'hadron_train_test',
      'hadron_train_test_s0123456789abcdef', 'hadron_train_test_xprobe_0a1b2c3d']) expect(isTestDatabaseName(name), name).toBe(true);
    for (const name of ['hadron', 'hadron_dev', 'hadron_train', 'hadron_train_empty', 'hadron_testing', 'hadron_train_tests',
      'xhadron_test', 'postgres', '']) expect(isTestDatabaseName(name), name).toBe(false);
  });

  it('no source spells its own test-database name pattern', () => {
    const own = [...sources('src'), ...sources('scripts')]
      .filter((f) => !['src/shared/test/dbWorkers.ts', SELF].includes(f))
      .filter((f) => spellsOwnTestDbPattern(readFileSync(join(ROOT, f), 'utf8')));
    expect(own).toEqual([]);
  });
});
