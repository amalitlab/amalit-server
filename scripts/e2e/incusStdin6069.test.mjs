// #6069: `incus launch` reads instance configuration from stdin when stdin is
// not a terminal, and waits for EOF before it does anything. Run from an agent
// or CI shell whose stdin is a pipe that never closes, `stack.sh up` hung there
// forever: no instance, no operation, no error. Every incus call on the up path
// that is not meant to consume stdin now takes it from /dev/null.
//
// The fake incus below behaves like the real client on that point: `launch`
// with a stdin that is not /dev/null reads it to EOF. It also records, for each
// call, where its stdin pointed, so a call that still inherits the caller's
// pipe is named.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./stack.sh', import.meta.url));
const HANG_MS = 20_000;

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'hadron-e2e-6069-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const log = join(root, 'calls');
  writeFileSync(log, '');
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const envFile = join(root, 'private.env');
  writeFileSync(envFile, 'MOCK=1\n', { mode: 0o600 });
  // Each line: "<stdin target> incus <args>". `compose up` succeeds and the
  // bridge-address probe prints nothing, so `stack.sh up` reaches its last incus
  // call and stops at "No QA bridge address", before the forwarder starts. The
  // DNS probe fails until the guard has seeded a resolver, so the seed call runs.
  const seeded = join(root, 'seeded');
  writeFileSync(join(bin, 'incus'), `#!/bin/sh
stdin=$(readlink /proc/$$/fd/0 2>/dev/null || echo unknown)
printf '%s incus %s\\n' "$stdin" "$*" >> '${log}'
case "$1" in
info) exit 1 ;;
launch) [ "$stdin" = /dev/null ] || cat >/dev/null; exit 0 ;;
exec)
  case "$*" in
    *" getent hosts "*) [ -e '${seeded}' ] ;;
    *"nameserver 1.1.1.1"*) : > '${seeded}' ;;
  esac ;;
*) exit 0 ;;
esac
`, { mode: 0o700 });
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { root, bin, envFile, calls };
}

/** Runs `stack.sh up` with stdin an open pipe that is never written or closed. */
function upWithOpenStdin(s) {
  return new Promise(resolve => {
    const child = spawn('bash', [script, 'up', 'stdin6069', '4991', '4992'], {
      env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, XDG_STATE_HOME: s.root, E2E_BACKEND: 'incus', E2E_PRIVATE_ENV_FILE: s.envFile,
        E2E_DNS_SEED_AFTER: '1', E2E_DNS_POLL_SECONDS: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.resume();
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      resolve({ hung: true, stderr });
    }, HANG_MS);
    child.on('exit', code => { clearTimeout(timer); child.stdin.destroy(); resolve({ hung: false, code, stderr }); });
  });
}

test('up with an open stdin pipe gets past incus launch instead of hanging', { timeout: HANG_MS + 10_000 }, async t => {
  const s = setup(t);
  const r = await upWithOpenStdin(s);
  assert.equal(r.hung, false, `stack.sh up hung with an open stdin pipe; calls:\n${s.calls().join('\n')}`);
  assert(s.calls().some(c => c.includes(' incus launch qa-docker hadron-e2e-stdin6069 ')), 'incus launch must run');
  assert.match(r.stderr, /No QA bridge address/, 'the run must reach the bridge-address probe after compose up');
});

test('no incus call on the up path inherits the caller\'s stdin', { timeout: HANG_MS + 10_000 }, async t => {
  const s = setup(t);
  await upWithOpenStdin(s);
  const consuming = s.calls().filter(c => / incus (info|launch|exec|file push) /.test(c));
  // The calls this run must make, private env file included, so a skipped one
  // cannot pass by absence.
  for (const re of [/ incus info hadron-e2e-stdin6069$/, / incus launch /, / incus file push \S+ hadron-e2e-stdin6069\/opt\/hadron-source\.tar/,
    / incus exec \S+ -- sh -c mkdir -p \/opt\/hadron/, / incus exec \S+ -- docker info/, / incus exec \S+ -- getent hosts /, / incus exec \S+ -- sh -c grep -q "\^nameserver /,
    / incus exec \S+ -- install -d -m 700 /, / incus file push --mode 600 /, / docker compose .* config --quiet/,
    / docker compose .* up --build /, / incus exec \S+ -- ip -4 /]) {
    assert(consuming.some(c => re.test(c)), `missing call ${re}; got:\n${consuming.join('\n')}`);
  }
  const inherited = consuming.filter(c => !c.startsWith('/dev/null '));
  assert.deepEqual(inherited, [], 'these incus calls still read the caller\'s stdin');
});
