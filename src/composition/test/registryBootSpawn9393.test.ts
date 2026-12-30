/**
 * amalit-server#9393 — the boot check of #8924 as a real production start: a spawned `createServer` with the registry settings
 * unset refuses when the database holds a receipt or an open claim, names the three settings and no value, and boots when it holds
 * none. The in-process tests (`registryBootCheck.test.ts`) call the function; this one proves `createServer` runs it under
 * `NODE_ENV=production`, where the refusal throws.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';

const MARKER = 'tok9393-must-not-be-echoed';

beforeEach(async () => { await cleanDb(db); });
afterEach(async () => { await cleanDb(db); });

const boot = () => new Promise<{ code: number | null; out: string }>((done, fail) => {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { createServer } from ${JSON.stringify(resolve('src/composition/server.ts'))};
    await createServer();
    console.log('BOOTED');
    process.exit(0);
  `], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'production', BASE_URL: 'https://server.example.test', FRONTEND_URL: 'https://portal.example.test', REGISTRY_URL: '', REGISTRY_SERVER_ID: '', REGISTRY_SERVER_KEYRING: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { out += String(d); });
  const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`boot timed out: ${out.slice(-500)}`)); }, 90_000);
  child.once('error', (e) => { clearTimeout(timer); fail(e); });
  child.once('close', (code) => { clearTimeout(timer); done({ code, out }); });
});

describe('#8924 production boot with no registry settings', () => {
  it('refuses with an open claim in the database, names the three settings and echoes no value', async () => {
    await db.registryClaim.create({ data: { reservation: MARKER, name: 'bootspawn9393', kind: 'user' } });
    const { code, out } = await boot();
    expect(out).not.toContain('BOOTED');
    expect(code).not.toBe(0);
    expect(out).toContain('joined the registry');
    for (const name of ['REGISTRY_URL', 'REGISTRY_SERVER_ID', 'REGISTRY_SERVER_KEYRING']) expect(out).toContain(name);
    expect(out).not.toContain(MARKER);
  }, 100_000);

  it('does not refuse for the registry when the database holds no receipt and no claim', async () => {
    const { code, out } = await boot();
    expect(out).not.toContain('joined the registry');
    expect(code).toBe(0);
    expect(out).toContain('BOOTED');
  }, 100_000);
});
