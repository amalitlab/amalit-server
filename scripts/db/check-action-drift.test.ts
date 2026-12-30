/**
 * amalit-server#9262 (QAAI = A, cor:acl:140:02): the READ-ONLY drift check of the stored actions against the code list, which says before
 * a deploy whether it would refuse. Names each drifted action and its fields and each missing one, exits 3 on drift, prints no URL, writes
 * nothing; on a fresh seeded database it finds none.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { PLATFORM_ACTIONS, upsertPlatformActions } from '../../src/modules/platform/lib/grants/actions.js';

const exec = (sql: string, ...params: unknown[]) => db.$executeRawUnsafe(sql, ...params);
const stored = (pattern: string) => db.$queryRawUnsafe<unknown[]>(
  `SELECT name, xmin::text AS xmin, source, parameters, tool, enforcement, issuer_rule, summary_template, max_uses, lifetime_seconds, updated_at
     FROM actions WHERE name LIKE $1 ORDER BY name`, pattern);
async function restore(name: string): Promise<void> {
  const a = PLATFORM_ACTIONS.find((x) => x.name === name)!;
  await exec(`UPDATE actions SET parameters = $2::jsonb, tool = $3, enforcement = $4, issuer_rule = $5, summary_template = $6, max_uses = $7::int,
      lifetime_seconds = $8::int WHERE name = $1`,
  a.name, JSON.stringify(a.parameters), a.tool, a.enforcement, a.issuerRule, a.summaryTemplate, a.maxUses ?? null, a.lifetimeSeconds ?? null);
}
beforeEach(async () => { await cleanDb(db); });
afterAll(async () => { await restore('prod.read'); await restore('memory.write'); await upsertPlatformActions(db); });

describe('#9262 the read-only drift check', () => {
  const run = async (env: NodeJS.ProcessEnv) => {
    const { main } = await import('./check-action-drift.js');
    const lines: string[] = [];
    const code = await main(env, (l: string) => lines.push(l));
    return { code, lines };
  };
  afterEach(async () => { await restore('prod.read'); await restore('memory.write'); });

  it('a fresh seeded database: every action checked, none missing, none drifted (exit 0); the output names no URL', async () => {
    await upsertPlatformActions(db);
    const before = await stored('%');
    const { code, lines } = await run({ DATABASE_URL: process.env.DATABASE_URL });
    expect(code).toBe(0);
    expect(lines).toEqual([`db.actions_drift checked=${PLATFORM_ACTIONS.length} missing=0 drifted=0`]);
    expect(lines.join('\n')).not.toContain(process.env.DATABASE_URL!);
    expect(await stored('%')).toEqual(before);
  });

  it('names each drifted action and its fields and each missing one, exits 3, and writes nothing', async () => {
    await upsertPlatformActions(db);
    await exec(`UPDATE actions SET enforcement = 'SERVER', summary_template = 'Read {target}, {query-shape}' WHERE name = 'prod.read'`);
    await exec(`UPDATE actions SET lifetime_seconds = 60 WHERE name = 'memory.write'`);
    await exec(`DELETE FROM actions WHERE name = 'act.described'`);
    const before = await stored('%');
    const { code, lines } = await run({ DATABASE_URL: process.env.DATABASE_URL });
    expect(code).toBe(3);
    expect(lines).toEqual([
      'db.actions_drift.changed action=memory.write fields=lifetimeSeconds',
      'db.actions_drift.changed action=prod.read fields=enforcement,summaryTemplate',
      'db.actions_drift.missing action=act.described',
      `db.actions_drift checked=${PLATFORM_ACTIONS.length} missing=1 drifted=2`,
    ]);
    expect(await stored('%')).toEqual(before);
    await restore('prod.read'); await restore('memory.write');
    await upsertPlatformActions(db); // put act.described back (with the drift left in place the deploy would refuse)
  });

  // #9392 (LOCAL F3 on #9298): the check promises to read only. The transaction it runs in is read-only (`SET TRANSACTION READ ONLY`), so a
  // write inside it is refused by the database, not just not attempted. Pinned by asking the transaction its mode as the callback ends.
  it('runs in a READ ONLY transaction: the mode of the transaction its read ran in', async () => {
    await upsertPlatformActions(db);
    const modes: string[] = [];
    const real = PrismaClient.prototype.$transaction as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(PrismaClient.prototype, '$transaction').mockImplementation(function (this: unknown, fn: unknown, ...rest: unknown[]) {
      if (typeof fn !== 'function') return real.call(this, fn, ...rest) as never;
      return real.call(this, async (tx: { $queryRaw: (s: TemplateStringsArray) => Promise<Array<{ transaction_read_only: string }>> }) => {
        const result = await (fn as (t: unknown) => Promise<unknown>)(tx);
        modes.push((await tx.$queryRaw`SHOW transaction_read_only`)[0]!.transaction_read_only);
        return result;
      }, ...rest) as never;
    });
    try {
      const { code } = await run({ DATABASE_URL: process.env.DATABASE_URL });
      expect(code).toBe(0);
    } finally { spy.mockRestore(); }
    expect(modes).toEqual(['on']);
  });

  it('a failed check logs a class from a closed set, never the error: an unreachable database is `connect`, the URL is not printed', async () => {
    const url = 'postgresql://nobody:secret-pw@127.0.0.1:1/nowhere?connect_timeout=2';
    const { code, lines } = await run({ DATABASE_URL: url });
    expect(code).toBe(1);
    expect(lines).toEqual(['db.actions_drift_failed class=connect']);
    expect(lines.join('\n')).not.toMatch(/secret-pw|127\.0\.0\.1|postgres/);
  }, 60_000);

  it('the class is one of three words and reads the error\'s kind, not its text', async () => {
    const { errorClass } = await import('./check-action-drift.js');
    const named = (name: string) => Object.assign(new Error('postgresql://u:p@h/db leaked'), { name });
    expect(errorClass(named('PrismaClientInitializationError'))).toBe('connect');
    expect(errorClass(named('PrismaClientKnownRequestError'))).toBe('query');
    expect(errorClass(named('Error'))).toBe('other');
    expect(errorClass('a string')).toBe('other');
  });

  it('the name comparator is a total order: 0 for equal names', async () => {
    const { compareNames } = await import('./check-action-drift.js');
    expect(compareNames('a', 'a')).toBe(0);
    expect(compareNames('a', 'b')).toBe(-1);
    expect(compareNames('b', 'a')).toBe(1);
  });

  it('both sorts of the check use compareNames (the call sites, not only the exported comparator; #9466)', () => {
    const src = readFileSync(fileURLToPath(new URL('./check-action-drift.ts', import.meta.url)), 'utf8');
    expect(src).toContain('.sort((a, b) => compareNames(a.action, b.action))');
    expect(src).toContain('.sort(compareNames)');
    // No third sort with its own inline comparator: every `.sort(` in the file is one of the two above.
    expect(src.split('.sort(').length - 1).toBe(2);
  });

  it('with no database URL it exits 2 and reads nothing', async () => {
    expect(await run({})).toEqual({ code: 2, lines: ['db.actions_drift.database_url_missing'] });
  });
});
