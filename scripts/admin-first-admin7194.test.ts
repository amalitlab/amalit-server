/**
 * hadron-server#7194: the CLI `scripts/admin-first-admin.ts` (`pnpm admin:first-admin`). The contract of the core is
 * pinned in `src/modules/auth/admin/firstAdmin7194.test.ts`; this pins what only the CLI does: it reads
 * `MIGRATE_DATABASE_URL` before `DATABASE_URL`, says which variable it read and never prints its value, exits non-zero
 * on a refusal, and runs against the database it was given.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { db } from '../src/shared/integrations/db/client.js';
import { cleanDb } from '../src/shared/test/helpers.js';
import { generateId } from '../src/shared/lib/id.js';

const root = join(__dirname, '..');
const dbUrl = process.env.DATABASE_URL!;
const MARKER = 'secretmarker7194';

function runCli(args: string[], env: Record<string, string | undefined>) {
  const base = { ...process.env, DATABASE_URL: undefined, MIGRATE_DATABASE_URL: undefined };
  const r = spawnSync(join(root, 'node_modules/.bin/tsx'), ['scripts/admin-first-admin.ts', ...args], {
    cwd: root, env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 120_000,
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const withMarker = (url: string) => `${url}${url.includes('?') ? '&' : '?'}application_name=${MARKER}`;

beforeEach(async () => {
  await cleanDb(db);
});

describe('admin:first-admin CLI', { timeout: 120_000 }, () => {
  it('--help prints the usage and needs no database', () => {
    const r = runCli(['--help'], {});
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Usage:\s+pnpm admin:first-admin --email/);
  });

  it('a missing --email exits 1 with the usage', () => {
    const r = runCli([], { DATABASE_URL: dbUrl });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Specify --email/);
  });

  it('neither URL set exits 1 and writes nothing', () => {
    const r = runCli(['--email', 'a@example.com'], {});
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Neither MIGRATE_DATABASE_URL nor DATABASE_URL is set/);
  });

  it('reads MIGRATE_DATABASE_URL first, names the variable and never prints its value', async () => {
    const id = generateId();
    await db.user.create({ data: { id, email: 'first@example.com', handle: `u${id.slice(-8).toLowerCase()}` } });
    const migrateUrl = withMarker(dbUrl);
    // DATABASE_URL points nowhere: only the owner variable can make this run succeed.
    const r = runCli(['--email', 'first@example.com'], {
      MIGRATE_DATABASE_URL: migrateUrl, DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none',
    });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Using MIGRATE_DATABASE_URL.');
    for (const stream of [r.out, r.err]) {
      expect(stream).not.toContain(MARKER);
      expect(stream).not.toContain(dbUrl);
      expect(stream).not.toContain('127.0.0.1:1');
    }
    expect((await db.user.findUniqueOrThrow({ where: { id } })).roles).toEqual(['ADMIN']);
  });

  it('falls back to DATABASE_URL, names it, and exits 1 on a refusal', async () => {
    const r = runCli(['--email', 'nobody@example.com'], { DATABASE_URL: withMarker(dbUrl) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Using DATABASE_URL.');
    expect(r.err).toMatch(/No user has this email/);
    for (const stream of [r.out, r.err]) expect(stream).not.toContain(MARKER);
  });
  it('a database error prints its kind, not the host or port, and changes nothing', () => {
    const r = runCli(['--email', 'a@example.com'], { MIGRATE_DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/Failed to make the first administrator/);
    expect(r.err).toMatch(/check the user's platform roles/);
    for (const stream of [r.out, r.err]) expect(stream).not.toContain('127.0.0.1:1');
  });
});
