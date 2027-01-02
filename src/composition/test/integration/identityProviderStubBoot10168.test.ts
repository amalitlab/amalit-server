/**
 * amalit-server#10168: a production server with an identity-provider stand-in configured REFUSES TO BOOT, before any other check and before it listens,
 * so a value that reaches a production server can never redirect a real sign-in. The server is spawned as a child process, as `025-trust-proxy-boot` does:
 * a boot refusal is an unhandled rejection in-process.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');

function boot(env: Record<string, string>): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(join(REPO_ROOT, 'node_modules', '.bin', 'tsx'), ['src/composition/index.ts'], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME,
        DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/__nonexistent__',
        BASE_URL: 'http://127.0.0.1:4000', FRONTEND_URL: 'http://127.0.0.1:5173', RESEND_API_KEY: '', PORT: '0',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = ''; let stderr = '';
    const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
    child.stdout.on('data', (b) => { stdout += b.toString(); });
    child.stderr.on('data', (b) => { stderr += b.toString(); });
    const timer = setTimeout(kill, 120_000);
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
  });
}

describe('#10168: a production boot with an identity-provider stand-in set', () => {
  it.each([
    ['both variables', { E2E_IDENTITY_PROVIDER_STUB: '1', E2E_IDENTITY_PROVIDER_STUB_URL: 'http://127.0.0.1:18700' }],
    ['the address alone', { E2E_IDENTITY_PROVIDER_STUB_URL: 'http://127.0.0.1:18700' }],
  ])('refuses to boot with %s, naming them, and never listens', async (_name, vars) => {
    const result = await boot({ NODE_ENV: 'production', ...vars });
    expect(result.signal).toBeNull();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('Production refuses to boot with');
    expect(result.stderr).toContain('E2E_IDENTITY_PROVIDER_STUB');
    expect(result.stderr).not.toContain('127.0.0.1:18700'); // the refusal names the variables, not the address they held
    expect(result.stdout).not.toMatch(/listening/);
  }, 150_000);
});
