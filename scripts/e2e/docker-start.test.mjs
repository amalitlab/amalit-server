import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('../docker-start.sh', import.meta.url));
const jemallocPath = '/usr/lib/libjemalloc.so.2';
const serve = 'postgresql://hadron_app:serve-fixture-password@db/app';
const owner = 'postgresql://hadron:migrate-fixture-password@db/app';
function boot(t, { migrate = owner, fail = '', noise = false, serving = serve, shell = 'sh', failLine = '', failCode = 'P1001', helperOut = '', helperFailed = '', jemalloc = false, allocator, extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docker-start-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls');
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh
printf '%s|%s|%s|%s|%s\\n' "$*" "$DATABASE_URL" "\${MIGRATE_DATABASE_URL-unset}" "\${AMALIT_MIGRATIONS_REFUSED-unset}" "\${LD_PRELOAD-unset}" >> "$CALL_LOG"
if [ "$*" = "tsx scripts/db/resolve-refused-migrations.ts" ] && [ -n "$HELPER_OUT" ]; then
  printf 'Already up to date\\nDone in 215ms using pnpm v11.5.2\\n'  # pnpm's own stdout banner, as the real one prints it
  printf '%s\\n' "$HELPER_OUT" > "$REFUSED_MIGRATIONS_FILE"; exit 0
fi
if [ "$*" = "tsx scripts/db/resolve-refused-migrations.ts" ] && [ -n "$HELPER_FAILED" ]; then
  printf '%s\\n' "$HELPER_FAILED" > "$FAILED_MIGRATIONS_FILE"; exit 1
fi
if [ "$*" = "$FAIL_STEP" ]; then
  printf '%s\\n' "$DATABASE_URL" >&2
  printf '%s\\n' "Error: \${FAIL_CODE}: \${FAIL_LINE:-fixture connection failure}" >&2
  exit 42
fi
if [ "$NOISE" = yes ]; then printf '%s\\n' "$DATABASE_URL"; fi
`, { mode: 0o700 });
  // #3021: the server must be exec'd as node itself (PID 1 in the container) so SIGTERM reaches src/composition/index.ts's
  // graceful path; a pnpm or tsx-CLI wrapper dies at once and takes the drain with it. Recorded like the pnpm calls.
  writeFileSync(join(dir, 'node'), `#!/bin/sh
if [ "$*" = "--import tsx src/composition/index.ts" ]; then
  printf 'node %s|%s|%s|%s|%s\\n' "$*" "$DATABASE_URL" "\${MIGRATE_DATABASE_URL-unset}" "\${AMALIT_MIGRATIONS_REFUSED-unset}" "\${LD_PRELOAD-unset}" >> "$CALL_LOG"; exit 0
fi
# #7157: the address check imports a .ts file through tsx, which the workflow running this test has not installed;
# Node strips the types itself, so the real check runs unchanged.
if [ "$1 $2 $3" = "--import tsx -e" ]; then : > "$CHECK_LOG"; exec ${process.execPath} --experimental-strip-types --disable-warning=ExperimentalWarning -e "$4"; fi
exec ${process.execPath} "$@"
`, { mode: 0o700 });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, DATABASE_URL: serving,
    TMPDIR: dir, CALL_LOG: log, CHECK_LOG: join(dir, 'address-check'), FAIL_STEP: fail, FAIL_LINE: failLine, FAIL_CODE: failCode, HELPER_OUT: helperOut, HELPER_FAILED: helperFailed, NOISE: noise ? 'yes' : 'no' };
  for (const name of ['NODE_ENV', 'BASE_URL', 'FRONTEND_URL', 'RESEND_API_KEY', 'EMAIL_FROM', 'CONTACT_EMAIL']) delete env[name];
  Object.assign(env, extraEnv);
  delete env.MIGRATE_DATABASE_URL;
  delete env.LD_PRELOAD;
  delete env.SERVER_ALLOCATOR;
  if (allocator !== undefined) env.SERVER_ALLOCATOR = allocator;
  // The library's path is the image's own, so the script is run as a copy that names a path inside this fixture instead.
  const lib = join(dir, 'libjemalloc.so.2');
  if (jemalloc) writeFileSync(lib, '');
  const script = join(dir, 'docker-start.sh');
  const source = readFileSync(entrypoint, 'utf8');
  writeFileSync(script, source.replaceAll(jemallocPath, lib));
  if (serving === null) delete env.DATABASE_URL;
  if (migrate !== undefined && migrate !== null) env.MIGRATE_DATABASE_URL = migrate;
  const run = spawnSync(shell, [script], { encoding: 'utf8', env });
  assert(!readdirSync(dir).some(name => name.startsWith('hadron-start.') || name.startsWith('hadron-failed.') || name.startsWith('hadron-refused.')), 'private startup output was not cleaned up');
  const calls = (() => { try { return readFileSync(log, 'utf8').trim().split('\n').map(row => row.split('|')); } catch { return []; } })();
  return { ...run, calls, lib, addressChecked: existsSync(join(dir, 'address-check')) };
}
function noSecrets(run) {
  for (const secret of [serve, owner, 'serve-fixture-password', 'migrate-fixture-password']) {
    assert(!`${run.stdout}${run.stderr}`.includes(secret), `startup output disclosed a fixture credential`);
  }
}
test('Docker CMD runs the checked-in entrypoint under Doppler and copies its helpers', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY scripts \.\/scripts\//);
  assert.match(dockerfile, /CMD \["doppler", "run", "--", "sh", "scripts\/docker-start.sh"\]/);
});
// amalit-server#9995: tini, from Alpine's package in the image's first `apk add` layer, is PID 1 in front of the unchanged CMD, so
// orphaned processes are reaped. The image's behaviour (reaping, SIGTERM, the refusing start path) is proven on the built image by QA.
test('the image runs tini as PID 1 in front of the unchanged CMD, installed in the first apk layer', () => {
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^RUN apk add --no-cache git curl gnupg tini && \\$/m);
  assert.equal((dockerfile.match(/^ENTRYPOINT /gm) ?? []).length, 1);
  assert.match(dockerfile, /^ENTRYPOINT \["\/sbin\/tini", "--"\]\nCMD \["doppler", "run", "--", "sh", "scripts\/docker-start\.sh"\]$/m);
  assert(!/https?:\/\/\S*tini/i.test(dockerfile), 'tini comes from the package repository, not a download');
});
test('migrates/revokes/verifies as owner, then execs server as serve without migrator secret', t => {
  const run = boot(t);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls.map(row => row[0]), ['prisma generate', 'prisma migrate deploy',
    'tsx scripts/db/revoke-runtime-migrations.ts', 'tsx scripts/db/upsert-actions.ts', 'tsx scripts/db/verify-runtime-role.ts', 'node --import tsx src/composition/index.ts']);
  assert.equal(run.calls[1][1], owner);
  assert.equal(run.calls[2][1], owner);
  // #3668: the platform's actions are written ONLY by this step, as the owner, never by the running server.
  assert.equal(run.calls[3][1], owner);
  assert.equal(run.calls[4][1], owner);
  assert.equal(run.calls[5][1], serve);
  assert.equal(run.calls[5][2], 'unset');
  noSecrets(run);
});
// Epic #7095: Alpine's allocator doubles the CPU of Prisma's engine threads, so the server (and only the server) runs on jemalloc.
test('the image installs jemalloc and the entrypoint names the path it installs to', () => {
  assert.match(readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8'), /^RUN apk add --no-cache jemalloc$/m);
  assert(readFileSync(entrypoint, 'utf8').includes(jemallocPath));
});
test('the server runs on jemalloc and no boot step does', t => {
  const run = boot(t, { jemalloc: true });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.at(-1)[0], 'node --import tsx src/composition/index.ts');
  assert.equal(run.calls.at(-1)[4], run.lib);
  assert(run.calls.slice(0, -1).every(row => row[4] === 'unset'), 'a boot step was preloaded');
  assert.match(run.stdout, /^server\.allocator=jemalloc$/m);
  assert.doesNotMatch(run.stderr, /server\.allocator/, 'an unset SERVER_ALLOCATOR is the normal case and warns of nothing');
});
test('SERVER_ALLOCATOR=system turns jemalloc off without a rebuild', t => {
  const run = boot(t, { jemalloc: true, allocator: 'system' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.at(-1)[4], 'unset');
  assert.match(run.stdout, /^server\.allocator=system$/m);
});
test('a missing library is reported and the server still starts', t => {
  const run = boot(t);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.at(-1)[0], 'node --import tsx src/composition/index.ts');
  assert.equal(run.calls.at(-1)[4], 'unset');
  assert.match(run.stderr, /^server\.allocator\.jemalloc_missing/m);
  assert.match(run.stdout, /^server\.allocator=system$/m);
});
test('an unknown SERVER_ALLOCATOR keeps the default and says so without echoing it', t => {
  const run = boot(t, { jemalloc: true, allocator: 'sytem' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls.at(-1)[4], run.lib);
  assert.match(run.stderr, /^server\.allocator\.unknown_value/m);
  assert(!run.stderr.includes('sytem'));
});
for (const migrate of [null, '']) test(`missing/empty migrator falls back loudly (${JSON.stringify(migrate)})`, t => {
  const run = boot(t, { migrate });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /db\.runtime_role\.owner_serving/);
  assert(run.calls.every(row => row[1] === serve));
  noSecrets(run);
});
for (const step of ['prisma generate', 'prisma migrate deploy', 'tsx scripts/db/revoke-runtime-migrations.ts', 'tsx scripts/db/upsert-actions.ts']) {
  test(`${step} failure stops boot and redacts command output`, t => {
    const run = boot(t, { fail: step });
    assert.notEqual(run.status, 0);
    assert.equal(run.calls.at(-1)?.[0], step);
    assert(!run.calls.some(row => row[0] === 'node --import tsx src/composition/index.ts'));
    noSecrets(run);
  });
}
// #3770: a migration whose preflight refuses on data must not stop boot; everything else still does.
const refusedName = '20261027193000_team_chat_seq_unique';
test('#3770: a refused preflight (P3018) is rolled back as owner, alarmed once, and the server starts', t => {
  const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P3018', helperOut: refusedName });
  assert.equal(run.status, 0, run.stderr);
  const rows = run.calls.map(row => row[0]);
  assert(rows.includes(`prisma migrate resolve --rolled-back ${refusedName}`));
  assert.equal(rows.filter(row => row === 'prisma migrate deploy').length, 1, 'a refusal is not retried in the same boot');
  assert.equal(run.calls.find(row => row[0].startsWith('prisma migrate resolve'))[1], owner);
  assert.equal(run.calls.at(-1)[0], 'node --import tsx src/composition/index.ts');
  assert.equal(run.calls.at(-1)[3], refusedName, 'the server is told which migration was refused');
  assert.equal(run.stderr.match(/^db\.migration\.refused_preflight migration=\S+/gm).length, 1);
  assert.match(run.stderr, new RegExp(`db\\.migration\\.refused_preflight migration=${refusedName} `));
  noSecrets(run);
});
test('#3770: a clean boot passes no refusal to the server, whatever the outside environment says', t => {
  process.env.AMALIT_MIGRATIONS_REFUSED = '20260101000000_outside';
  t.after(() => { delete process.env.AMALIT_MIGRATIONS_REFUSED; });
  const run = boot(t);
  assert.equal(run.calls.at(-1)[3], 'unset');
});
test('#3770: a failure other than P3018/P3009 stops boot even if the ledger names a refused migration', t => {
  const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P1001', helperOut: refusedName });
  assert.notEqual(run.status, 0);
  assert(!run.calls.some(row => row[0].startsWith('prisma migrate resolve') || row[0] === 'node --import tsx src/composition/index.ts'));
  noSecrets(run);
});
test('#3770: a P3018 the ledger does not classify as a refusal (helper prints nothing) stops boot', t => {
  const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P3018' });
  assert.notEqual(run.status, 0);
  assert(!run.calls.some(row => row[0].startsWith('prisma migrate resolve') || row[0] === 'node --import tsx src/composition/index.ts'));
  noSecrets(run);
});
// #3794: a non-refusal ledger failure still stops boot, and now names the migration (name + Prisma code only).
for (const code of ['P3018', 'P3009']) {
  test(`#3794: a ${code} that is not a refusal prints the failed migration's name, stops boot and discloses nothing`, t => {
    const run = boot(t, { fail: 'prisma migrate deploy', failCode: code, helperFailed: refusedName, failLine: 'secret ledger text DROP TABLE x' });
    assert.equal(run.status, 1);
    assert(!run.calls.some(row => row[0].startsWith('prisma migrate resolve') || row[0] === 'node --import tsx src/composition/index.ts'));
    assert.equal(run.stderr.match(/^db\.migration\.failed .*$/gm).join('\n'), `db.migration.failed migration=${refusedName} prisma=${code}`);
    assert(!run.stderr.includes('DROP TABLE'));
    noSecrets(run);
  });
}
test('#3794: every failed migration is named, once each', t => {
  const two = '20261027193000_a\n20261028000000_b';
  const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P3018', helperFailed: two });
  assert.equal(run.status, 1);
  assert.deepEqual(run.stderr.match(/^db\.migration\.failed .*$/gm), ['db.migration.failed migration=20261027193000_a prisma=P3018', 'db.migration.failed migration=20261028000000_b prisma=P3018']);
});
for (const bad of ['x; rm -rf /', '$(id)', '2026_short', '20261027193000_ok/../etc', 'postgresql://u:p@h/db']) {
  test(`#3794: a failed-name line that is not a migration name is never printed (${JSON.stringify(bad)})`, t => {
    const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P3018', helperFailed: bad });
    assert.equal(run.status, 1);
    assert.equal(run.stderr.match(/^db\.migration\.failed/gm), null);
    assert(!run.stderr.includes(bad));
    noSecrets(run);
  });
}
test('#3794: a clean boot prints no failure line', t => {
  const run = boot(t);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr.match(/db\.migration\.failed/g), null);
});
for (const bad of ['x; rm -rf /', '$(id)', '2026_short', '20261027193000_ok\n../../etc']) {
  test(`#3770: a helper line that is not a migration name stops boot (${JSON.stringify(bad)})`, t => {
    const run = boot(t, { fail: 'prisma migrate deploy', failCode: 'P3018', helperOut: bad });
    assert.notEqual(run.status, 0);
    assert(!run.calls.some(row => row[0].startsWith('prisma migrate resolve') || row[0] === 'node --import tsx src/composition/index.ts'));
    noSecrets(run);
  });
}
test('verification is warn-only and follows revoke', t => {
  const run = boot(t, { fail: 'tsx scripts/db/verify-runtime-role.ts' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /db\.runtime_role\.verify_failed/);
  assert.equal(run.calls.at(-1)[0], 'node --import tsx src/composition/index.ts');
  noSecrets(run);
});
test('successful setup command output cannot disclose URLs either', t => {
  // The server is intentionally not noisy: only startup setup output is suppressed.
  const run = boot(t, { noise: true, fail: 'prisma migrate deploy' });
  assert.notEqual(run.status, 0);
  noSecrets(run);
});

test('failed migration reports exit status and Prisma code without raw connection output', t => {
  const run = boot(t, { fail: 'prisma migrate deploy' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /db\.runtime_role\.migrate_failed.*exit=42.*prisma=P1001/);
  noSecrets(run);
});

for (const serving of [null, '']) test(`missing/empty serving DATABASE_URL refuses before any setup (${JSON.stringify(serving)})`, t => {
  const run = boot(t, { serving });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /db\.runtime_role\.database_url_missing/);
  assert.deepEqual(run.calls, []);
  noSecrets(run);
});
test('a P1001 line carrying the URL and password reports only the code', t => {
  const run = boot(t, { fail: 'prisma migrate deploy', failLine: `Can't reach database server at ${owner} (migrate-fixture-password)` });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /^db\.runtime_role\.migrate_failed exit=42 prisma=P1001$/m);
  noSecrets(run);
});

