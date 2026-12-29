// amalit-server#9261: an e2e stack built from a checkout whose files are mode 600 (umask 077) left the stack's s3 exiting 255, because
// the source archive keeps each file's mode, the instance unpacks it as root, and SeaweedFS (not root) cannot read the config that
// compose bind-mounts. The unpacked tree must be world-readable whatever the checkout's modes were.
//
// The fake incus below runs the unpack command stack.sh sends, against a scratch directory standing for /opt. A `tar` wrapper makes
// extraction leave every file mode 600, which is what a mode-600 archive does to a root unpack.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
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
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  // Extraction as a mode-600 archive would leave it. Archive creation (no -x) is untouched.
  writeFileSync(join(bin, 'tar'), `#!/bin/sh
case " $* " in
  *" -xf "*) dest=; prev=; for a in "$@"; do [ "$prev" = -C ] && dest=$a; prev=$a; done
    '${realTar}' "$@" || exit $?
    chmod -R go-rwx "$dest" ;;
  *) exec '${realTar}' "$@" ;;
esac
`, { mode: 0o700 });
  const seeded = join(root, 'seeded');
  writeFileSync(join(bin, 'incus'), `#!/bin/sh
case "$1" in
info) exit 1 ;;
file) if [ "$2" = push ]; then for last; do :; done; cp "$3" '${opt}/hadron-source.tar' 2>/dev/null; fi; exit 0 ;;
exec)
  case "$*" in
    *"mkdir -p /opt/hadron"*) shift 3; cmd=$(printf '%s' "$3" | sed "s#/opt/#${opt}/#g"); sh -c "$cmd" ;;
    *" getent hosts "*) [ -e '${seeded}' ] ;;
    *"nameserver 1.1.1.1"*) : > '${seeded}' ;;
  esac ;;
*) exit 0 ;;
esac
`, { mode: 0o700 });
  spawnSync('bash', [script, 'up', 'modes9261', '4993', '4994'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_STATE_HOME: root, E2E_BACKEND: 'incus', E2E_DNS_SEED_AFTER: '1', E2E_DNS_POLL_SECONDS: '0' },
    stdio: 'ignore', timeout: 60_000,
  });
  const s3 = join(opt, 'hadron/scripts/objectstore/seaweedfs-s3.json');
  assert(existsSync(s3), 'the archive must have been unpacked');
  assert.equal(statSync(s3).mode & 0o044, 0o044, `seaweedfs-s3.json must be group- and world-readable, got ${(statSync(s3).mode & 0o777).toString(8)}`);
  assert.equal(statSync(join(opt, 'hadron/scripts/objectstore')).mode & 0o005, 0o005, 'its directory must be traversable by others');
});
