/**
 * #9648: the migration that makes `waiting_list.email` unique first reduces exact repeats to the earliest row (created_at, then
 * id). Runs the migration's own DELETE against a temporary copy of the table (no indexes), so the real table is not touched.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';

const sql = readFileSync(new URL('../../../../prisma/migrations/20261231010000_waiting_list_email_unique_9648/migration.sql', import.meta.url), 'utf8');
const dedupe = sql.slice(sql.indexOf('DELETE FROM'), sql.indexOf(';', sql.indexOf('DELETE FROM')) + 1);
const unique = sql.slice(sql.indexOf('CREATE UNIQUE INDEX'));
const probeIndex = unique.replace('"waiting_list_email_key"', '"waiting_list_email_key_9648_probe"').replace('ON "waiting_list"', 'ON pg_temp."waiting_list"');

describe('the waiting_list email unique migration', () => {
  it('keeps the earliest of exact repeats (ties by id), leaves the others alone, and the index then builds', async () => {
    expect(dedupe.startsWith('DELETE FROM "waiting_list"')).toBe(true);
    expect(unique).toContain('"waiting_list_email_key"');
    expect(probeIndex).toContain('ON pg_temp."waiting_list"'); // else the probe index would land on the real table
    // the table is held against writes before the delete, so a repeat cannot land between it and the index build (#9648 review)
    expect(sql.indexOf('LOCK TABLE "waiting_list" IN SHARE ROW EXCLUSIVE MODE')).toBeGreaterThan(-1);
    expect(sql.indexOf('LOCK TABLE "waiting_list"')).toBeLessThan(sql.indexOf('DELETE FROM'));
    const left = await db.$transaction(async tx => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE waiting_list (LIKE public.waiting_list) ON COMMIT DROP');
      await tx.$executeRawUnsafe(`INSERT INTO pg_temp.waiting_list (id, email, requested_features, created_at) VALUES
        ('c', 'a@x.test', 'late', '2026-01-03'), ('a', 'a@x.test', 'early', '2026-01-01'), ('b', 'a@x.test', 'mid', '2026-01-02'),
        ('t2', 't@x.test', NULL, '2026-02-01'), ('t1', 't@x.test', NULL, '2026-02-01'),
        ('u', 'U@x.test', NULL, '2026-01-01'), ('l', 'u@x.test', NULL, '2026-01-02'), ('s', 's@x.test', NULL, '2026-03-01')`);
      await tx.$executeRawUnsafe(dedupe);
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>('SELECT id FROM pg_temp.waiting_list ORDER BY id');
      await tx.$executeRawUnsafe(probeIndex);
      return rows.map(r => r.id);
    });
    // a: earliest of three; t1: the id breaks a created_at tie; U and u differ in case, so both stay; s alone
    expect(left).toEqual(['a', 'l', 's', 't1', 'u']);
  });

  it('the migration\'s lock keeps another connection\'s insert out until the migration ends, and lets reads through', async () => {
    const lockStatement = sql.slice(sql.indexOf('LOCK TABLE'), sql.indexOf(';', sql.indexOf('LOCK TABLE')) + 1);
    await db.waitingListItem.deleteMany({});
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe(lockStatement);
      // another connection: a read is served, an insert waits and gives up at its lock timeout
      expect(await db.waitingListItem.count()).toBe(0);
      await expect(db.$transaction(async other => {
        await other.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'");
        await other.waitingListItem.create({ data: { email: 'locked@example.test' } });
      })).rejects.toBeTruthy();
    });
    expect(await db.waitingListItem.count()).toBe(0);
  });
});
