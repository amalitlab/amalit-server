/**
 * Spec 025-oauth-for-mcp FR-006 boot-policy integration test.
 *
 * Verifies that the server refuses to start in NODE_ENV=production
 * when Cloudflare's IP-range list cannot be loaded (neither via
 * fetch nor from disk cache). The Vitest in-process runner can't
 * exercise this — `createServer` would throw an unhandled async
 * rejection that crashes the test runner itself — so we spawn the
 * server as a child process and assert on the exit code + stderr.
 *
 * Tasks: T015 per spec-kits tasks.md.
 */

import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** True when the child was killed because `readyWhen` held (the boot had gone as far as the test needs), not by the safety timeout. */
  ready: boolean;
}

/**
 * Spawn `tsx src/index.ts` with the given env overrides and a hard
 * timeout. Returns the captured exit shape. The child inherits the
 * parent's PATH but starts with a fresh env to keep test runs
 * hermetic (we explicitly pass through only what's needed to import
 * the entry point).
 */
// Boot retries can consume ~16.563s before cache fallback, plus module startup.
//
// #9720: a boot that succeeds never exits on its own, so a test that needs one cannot wait for the exit. It passes `readyWhen`, and the child is
// killed as soon as it holds (the boot got as far as the test asserts); `timeoutMs` is then only the safety kill, set far above what a loaded host
// needs (the child took 3 s idle and 12 to 15 s on a host at three times its CPUs; train 428 missed a fixed 25 s at a load average of 21).
// A test that expects the child to exit leaves `readyWhen` out and takes the default safety kill, 120 s as well (#9735: trains 433 and 437 missed
// the old 25 s on the refuse-to-boot case); it ends when the child exits, so a passing run of it is no slower than before.
async function spawnServer(
  env: Record<string, string>,
  timeoutMs = 120_000,
  readyWhen?: (seen: { stdout: string; stderr: string }) => boolean,
): Promise<SpawnResult> {
  // Spawn `tsx` directly via the resolved binary in node_modules. We used to
  // go through `pnpm exec tsx`, but pnpm 10+ runs an implicit `install`
  // before `exec` and the install was failing on this repo's legacy
  // package.json `pnpm` field (warnings + ERR_PNPM_IGNORED_BUILDS), which
  // meant the server never spawned and the stderr assertions matched the
  // pnpm warnings instead of the boot-policy log lines. Bypassing pnpm
  // sidesteps both problems.
  const tsxBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  return new Promise((resolve) => {
    const child = spawn(tsxBin, ['src/composition/index.ts'], {
      cwd: REPO_ROOT,
      env: {
        // Inherit shell essentials so node/pnpm/tsx can resolve.
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        // Pass through everything from .env that index.ts / Prisma /
        // initCloudflareIps need to even start importing. The test
        // env vars below override per-test behavior.
        ...process.env,
        // Inert DATABASE_URL by default — overridable per-test if
        // needed. Prevents any accidental writes against the dev DB
        // if the boot sequence ever ends up reaching Prisma-touching
        // code (today the Cloudflare init throws before that, so
        // this is defense-in-depth).
        DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/__nonexistent__',
        // src/auth/oauth.ts validates BASE_URL at module-import time —
        // without it the child crashes before reaching the Cloudflare
        // init path the boot policy under test exercises.
        BASE_URL: 'http://127.0.0.1:4000',
        // #7110: production also refuses without the portal's address, and without the mail addresses when it can send mail.
        FRONTEND_URL: 'http://127.0.0.1:5173',
        RESEND_API_KEY: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so the kill below reaches tsx's node child too: a grandchild left holding the pipes would keep 'close' from firing.
      detached: true,
    });
    const killGroup = () => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    };

    let stdout = '';
    let stderr = '';
    let ready = false;
    const checkReady = () => {
      if (!ready && readyWhen?.({ stdout, stderr })) {
        ready = true;
        killGroup();
      }
    };
    child.stdout.on('data', (b) => {
      stdout += b.toString();
      checkReady();
    });
    child.stderr.on('data', (b) => {
      stderr += b.toString();
      checkReady();
    });

    const killTimer = setTimeout(killGroup, timeoutMs);

    // 'close', not 'exit': the child is killed once it is ready, and stderr (the cached-list line) must be read to its end first.
    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      resolve({ code, signal, stdout, stderr, ready });
    });
  });
}

describe('#7110: a production server without its own addresses', () => {
  it('refuses to boot, naming each missing variable, before it looks for the proxy ranges', async () => {
    const result = await spawnServer({
      NODE_ENV: 'production', PORT: '0', CLOUDFLARE_IPS_API_URL: 'http://127.0.0.1:1/this-port-rejects',
      FRONTEND_URL: '', RESEND_API_KEY: 'test-key', EMAIL_FROM: '', CONTACT_EMAIL: '',
    });
    expect(result.signal).toBeNull();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Production refuses to boot without its own addresses; not set: FRONTEND_URL, EMAIL_FROM, CONTACT_EMAIL.');
    expect(result.stderr).not.toMatch(/Cloudflare IP ranges/);
    expect(result.stdout).not.toMatch(/amalit-server listening/);
  }, 150_000); // above the 120 s safety kill (#9735): a shorter test timeout would end the test before the kill could matter
});