// HUP/QUIT are catchable: an untrapped one kills the shell before the EXIT trap
// runs and leaves the private raw log behind. Deliver each signal to the shell
// while a setup command is mid-flight, release the child, and require the
// conventional status and no leftover startup output. Both dash and the Alpine
// busybox ash are exercised; a shell that is not installed is skipped loudly.
const shells = [['dash', ['dash']], ['busybox-ash', ['busybox', 'sh']]]
  .filter(([, cmd]) => spawnSync('sh', ['-c', `command -v ${cmd[0]}`]).status === 0);
for (const [name, cmd] of shells) {
  for (const [signal, status] of [['HUP', 129], ['QUIT', 131], ['INT', 130], ['TERM', 143]]) {
    test(`${name}: ${signal} during setup exits ${status} and removes the private log`, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'docker-start-signal-'));
      const ready = join(dir, 'ready'), release = join(dir, 'release'), calls = join(dir, 'calls');
      writeFileSync(join(dir, 'pnpm'), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALL_LOG"
printf '%s\\n' "$DATABASE_URL"
: > "$READY"
n=0
while [ ! -e "$RELEASE" ] && [ "$n" -lt 400 ]; do sleep 0.05; n=$((n + 1)); done
`, { mode: 0o700 });
      const child = spawn(cmd[0], [...cmd.slice(1), entrypoint], { stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DATABASE_URL: serve, MIGRATE_DATABASE_URL: owner,
          TMPDIR: dir, CALL_LOG: calls, READY: ready, RELEASE: release } });
      // Bounded cleanup: never leave the shell or its fake setup command running.
      t.after(() => { child.kill('SIGKILL'); writeFileSync(release, ''); rmSync(dir, { recursive: true, force: true }); });
      let output = '';
      child.stdout.on('data', d => { output += d; });
      child.stderr.on('data', d => { output += d; });
      const exited = new Promise(resolve => child.on('exit', (code, sig) => resolve({ code, sig })));
      for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise(r => setTimeout(r, 25));
      assert(existsSync(ready), 'setup command never started');
      assert(readdirSync(dir).some(n => n.startsWith('hadron-start.')), 'private log should exist mid-setup');
      child.kill(`SIG${signal}`);
      writeFileSync(release, '');
      const { code, sig } = await Promise.race([exited, new Promise((_, rej) => setTimeout(() => rej(new Error('shell did not exit')), 10000))]);
      assert.equal(sig, null, `shell died on the signal instead of trapping it`);
      assert.equal(code, status);
      assert(!readdirSync(dir).some(n => n.startsWith('hadron-start.')), 'private startup output was not cleaned up');
      assert(!output.includes('fixture-password'), 'startup output disclosed a fixture credential');
      assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 1, 'boot continued after the signal');
    });
  }
}
test('the signal lifecycle tests ran under at least dash', () => {
  assert(shells.some(([name]) => name === 'dash'), 'dash is required for the entrypoint shell checks');
});

// #7157: a production deploy missing its own addresses stops before it touches the schema (the same check the server runs at start, #7110).
test('production without its addresses stops before any step, migrations included, and names what is missing', t => {
  const run = boot(t, { extraEnv: { NODE_ENV: 'production', RESEND_API_KEY: 'fixture-key', FRONTEND_URL: 'https://portal.example.test' } });
  assert.notEqual(run.status, 0);
  assert.deepEqual(run.calls, [], 'a step ran before the address check');
  assert.match(run.stderr, /not set: BASE_URL, EMAIL_FROM, CONTACT_EMAIL\b/);
  assert.match(run.stderr, /^db\.boot\.addresses_missing: no migration ran$/m);
  assert(!run.stderr.includes('fixture-key'), 'the check printed a value');
  noSecrets(run);
});
test('production with its addresses migrates and serves as before', t => {
  const run = boot(t, { extraEnv: { NODE_ENV: 'production', BASE_URL: 'https://api.example.test', FRONTEND_URL: 'https://portal.example.test' } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.calls[0][0], 'prisma generate');
  assert(run.calls.some(row => row[0] === 'prisma migrate deploy'));
  assert.equal(run.addressChecked, true, 'production ran no address check');
});
test('outside production the address check asks for nothing', t => {
  const run = boot(t);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.addressChecked, false, 'the address check ran outside production');
});
