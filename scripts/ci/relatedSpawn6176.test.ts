import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The old pnpm shell assembled the whole selection into one argument. The aggregate
// list exceeds 128 KiB; the individual paths do not.
it('starts the related runner with an aggregate selection exceeding 128 KiB', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'related-6176-'));
  try {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    mkdirSync(join(dir, 'node_modules/vitest'), { recursive: true });
    const watchdog = join(dir, 'scripts/ci/vitest-watchdog.sh');
    copyFileSync(resolve('scripts/ci/vitest-watchdog.sh'), watchdog);
    chmodSync(watchdog, 0o755);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node node_modules/vitest/vitest.mjs run' } }));
    writeFileSync(join(dir, 'node_modules/vitest/vitest.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n");
    const files = Array.from({ length: 2200 }, (_, i) => `src/${String(i).padStart(4, '0')}/${'x'.repeat(65)}.test.ts`);
    const selected = `${files.join('\0')}\0`;
    expect(Buffer.byteLength(selected)).toBeGreaterThan(131072);
    writeFileSync(join(dir, 'selected-tests.txt'), selected);
    const result = spawnSync(process.execPath, [resolve('scripts/ci/run-related-tests.mjs'), '1', '10', '--testTimeout=30000'], {
      cwd: dir, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, ARGV_OUT: join(dir, 'argv.json'), WATCHDOG_MINUTES: '2', WATCHDOG_STEP_TIMEOUT_MINUTES: '3', WATCHDOG_STEP_STARTED_AT: undefined, WATCHDOG_SECONDS_PER_MINUTE: undefined, WATCHDOG_UPTIME_FILE: undefined, npm_config_verify_deps_before_run: 'false' },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr.slice(-2000)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8'))).toEqual(['run', '--shard=1/10', '--testTimeout=30000', ...files]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Linux limits a single argument to 128 KiB; other kernels may not return E2BIG.
it.skipIf(process.platform !== 'linux')('prints the watchdog spawn error when an argument exceeds the Linux limit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'related-error-6176-'));
  try {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    const watchdog = join(dir, 'scripts/ci/vitest-watchdog.sh');
    writeFileSync(watchdog, '#!/bin/sh\nexit 0\n');
    chmodSync(watchdog, 0o755);
    writeFileSync(join(dir, 'selected-tests.txt'), `${'x'.repeat(140000)}\0`);
    const result = spawnSync(process.execPath, [resolve('scripts/ci/run-related-tests.mjs'), '1', '1'], { cwd: dir, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('E2BIG');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A missing watchdog produces a portable spawn error without depending on E2BIG.
it('does not disclose selected paths in a watchdog spawn diagnostic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'related-nopaths-6184-'));
  try {
    const selected = 'src/private-marker-6184.test.ts';
    writeFileSync(join(dir, 'selected-tests.txt'), `${selected}\0`);
    const result = spawnSync(process.execPath, [resolve('scripts/ci/run-related-tests.mjs'), '1', '1'], { cwd: dir, encoding: 'utf8' });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('[related] failed to start watchdog:');
    expect(result.stderr).toContain('ENOENT');
    expect(result.stderr).not.toContain(selected);
    expect(result.stdout).not.toContain(selected);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Exercise the real entry point as well as the argv stand-in. The discovery text
// is pinned to the lockfile's Vitest version; revisit it when upgrading Vitest.
it('the real vitest starts with the large selection', { timeout: 30000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'related-real-vitest-6176-'));
  try {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    const watchdog = join(dir, 'scripts/ci/vitest-watchdog.sh');
    copyFileSync(resolve('scripts/ci/vitest-watchdog.sh'), watchdog);
    chmodSync(watchdog, 0o755);
    symlinkSync(resolve('node_modules/vitest'), join(dir, 'node_modules/vitest'), 'dir');
    writeFileSync(join(dir, 'vitest.config.mjs'), 'export default {};\n');
    const files = Array.from({ length: 2200 }, (_, i) => `src/${String(i).padStart(4, '0')}/${'x'.repeat(65)}.test.ts`);
    writeFileSync(join(dir, 'selected-tests.txt'), `${files.join('\0')}\0`);
    const result = spawnSync(process.execPath, [resolve('scripts/ci/run-related-tests.mjs'), '1', '10', '--passWithNoTests'], {
      cwd: dir, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, WATCHDOG_MINUTES: '2', WATCHDOG_STEP_TIMEOUT_MINUTES: '3', WATCHDOG_STEP_STARTED_AT: undefined, WATCHDOG_SECONDS_PER_MINUTE: undefined, WATCHDOG_UPTIME_FILE: undefined },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr.slice(-2000)).toBe(0);
    expect(result.stdout + result.stderr).toMatch(/No test files found/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
