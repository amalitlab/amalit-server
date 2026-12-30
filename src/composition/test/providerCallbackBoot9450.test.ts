/**
 * #9450 (LOCAL F1 on #9455): the start path itself warns. `createServer` is booted in a child process (as `periodGrantBoot5022` does)
 * with a GitHub callback override on another origin than BASE_URL, and the warning line must be on its output; a same-origin
 * override and no override boot quietly. Deleting the `warnProviderCallbackOrigins()` call from `createServer` turns it red.
 */
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const OVERRIDE = 'GITHUB_OAUTH_APP_AUTH_CALLBACK_URL';
const boot = (override: string | undefined) => new Promise<{ code: number | null; out: string }>((done, fail) => {
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', BASE_URL: 'https://new.example.com' };
  if (override === undefined) delete env[OVERRIDE]; else env[OVERRIDE] = override;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { createServer } from ${JSON.stringify(resolve('src/composition/server.ts'))};
    await createServer();
    console.log('BOOTED');
    process.exit(0);
  `], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { out += String(d); });
  const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`boot timed out: ${out.slice(-500)}`)); }, 90_000);
  child.once('error', (e) => { clearTimeout(timer); fail(e); });
  child.once('close', (code) => { clearTimeout(timer); done({ code, out }); });
});

describe('#9450 createServer warns about a provider callback override on another origin', () => {
  it('another origin: boots, and the warning names the provider and both origins', async () => {
    const { code, out } = await boot('https://old.example.com/auth/github/callback?code=SECRET');
    expect(out).toContain('BOOTED');
    expect(code).toBe(0);
    expect(out).toContain('auth.provider_callback_origin_mismatch provider=github override_origin=https://old.example.com base_origin=https://new.example.com');
    expect(out).not.toContain('SECRET');
  }, 120_000);

  it('the same origin and no override boot without the warning', async () => {
    for (const override of ['https://new.example.com/auth/github/callback', undefined]) {
      const { out } = await boot(override);
      expect(out).toContain('BOOTED');
      expect(out).not.toContain('auth.provider_callback_origin_mismatch');
    }
  }, 200_000);
});
