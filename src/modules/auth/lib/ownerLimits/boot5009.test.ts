/** #5009 (Billing A7a): a malformed OWNER_DEFAULT_LIMITS refuses boot without echoing the value. Imports none of the new modules, so it is red on main because main boots. */
import { beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';

const MARKER = 'x7Qmarker';

describe('#5009 boot', () => {
  // #6357: the child boots a real server against this worker's database, with the test keyring from the config. A file
  // that ran earlier in the same worker can have left a rate-limit manifest for another keyring there (its key ids no
  // longer in the environment), and boot then refuses on the rate configuration before it reads OWNER_DEFAULT_LIMITS.
  // Start from an empty database, as every other file that boots a server does.
  beforeAll(async () => { await cleanDb(db); });
  const boot = (value: string) => new Promise<{ code: number | null; out: string }>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import ${JSON.stringify(resolve('src/composition/memoryOnly/fill.ts'))};
      import { createMemoryOnlyServer } from ${JSON.stringify(resolve('src/composition/memoryOnly/server.ts'))};
      await createMemoryOnlyServer();
      console.log('BOOTED');
      process.exit(0);
    `], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', OWNER_DEFAULT_LIMITS: value },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`boot timed out: ${out.slice(-500)}`)); }, 60_000);
    child.once('error', (e) => { clearTimeout(timer); fail(e); });
    child.once('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });

  it('a malformed value refuses boot without echoing it', async () => {
    const { code, out } = await boot(`{"user":{"${MARKER}":1}}`);
    expect(out).not.toContain('BOOTED');
    expect(code).not.toBe(0);
    expect(out).toContain('OWNER_DEFAULT_LIMITS must be');
    expect(out).not.toContain(MARKER);
  }, 70_000);

  it('a valid value boots', async () => {
    const { code, out } = await boot('{"user":{"nodes":5}}');
    expect(out).toContain('BOOTED');
    expect(code).toBe(0);
  }, 70_000);
});
