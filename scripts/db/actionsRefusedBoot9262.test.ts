/**
 * amalit-server#9262 (QAAI = A, cor:acl:140:02): a deploy whose code changes a registered action's meaning under its name STOPS, through the
 * real boot path. scripts/docker-start.sh runs unmodified, and so does the real scripts/db/upsert-actions.ts, against this worker's test
 * database; only the steps that have nothing to do with actions are stubbed (generate, migrate, revoke, verify) and the server itself
 * (a marker line instead of `node --import tsx src/composition/index.ts`).
 *
 * The code list is the shipped one; the stored row is made to differ from it, which is what a deploy of a changed definition meets.
 * The boot exits non-zero, never starts the server, names the action and the field once, prints no connection string, and writes
 * nothing (the drifted row and a missing action stay as they were). With the table in step the same boot serves.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { PLATFORM_ACTIONS, upsertPlatformActions } from '../../src/modules/platform/lib/grants/actions.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ENTRYPOINT = join(ROOT, 'scripts/docker-start.sh');
const dir = mkdtempSync(join(tmpdir(), 'actions-boot-'));
const serverLog = join(dir, 'server-started');
const URL_UNDER_TEST = process.env.DATABASE_URL!;

beforeAll(() => {
  const shim = join(dir, 'bin');
  mkdirSync(shim);
  // The shim for `pnpm`: the real upsert script, no-ops for every other boot step.
  writeFileSync(join(shim, 'pnpm'), `#!/bin/sh
case "$*" in
  "prisma generate"|"prisma migrate deploy"|tsx\\ scripts/db/revoke-runtime-migrations.ts|tsx\\ scripts/db/verify-runtime-role.ts) exit 0 ;;
  "tsx scripts/db/upsert-actions.ts") printf 'Done in 215ms using pnpm v11.5.2\\n'; cd "${ROOT}" && exec "${ROOT}node_modules/.bin/tsx" scripts/db/upsert-actions.ts ;;
esac
echo "unexpected pnpm call: $*" >&2; exit 99
`);
  chmodSync(join(shim, 'pnpm'), 0o700);
  writeFileSync(join(shim, 'node'), `#!/bin/sh
if [ "$*" = "--import tsx src/composition/index.ts" ]; then echo started >> "${serverLog}"; exit 0; fi
exec ${process.execPath} "$@"
`);
  chmodSync(join(shim, 'node'), 0o700);
});
afterAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  await restore();
});
beforeEach(async () => { await cleanDb(db); await restore(); });

/** The stored rows back in step with the code list. */
async function restore(): Promise<void> {
  const a = PLATFORM_ACTIONS.find((x) => x.name === 'workers.staff')!;
  await db.$executeRawUnsafe(`UPDATE actions SET summary_template = $2 WHERE name = $1`, a.name, a.summaryTemplate);
  await upsertPlatformActions(db);
}

function boot(databaseUrl = URL_UNDER_TEST) {
  rmSync(serverLog, { force: true });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, DATABASE_URL: databaseUrl, TMPDIR: dir, SERVER_ALLOCATOR: 'system' };
  delete env.MIGRATE_DATABASE_URL;
  delete env.NODE_ENV;
  const run = spawnSync('sh', [ENTRYPOINT], { encoding: 'utf8', env, cwd: ROOT, timeout: 120_000 });
  return { ...run, served: existsSync(serverLog) && readFileSync(serverLog, 'utf8').includes('started') };
}
const rows = () => db.$queryRawUnsafe<Array<{ name: string; xmin: string; summary_template: string }>>(
  `SELECT name, xmin::text AS xmin, summary_template FROM actions ORDER BY name`);

describe('#9262 a changed meaning stops the boot', () => {
  it('in step: the boot runs the upsert as a no-op and serves', async () => {
    const before = await rows();
    const run = boot();
    expect(run.status, run.stderr).toBe(0);
    expect(run.served).toBe(true);
    expect(await rows()).toEqual(before);
  }, 180_000);

  it('a changed meaning: exit non-zero, no server, the action and field named once, no connection string, nothing written', async () => {
    await db.$executeRawUnsafe(`UPDATE actions SET summary_template = 'Staff workers in {app}, earlier wording' WHERE name = 'workers.staff'`);
    await db.$executeRawUnsafe(`DELETE FROM actions WHERE name = 'app.members'`);
    const before = await rows();
    const run = boot();
    expect(run.status).not.toBe(0);
    expect(run.served).toBe(false);
    const refusals = run.stderr.split('\n').filter((l) => l.startsWith('db.actions_upsert.refused'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/^db\.actions_upsert\.refused action=workers\.staff field=summaryTemplate: .*new action with a new name.*nothing was written/);
    expect(run.stderr).not.toContain(URL_UNDER_TEST);
    expect(`${run.stdout}${run.stderr}`).not.toMatch(/postgres(ql)?:\/\//);
    expect(await rows()).toEqual(before); // the drifted row keeps its tuple; app.members is NOT re-inserted
  }, 180_000);

  it('an upsert that fails with no refusal to name (an unreachable database): the boot stops and says what to do, once, with no connection string (#9392)', () => {
    const url = 'postgresql://nobody:secret-pw@127.0.0.1:1/nowhere?connect_timeout=2';
    const run = boot(url);
    expect(run.status).not.toBe(0);
    expect(run.served).toBe(false);
    const lines = run.stderr.split('\n').filter((l) => l.startsWith('db.actions_upsert.no_refusal_named'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('nothing was written');
    expect(lines[0]).toContain('check-action-drift.ts');
    expect(run.stderr).not.toMatch(/secret-pw|postgres(ql)?:\/\//);
    expect(run.stderr).not.toContain('db.actions_upsert.refused action=');
  }, 180_000);

  it('a refusal that names its action does not also print the generic line', async () => {
    await db.$executeRawUnsafe(`UPDATE actions SET summary_template = 'earlier wording' WHERE name = 'workers.staff'`);
    const run = boot();
    expect(run.stderr).toContain('db.actions_upsert.refused action=workers.staff');
    expect(run.stderr).not.toContain('no_refusal_named');
  }, 180_000);
});
