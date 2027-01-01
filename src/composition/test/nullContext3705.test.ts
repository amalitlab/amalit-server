/** #3705: tree-level type honesty, plus a real planted-cast control. */
import { expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve('scripts/check-null-context.mjs');
function check(root = resolve('src'), { checker = script, timeout = 20_000 } = {}) {
  const result = spawnSync(process.execPath, [checker, '--root', root], {
    encoding: 'utf8', timeout, killSignal: 'SIGKILL',
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === 'ETIMEDOUT' || result.signal) {
    throw new Error(
      `${checker} failed (timeout ${timeout} ms; ${[error?.code, result.signal].filter(Boolean).join(', ')})` +
      `\nstdout: ${result.stdout ?? ''}\nstderr: ${result.stderr ?? ''}`,
      { cause: error },
    );
  }
  return result;
}
it('the production tree has no literal-null Context cast', () => {
  const result = check();
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
}, 30_000);
it.each([
  '({ db, userId: null }) as Context',
  '({ db, userId: null }) as unknown as Context',
  `({ db, ['userId']: (null) }) as unknown as Context`,
])('rejects a planted production cast: %s', expression => {
  const root = mkdtempSync(join(tmpdir(), 'null-context3705-'));
  try {
    writeFileSync(join(root, 'production.ts'), `const context = ${expression};`);
    const result = check(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('production.ts:1: null userId cast to Context');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it('ignores test-only casts, prose, other row types, and honest user contexts', () => {
  const root = mkdtempSync(join(tmpdir(), 'null-context3705-'));
  try {
    writeFileSync(join(root, 'production.ts'), `
      // ({ userId: null }) as Context
      const prose = '({ userId: null }) as Context';
      const row = ({ userId: null }) as Row;
      const ctx = ({ userId: undefined }) as Context;
    `);
    writeFileSync(join(root, 'defense.test.ts'), 'const ctx = ({ userId: null }) as unknown as Context;');
    expect(check(root).status).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('bounds and reaps a hanging checker with a named diagnostic', async () => {
  const root = mkdtempSync(join(tmpdir(), 'null-context6687-'));
  const checker = join(root, 'hanging-checker.cjs');
  const pidFile = join(root, 'child.pid');
  writeFileSync(checker, `
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setInterval(() => {}, 1_000);
  `);
  // Independent of Vitest's blocked event loop: even the red, unbounded helper is safe.
  const watchdog = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    setTimeout(() => {
      const raw = fs.readFileSync(process.argv[1], 'utf8');
      const pid = Number(raw);
      if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(pid) || pid <= 1) process.exit(2);
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }, 5_000);
  `, pidFile], { stdio: 'ignore' });
  const watchdogClosed = new Promise<void>((resolve, reject) => {
    watchdog.once('error', reject);
    watchdog.once('close', () => resolve());
  });
  const timeout = 1_000;
  const started = performance.now();
  try {
    expect(() => check(root, { checker, timeout })).toThrow(
      new RegExp(`${checker}.*${timeout} ms.*ETIMEDOUT.*SIGKILL`),
    );
    expect(performance.now() - started).toBeLessThan(timeout + 2_500);
  } finally {
    if (watchdog.pid && Number.isSafeInteger(watchdog.pid) && watchdog.pid > 1) watchdog.kill('SIGKILL');
    await watchdogClosed;
    try {
      const raw = readFileSync(pidFile, 'utf8');
      const pid = Number(raw);
      expect(raw).toMatch(/^[1-9][0-9]*$/);
      expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
      expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 10_000);

it('names a termination signal and preserves the checker output', () => {
  const root = mkdtempSync(join(tmpdir(), 'null-context6687-signal-'));
  const checker = join(root, 'signalled-checker.cjs');
  try {
    writeFileSync(checker, `
      require('node:fs').writeSync(1, 'fixture stdout');
      require('node:fs').writeSync(2, 'fixture stderr');
      process.kill(process.pid, 'SIGTERM');
    `);
    expect(() => check(root, { checker })).toThrow(
      `${checker} failed (timeout 20000 ms; SIGTERM)\nstdout: fixture stdout\nstderr: fixture stderr`,
    );
  } finally { rmSync(root, { recursive: true, force: true }); }
});
