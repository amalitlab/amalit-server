/**
 * #7697 item 1: a malformed `BASE_URL` is judged when the OAuth routes are mounted, not when `auth/oauth.ts` loads.
 * Loading it is what every entry file that imports auth's manifest (`src/modules/auth/module.ts`, the hand-run scripts) does; the server's
 * start still refuses, because it mounts the routes.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';

const NO_URL_ENV = { NODE_ENV: 'production', JWT_SECRET: 'Fx32-' + 'q'.repeat(27) };

/** A child that does not exit in this time is killed, so the test fails with the child's own error, not with vitest's timeout. */
const CHILD_TIMEOUT_MS = 45_000;
/** The boot child's own limit, well inside the test's 150 s. */
const BOOT_CHILD_TIMEOUT_MS = 90_000;

/** The child's error by its code (ETIMEDOUT, ENOENT...), so a failed spawn is not reported as a timeout. */
function describeSpawnError(error: Error, limitMs: number): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ETIMEDOUT' ? `the child did not exit within its ${limitMs} ms timeout` : `the child failed to run (${code ?? 'no code'}): ${error.message}`;
}

function inChild(script: string, env: Record<string, string>) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), env: { ...process.env, ...NO_URL_ENV, ...env }, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS,
  });
  if (r.error) throw new Error(describeSpawnError(r.error, CHILD_TIMEOUT_MS));
  return r;
}

describe('#7697: BASE_URL is judged at the OAuth mount, not at load', () => {
  // #9733: the boot child reads this worker's database, which an earlier test file may have left holding a registry claim or receipt.
  // In production the start then refuses at the registry boot check, before the routes are mounted. One such leftover is put here, so
  // the boot test proves it does not depend on what ran before it.
  beforeAll(async () => {
    await db.registryClaim.create({ data: { reservation: 'tok-9733', name: 'leftover9733', kind: 'user' } });
  });
  // #9756: only the boot test below removes that claim, so a failed or filtered-out boot test (`-t`) would pass it to the next file.
  afterAll(async () => { await cleanDb(db); });

  it.each(['/', 'https://x.test/path', 'HTTPS://x.test'])('importing the auth manifest and oauth.ts with BASE_URL=%s does not throw', (baseUrl) => {
    const r = inChild(`await import('./src/modules/auth/module.ts'); await import('./src/modules/auth/auth/oauth.ts'); console.log('LOADED');`, { BASE_URL: baseUrl });
    expect(r.stdout + r.stderr).toContain('LOADED');
    expect(r.status).toBe(0);
  }, 60_000);

  it.each(['/', 'https://x.test/path', 'HTTPS://x.test'])('mounting the OAuth routes with BASE_URL=%s refuses, naming BASE_URL', (baseUrl) => {
    const r = inChild(
      `const { buildOAuthRouter } = await import('./src/modules/auth/auth/oauth.ts');
       try { buildOAuthRouter(); console.log('MOUNTED'); } catch (e) { console.log('REFUSED ' + e.message.slice(0, 40)); }`,
      { BASE_URL: baseUrl },
    );
    expect(r.stdout).toContain('REFUSED BASE_URL must be of the form');
    expect(r.stdout).not.toContain('MOUNTED');
  }, 60_000);

  it('mounting with a well-formed or an empty BASE_URL works', () => {
    for (const baseUrl of ['https://x.test', 'http://127.0.0.1:4000', '']) {
      const r = inChild(
        `const { buildOAuthRouter } = await import('./src/modules/auth/auth/oauth.ts'); buildOAuthRouter(); console.log('MOUNTED');`,
        { BASE_URL: baseUrl },
      );
      expect(r.stdout, baseUrl).toContain('MOUNTED');
    }
  }, 3 * CHILD_TIMEOUT_MS + 15_000);

  it('the server still refuses to start on a malformed BASE_URL', async () => {
    // #9733: the database starts empty, as the start of a fresh server would find it, so the refusal is the one for BASE_URL and not the
    // registry boot check's (which stays in play: the child gets no REGISTRY_* settings).
    await cleanDb(db);
    // A cached Cloudflare list, so the start gets past that init (it refuses before the routes without one).
    const cacheDir = mkdtempSync(join(tmpdir(), '7697-boot-'));
    const cachePath = join(cacheDir, 'cloudflare-ips.json');
    writeFileSync(cachePath, JSON.stringify({ ipv4_cidrs: ['173.245.48.0/20'], ipv6_cidrs: ['2400:cb00::/32'], fetched_at: '2026-05-19T00:00:00.000Z' }));
    try {
      expectRefusal(cachePath);
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  }, 150_000);
});

function expectRefusal(cachePath: string): void {
  // The start reads the database before it mounts routes, so the child uses the worker's own test database (process.env.DATABASE_URL).
  const r = spawnSync(`${process.cwd()}/node_modules/.bin/tsx`, ['src/composition/index.ts'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: BOOT_CHILD_TIMEOUT_MS,
    env: {
      ...process.env, ...NO_URL_ENV, BASE_URL: 'https://x.test/path', PORT: '0',
      FRONTEND_URL: 'http://127.0.0.1:5173',
      RESEND_API_KEY: '', CLOUDFLARE_IPS_API_URL: 'http://127.0.0.1:1/this-port-rejects', CLOUDFLARE_IPS_CACHE_PATH: cachePath,
    },
  });
  if (r.error) throw new Error(describeSpawnError(r.error, BOOT_CHILD_TIMEOUT_MS));
  expect(r.status).not.toBe(0);
  expect(r.stderr).toMatch(/BASE_URL must be of the form/);
  expect(r.stdout).not.toMatch(/hadron-server listening/);
}
