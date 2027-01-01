/**
 * #8827 (#6382 W1): the expand migration refuses with HDPRF (#3770) while any table it locks is busy, never with a plain
 * lock timeout that stops boot (local review F1), and it is a no-op the second time.
 *
 * Each case holds a conflicting lock from a second connection and runs the whole file in a transaction that is rolled
 * back, with the file's 10 s lock timeout shortened to 200 ms.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

const MIGRATION = '20261226200000_worker_schema_expand_8827';
const file = readFileSync(new URL(`../../../../../prisma/migrations/${MIGRATION}/migration.sql`, import.meta.url), 'utf8');
const fast = file.replace(/SET LOCAL lock_timeout = '10s'/, "SET LOCAL lock_timeout = '200ms'");

async function connect(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  return c;
}

/** Runs `sql` in a transaction that is always rolled back; answers the SQLSTATE it failed with, or null. */
async function runRolledBack(sql: string): Promise<string | null> {
  const c = await connect();
  try {
    await c.query('BEGIN');
    try {
      await c.query(sql);
      return null;
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}

describe('#8827 migration: a busy table is the HDPRF refusal', () => {
  it('the file shortens to a 200 ms lock timeout for the test', () => {
    expect(fast).toMatch(/lock_timeout = '200ms'/);
  });

  // ACCESS SHARE conflicts with the ACCESS EXCLUSIVE lock on the three altered tables; ROW EXCLUSIVE (an open write) on
  // agents conflicts with the SHARE ROW EXCLUSIVE lock the new foreign key takes.
  for (const [table, mode] of [
    ['workers', 'ACCESS SHARE'],
    ['apps', 'ACCESS SHARE'],
    ['worker_names', 'ACCESS SHARE'],
    ['agents', 'ROW EXCLUSIVE'],
  ] as const) {
    it(`refuses with HDPRF while ${table} is held (${mode})`, async () => {
      const holder = await connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`LOCK TABLE public.${table} IN ${mode} MODE`);
        expect(await runRolledBack(fast)).toBe('HDPRF');
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        await holder.end();
      }
    }, 30_000);
  }

  it('runs twice on a migrated database with no error (idempotent)', async () => {
    expect(await runRolledBack(`${file}\n${file}`)).toBeNull();
  }, 30_000);
});
