import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const baseline = readFileSync(new URL('../../.github/scripts/migration-baseline.sh', import.meta.url), 'utf8');

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
// Each fixture commit carries its own migration directory and its own post-push.sql, so what the baseline seeded and which
// SQL it replayed says which commit it took them from. `candidate-only` exists only on the PR side (the checked-out tree).
const migrationSql = (label) => `-- ${label} migration\n`;
const BASE_ONLY = { main: 'main-only', pinned: 'pinned-only' };

function run(t, baseRef) {
  const root = mkdtempSync(join(tmpdir(), 'hadron-migration-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'Synthetic fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.hooksPath', join(root, 'no-hooks'));
  mkdirSync(join(repo, 'prisma', 'migrations', 'seed'), { recursive: true });
  writeFileSync(join(repo, 'prisma', 'migrations', 'seed', 'migration.sql'), '-- fixture\n');
  const schema = join(repo, 'prisma', 'schema.prisma');
  let previous = null;
  for (const [label, ref] of [['main', 'main'], ['pinned', 'pinned-fixture'], ['candidate', null]]) {
    writeFileSync(schema, label);
    writeFileSync(join(repo, 'prisma', 'post-push.sql'), `-- post-push ${label}\n`);
    if (previous) rmSync(join(repo, 'prisma', 'migrations', `${previous}-only`), { recursive: true, force: true });
    mkdirSync(join(repo, 'prisma', 'migrations', `${label}-only`), { recursive: true });
    writeFileSync(join(repo, 'prisma', 'migrations', `${label}-only`, 'migration.sql'), migrationSql(label));
    previous = label;
    git('add', '.'); git('commit', '-qm', `${label} fixture`);
    if (ref) git('update-ref', `refs/remotes/origin/${ref}`, 'HEAD');
  }
  // Redirect only the fixed stash directory; run the actual baseline selection,
  // Git checkout, copies, migration checksum loop and candidate restoration.
  assert.ok(baseline.includes('/tmp/pr-prisma'));
  const script = join(root, 'baseline.sh');
  writeFileSync(script, baseline.replaceAll('/tmp/pr-prisma', join(root, 'stash')));
  const observed = join(root, 'observed');
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\ncat prisma/schema.prisma > "$BASELINE_OBSERVED"\n', { mode: 0o755 });
  // The psql stub records every call it receives: one record per call, each argument on its own line after a CALL marker,
  // and, for `-f <file>`, the file's content AT THE MOMENT of the call (which tree's SQL the baseline replayed).
  const psqlLog = join(root, 'psql.log');
  writeFileSync(join(bin, 'psql'), [
    '#!/bin/sh',
    'printf "CALL\\n" >> "$BASELINE_PSQL"',
    'prev=""',
    'for a in "$@"; do',
    '  printf "ARG %s\\n" "$a" >> "$BASELINE_PSQL"',
    '  if [ "$prev" = "-f" ]; then printf "FILE %s\\n" "$(cat "$a")" >> "$BASELINE_PSQL"; fi',
    '  prev="$a"',
    'done',
    'exit 0', ''].join('\n'), { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: 'synthetic-unused', BASELINE_OBSERVED: observed, BASELINE_PSQL: psqlLog };
  delete env.GITHUB_BASE_REF;
  if (baseRef !== undefined) env.GITHUB_BASE_REF = baseRef;
  const result = spawnSync('bash', [script], { cwd: repo, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return {
    ...result, observed: existsSync(observed) ? readFileSync(observed, 'utf8') : null, restored: readFileSync(schema, 'utf8'),
    psql: existsSync(psqlLog) ? parsePsqlLog(readFileSync(psqlLog, 'utf8')) : [],
    migrationsAfter: (name) => { const f = join(repo, 'prisma', 'migrations', name, 'migration.sql'); return existsSync(f) ? readFileSync(f, 'utf8') : null; },
  };
}

/** The stub's log as calls: { args: string[], file?: string }. An argument may itself span lines (the SQL text of `-c`). */
function parsePsqlLog(text) {
  const calls = [];
  for (const record of text.split(/^CALL\n/m).slice(1)) {
    const call = { args: [], file: undefined };
    for (const part of record.split(/^(?=ARG |FILE )/m)) {
      if (part.startsWith('ARG ')) call.args.push(part.slice(4).replace(/\n$/, ''));
      else if (part.startsWith('FILE ')) call.file = part.slice(5).replace(/\n$/, '');
    }
    calls.push(call);
  }
  return calls;
}
/** The migrations the baseline seeded: name -> checksum, read from the INSERT statements it sent to psql. */
const seeded = (calls) => calls.flatMap((c) => c.args)
  .map((a) => /INSERT INTO "_prisma_migrations"[\s\S]*VALUES \(gen_random_uuid\(\)::text, '([0-9a-f]{64})', now\(\), '([^']+)', 1\);/.exec(a))
  .filter(Boolean).map((m) => [m[2], m[1]]);

test('migration baseline uses the fetched PR base and restores the candidate tree', (t) => {
  const result = run(t, 'pinned-fixture');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.observed, 'pinned');
  assert.equal(result.restored, 'candidate');
});

for (const baseRef of [undefined, '']) {
  test(`migration baseline falls back to main with ${baseRef === undefined ? 'no' : 'empty'} PR base`, (t) => {
    const result = run(t, baseRef);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.observed, 'main');
    assert.equal(result.restored, 'candidate');
  });
}

test('a missing PR base refuses before baseline execution and preserves the candidate', (t) => {
  const result = run(t, 'missing-fixture');
  assert.notEqual(result.status, 0);
  assert.equal(result.observed, null);
  assert.equal(result.restored, 'candidate');
});

// What the baseline SENT to psql (the stub's input), not only what it left behind. The four cases above pin the selection and
// the restoration; these pin the seeding itself.
test('the baseline replays the base post-push SQL first, then seeds exactly the base migrations with their checksums', (t) => {
  const result = run(t, 'pinned-fixture');
  assert.equal(result.status, 0, result.stderr);
  const [first, second, ...inserts] = result.psql;
  // The invariants file of the BASE (not the PR's), under ON_ERROR_STOP, before anything is marked applied.
  assert.deepEqual(first.args, ['synthetic-unused', '-v', 'ON_ERROR_STOP=1', '-f', 'prisma/post-push.sql']);
  assert.equal(first.file, '-- post-push pinned');
  assert.equal(second.args[0], 'synthetic-unused');
  assert.match(second.args[2], /CREATE TABLE IF NOT EXISTS "_prisma_migrations"/);
  for (const call of inserts) assert.equal(call.args[0], 'synthetic-unused');
  assert.deepEqual(seeded(result.psql), [
    [BASE_ONLY.pinned, sha256(migrationSql('pinned'))],
    ['seed', sha256('-- fixture\n')],
  ]);
  assert.equal(inserts.length, 2);
});

test('with no PR base the main baseline is what gets seeded', (t) => {
  const result = run(t, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.psql[0].file, '-- post-push main');
  assert.deepEqual(seeded(result.psql), [
    [BASE_ONLY.main, sha256(migrationSql('main'))],
    ['seed', sha256('-- fixture\n')],
  ]);
});

test('a migration directory that exists only on the PR side is never marked applied, and is back for the deploy', (t) => {
  const result = run(t, 'pinned-fixture');
  assert.equal(result.status, 0, result.stderr);
  // The PR tree carries `candidate-only`; the base does not. Seeded as applied, `migrate deploy` would no-op on it.
  assert.equal(seeded(result.psql).some(([name]) => name === 'candidate-only'), false);
  assert.equal(result.psql.some((c) => c.args.some((a) => a.includes('candidate-only'))), false);
  assert.equal(result.migrationsAfter('candidate-only'), migrationSql('candidate'));
  assert.equal(result.migrationsAfter(BASE_ONLY.pinned), null, 'the base-only directory does not stay behind in the PR tree');
});

test('a missing PR base sends nothing to psql', (t) => {
  const result = run(t, 'missing-fixture');
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.psql, []);
});