describe('spec 025 FR-006: trust-proxy boot policy', () => {
  it(
    'refuses to boot in NODE_ENV=production when Cloudflare API + cache both fail',
    async () => {
      // Point the Cloudflare API URL at a route that won't resolve;
      // point the cache at a path that doesn't exist. Result: both
      // failure modes triggered. initCloudflareIps MUST throw, the
      // top-level await in src/index.ts MUST propagate the error,
      // and the process MUST exit non-zero before app.listen runs.
      const emptyCacheDir = mkdtempSync(join(tmpdir(), '025-boot-policy-test-'));
      try {
        const result = await spawnServer({
          NODE_ENV: 'production',
          // amalit-server#8924: a production boot reads two registry tables before it goes on, so it needs a readable database.
          DATABASE_URL: process.env.DATABASE_URL!,
          CLOUDFLARE_IPS_API_URL: 'http://127.0.0.1:1/this-port-rejects',
          CLOUDFLARE_IPS_CACHE_PATH: join(emptyCacheDir, 'nonexistent.json'),
          // Bind a port that we DON'T actually plan to occupy; even if
          // by some bug the server reaches listen(), this surfaces it.
          PORT: '0',
        });

        // Fail closed through the real error, not through our safety timeout.
        expect(result.signal).toBeNull();
        expect(result.code).not.toBeNull();
        expect(result.code).not.toBe(0);

        // stderr carries the diagnostic from initCloudflareIps.
        expect(result.stderr).toMatch(/Failed to load Cloudflare IP ranges/);

        // The "ready" log line MUST NOT appear — if app.listen had
        // run, this would be in stdout.
        expect(result.stdout).not.toMatch(/amalit-server listening/);
      } finally {
        rmSync(emptyCacheDir, { recursive: true, force: true });
      }
    },
    // Generous per-test timeout — child process startup + Prisma
    // generate cost a few seconds before the failure path runs.
    150_000, // above the 120 s safety kill (#9735)
  );

  it(
    'boots successfully in NODE_ENV=production when the disk cache holds a valid list',
    async () => {
      // API unreachable, but the cache file holds a previously-fetched
      // list. The fallback-stale path MUST engage and the fail-closed
      // path MUST NOT trip (per R-4 / Q-025-011).
      //
      // We can't drive the full boot in CI (no DB), but we can pin
      // two positive signals: the fallback-stale warning is emitted
      // (proving the cache path engaged) AND the refuse-to-boot
      // error is absent (proving fail-closed wasn't tripped). Both
      // are checked below.
      const cacheDir = mkdtempSync(join(tmpdir(), '025-boot-policy-test-'));
      const cachePath = join(cacheDir, 'cloudflare-ips.json');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(
        cachePath,
        JSON.stringify({
          ipv4_cidrs: ['173.245.48.0/20'],
          ipv6_cidrs: ['2400:cb00::/32'],
          fetched_at: '2026-05-19T00:00:00.000Z',
        }),
      );
      try {
        const result = await spawnServer({
          NODE_ENV: 'production',
          // amalit-server#8924: a production boot reads two registry tables before it goes on, so it needs a readable database.
          DATABASE_URL: process.env.DATABASE_URL!,
          CLOUDFLARE_IPS_API_URL: 'http://127.0.0.1:1/this-port-rejects',
          CLOUDFLARE_IPS_CACHE_PATH: cachePath,
          PORT: '0',
        }, 120_000, ({ stdout }) => /amalit-server listening/.test(stdout)); // #9720: ready when it listens, killed then; 120 s is only the safety kill

        // The boot went through to listening (the child is killed there), not out through the safety timeout.
        expect(result.ready).toBe(true);
        expect(result.stdout).toMatch(/amalit-server listening/);

        // Positive signal: the fallback-stale warning fires with the
        // cached fetched_at timestamp interpolated. This is the
        // load-bearing assertion that the cache fallback engaged.
        expect(result.stderr).toMatch(
          /Boot fetch failed; using cached list from 2026-05-19T00:00:00\.000Z/,
        );
        // Negative signal: fail-closed path was NOT taken.
        expect(result.stderr).not.toMatch(/Failed to load Cloudflare IP ranges/);
      } finally {
        rmSync(cacheDir, { recursive: true, force: true });
      }
    },
    // #9720: above the 120 s safety kill, so a boot that never gets ready fails on its own assertions and not on the test timeout.
    150_000,
  );
});
