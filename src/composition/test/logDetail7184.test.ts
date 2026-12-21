/**
 * amalit-server#7184 — `HADRON_LOG_DETAIL` end to end: with the `db.op` lines on and a logger that throws, the database
 * client still returns every operation's rows (security P3-1, mutant J4: the catch in `writeDbOpLine` removed); and a
 * malformed value refuses boot without echoing it (Blind F8).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { redirectLogOutput } from '../../shared/lib/log/index.js';
import { setLogDetailForTest } from '../../shared/lib/telemetry/jobLine.js';
import { newWorkScope, runInWorkScope } from '../../shared/lib/telemetry/workScope.js';

const undo: Array<() => void> = [];
afterEach(() => { while (undo.length) undo.pop()!(); });

describe('#7184 db.op lines with a logger that throws', () => {
  beforeEach(async () => {
    await cleanDb(db);
    for (const n of [1, 2]) await db.user.create({ data: { id: generateId(), githubId: 718400 + n, githubUsername: `detail-${n}` } });
  });

  it('every operation still returns its rows, inside a work scope and outside one', async () => {
    undo.push(setLogDetailForTest('statements'));
    let threw = 0;
    undo.push(redirectLogOutput(() => { threw++; throw new Error('stdout gone'); }, 'info'));

    const users = await db.user.findMany({ where: { githubUsername: { startsWith: 'detail-' } }, orderBy: { githubId: 'asc' } });
    expect(users.map((u) => u.githubUsername)).toEqual(['detail-1', 'detail-2']);
    const rows = await db.$queryRaw<Array<{ n: number }>>`SELECT 1::int AS n`;
    expect(rows).toEqual([{ n: 1 }]);
    const scope = newWorkScope('graphql');
    const counted = await runInWorkScope(scope, () => db.user.count({ where: { githubUsername: { startsWith: 'detail-' } } }));
    expect(counted).toBe(2);
    // The lines were attempted, one per operation, and each one threw.
    expect(threw).toBeGreaterThanOrEqual(3);
  });
});

const MARKER = 'detail99x';

describe('#7184 boot', () => {
  // As #5009's boot test: the child boots a real server against this worker's database; start it from an empty one.
  beforeAll(async () => { await cleanDb(db); });
  const boot = (value: string) => new Promise<{ code: number | null; out: string }>((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { createServer } from ${JSON.stringify(resolve('src/composition/server.ts'))};
      await createServer();
      console.log('BOOTED');
      process.exit(0);
    `], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', HADRON_LOG_DETAIL: value },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { out += String(d); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); fail(new Error(`boot timed out: ${out.slice(-500)}`)); }, 60_000);
    child.once('error', (e) => { clearTimeout(timer); fail(e); });
    child.once('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });

  it('a malformed HADRON_LOG_DETAIL refuses boot without echoing it', async () => {
    const { code, out } = await boot(MARKER);
    expect(out).not.toContain('BOOTED');
    expect(code).not.toBe(0);
    expect(out).toContain('HADRON_LOG_DETAIL must be');
    expect(out).not.toContain(MARKER);
  }, 70_000);

  it('statements boots', async () => {
    const { code, out } = await boot('statements');
    expect(out).toContain('BOOTED');
    expect(code).toBe(0);
  }, 70_000);
});
