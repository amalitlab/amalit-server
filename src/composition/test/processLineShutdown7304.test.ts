/**
 * hadron-server#7304 — the server's own wiring of the `process.minute` line: a booted server starts it, and a SIGTERM
 * writes the time since the last line before the line ends. The real entry point runs as a child process, because the
 * start (`server.ts`) and the stop (`index.ts`) are both left out under `NODE_ENV=test` or live in the entry point.
 * The child lives far less than a minute, so the one line it writes is the one the shutdown flushed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';

/** The background loops the server can be told not to start: none of them is under test. */
const LOOPS_OFF = Object.fromEntries([
  'ACCOUNT_LOGIN_EXPIRY_SWEEP', 'ANON_CLEANUP', 'ASSET_BYTES_SWEEP', 'ASSET_JANITOR', 'ASSET_ORPHAN_SWEEP',
  'ASSET_SCAN_SWEEP', 'CHAT_TOOL_TEARDOWN_SWEEP', 'EMBED_WORKER', 'GRANT_LAPSE_SWEEP', 'MERGE_CONSENT_SWEEP',
  'OAUTH_CLIENT_GC', 'PENDING_EDGE_SWEEP', 'RUN_WORKER', 'SCHEDULER', 'SECRET_SWEEP', 'SESSION_REAPER', 'TASK_MATCHER',
  'TASK_STALL_EVALUATOR', 'USER_DELETION_NOTICES',
].map((name) => [`DISABLE_${name}`, 'true']));

describe('#7304 the server starts the process line and flushes it at shutdown', () => {
  beforeAll(async () => { await cleanDb(db); });

  it('a SIGTERM writes one process.minute line and the server exits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'processline7304-'));
    try {
      const child = spawn(process.execPath, ['--import', 'tsx', resolve('src/composition/index.ts')], {
        cwd: process.cwd(),
        env: {
          ...process.env, ...LOOPS_OFF,
          NODE_ENV: 'development', LOG_LEVEL: 'info', AMALIT_LOG_DETAIL: 'off', PORT: '0',
          AMALIT_PORT_FILE: join(dir, 'port'), STOPPING_DRAIN_WINDOW_MS: '0',
          // Vitest sets BASE_URL to '/', which the server refuses.
          BASE_URL: 'http://127.0.0.1:4000', FRONTEND_URL: 'http://127.0.0.1:5173', RESEND_API_KEY: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let signalled = false;
      const code = await new Promise<number | null>((done, fail) => {
        const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`no exit: ${out.slice(-800)}`)); }, 60_000);
        const onData = (d: unknown) => {
          out += String(d);
          if (!signalled && out.includes('amalit-server listening on')) { signalled = true; child.kill('SIGTERM'); }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.once('error', (e) => { clearTimeout(timer); fail(e); });
        child.once('close', (c) => { clearTimeout(timer); done(c); });
      });
      expect(signalled, out.slice(-800)).toBe(true);
      expect(code, out.slice(-800)).toBe(0);
      expect(out.split('\n').filter((l) => l.includes('"event":"process.minute"'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
});
