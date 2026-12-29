// amalit-server#9261: an e2e stack built from a checkout whose files are mode 600 (umask 077) left the stack's s3 exiting 255, because
// the source archive keeps each file's mode, the instance unpacks it as root, and SeaweedFS (not root) cannot read the config that
// compose bind-mounts. The unpacked tree must be world-readable whatever the checkout's modes were.
//
// The fake incus below runs the unpack command stack.sh sends, against a scratch directory standing for /opt. A `tar` wrapper makes
// extraction leave every file mode 600, which is what a mode-600 archive does to a root unpack.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./stack.sh', import.meta.url));

test('the unpacked source is world-readable even when the archive carries mode 600 files', t => {
  const root = mkdtempSync(join(tmpdir(), 'hadron-e2e-9261-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'); mkdirSync(bin);
  const opt = join(root, 'opt'); mkdirSync(opt);
  const realTar = spawnSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
  assert(realTar, 'tar must be on PATH');
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  // Extraction as a mode-600 archive would leave it. Archive creation (no -x) is untouched.
  writeFileSync(join(bin, 'tar'), `#!/bin/sh
case " $* " in
  *" -xf "*) dest=; prev=; for a in "$@"; do [ "$prev" = -C ] && dest=$a; prev=$a; done
    '${realTar}' "$@" || exit $?
    echo "$dest" >> '${root}/extracted'
    chmod -R go-rwx "$dest" ;;
  *) exec '${realTar}' "$@" ;;
esac
`, { mode: 0o700 });
  // The private env file lives OUTSIDE the unpacked tree (private_env_file in stack.sh) and must stay private.
  mkdirSync(join(opt, 'hadron-private'), { mode: 0o700 });
  writeFileSync(join(opt, 'hadron-private/env'), 'SECRET=1\n', { mode: 0o600 });
  const seeded = join(root, 'seeded');
  writeFileSync(join(bin, 'incus'), `#!/bin/sh
case "$1" in
info) exit 1 ;;
file) if [ "$2" = push ]; then cp "$3" '${opt}/hadron-source.tar' || exit 1; fi; exit 0 ;;
exec)
  case "$*" in
    *"mkdir -p /opt/hadron"*) shift 3; cmd=$(printf '%s' "$3" | sed "s#/opt/#${opt}/#g"); sh -c "$cmd" ;;
    *" getent hosts "*) [ -e '${seeded}' ] ;;
    *"nameserver 1.1.1.1"*) : > '${seeded}' ;;
  esac ;;
*) exit 0 ;;
esac
`, { mode: 0o700 });
  const run = spawnSync('bash', [script, 'up', 'modes9261', '4993', '4994'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: root, E2E_BACKEND: 'incus', E2E_DNS_SEED_AFTER: '1', E2E_DNS_POLL_SECONDS: '0' },
    encoding: 'utf8', timeout: 60_000,
  });
  // The run is expected to end at the bridge-address probe, after the unpack; anything else means it never got there.
  assert.equal(run.error, undefined, `stack.sh did not run: ${run.error}`);
  assert.equal(run.signal, null, 'stack.sh was killed');
  assert.match(run.stderr, /No QA bridge address/, `stack.sh must reach the bridge-address probe; stderr:\n${run.stderr}`);
  assert(existsSync(join(root, 'extracted')), 'the tar wrapper never saw the unpack, so the test proves nothing');
  assert.match(readFileSync(join(root, 'extracted'), 'utf8'), /\/hadron\n/, 'the unpack of /opt/hadron must have gone through the wrapper');
  const s3 = join(opt, 'hadron/scripts/objectstore/seaweedfs-s3.json');
  assert(existsSync(s3), 'the archive must have been unpacked');
  // The whole unpacked tree, not one directory.
  const bad = [];
  const walk = dir => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name); const m = statSync(p).mode;
      if (e.isDirectory()) { if ((m & 0o005) !== 0o005) bad.push(`${p} ${(m & 0o777).toString(8)}`); walk(p); } else if ((m & 0o044) !== 0o044) bad.push(`${p} ${(m & 0o777).toString(8)}`);
    }
  };
  walk(join(opt, 'hadron/.'));
  assert.deepEqual(bad, [], 'every unpacked file must be group- and world-readable and every directory traversable');
  assert.equal(statSync(join(opt, 'hadron-private/env')).mode & 0o777, 0o600, 'the private env file outside the tree must stay mode 600');
});
