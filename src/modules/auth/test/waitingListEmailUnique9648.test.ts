/**
 * #9648: the migration that makes `waiting_list.email` unique first reduces exact repeats to the earliest row (created_at, then
 * id). Runs the migration's own DELETE against a temporary copy of the table (no indexes), so the real table is not touched; then all its
 * statements in order against a scratch table, so the lock order is pinned by what a second connection can do (#9753).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';

const sql = readFileSync(new URL('../../../../prisma/migrations/20261231010000_waiting_list_email_unique_9648/migration.sql', import.meta.url), 'utf8');
const dedupe = sql.slice(sql.indexOf('DELETE FROM'), sql.indexOf(';', sql.indexOf('DELETE FROM')) + 1);
const unique = sql.slice(sql.indexOf('CREATE UNIQUE INDEX'));
/** The migration's statements without its comment lines, indented ones included (#9956 F1: `startsWith('--')` alone keeps a comment that is indented). */
const codeOf = (text: string): string => text.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
const probeIndex = unique.replace('"waiting_list_email_key"', '"waiting_list_email_key_9648_probe"').replace('ON "waiting_list"', 'ON pg_temp."waiting_list"');

describe('the waiting_list email unique migration', () => {
  it('keeps the earliest of exact repeats (ties by id), leaves the others alone, and the index then builds', async () => {
    expect(dedupe.startsWith('DELETE FROM "waiting_list"')).toBe(true);
    expect(unique).toContain('"waiting_list_email_key"');
    expect(probeIndex).toContain('ON pg_temp."waiting_list"'); // else the probe index would land on the real table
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

  it('run in order on a scratch table, the lock keeps another connection\'s insert out from the delete to the commit; reads wait from the DROP INDEX on (#9753)', async () => {
    // The migration's own statements, in the file's order, against a real scratch table (a second connection must see it), with
    // names swapped. After each statement another connection tries an insert of a repeat and a read, each giving up at 300 ms:
    // the order is pinned by what the second connection can do, not by where the words stand in the file.
    const scratch = '"waiting_list_scratch_9753"';
    const statements = codeOf(sql).split(';').map(x => x.trim()).filter(Boolean)
      .map(x => x.replaceAll('"waiting_list"', scratch).replaceAll('"waiting_list_email_idx"', '"waiting_list_scratch_9753_idx"').replaceAll('"waiting_list_email_key"', '"waiting_list_scratch_9753_key"'));
    expect(statements.map(x => x.split(/\s+/).slice(0, 2).join(' '))).toEqual(['LOCK TABLE', 'DELETE FROM', 'DROP INDEX', 'CREATE UNIQUE']);
    class Probed extends Error {}
    const probe = async (statement: string): Promise<'served' | 'refused'> => {
      try {
        await db.$transaction(async other => {
          await other.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'");
          await other.$executeRawUnsafe(statement);
          throw new Probed(); // served: undo it, the probe leaves nothing behind
        });
      } catch (e) { if (e instanceof Probed) return 'served'; }
      return 'refused';
    };
    const write = () => probe(`INSERT INTO ${scratch} (id, email, created_at) VALUES ('probe', 'a@x.test', now())`);
    const read = () => probe(`SELECT count(*) FROM ${scratch}`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS ${scratch}`);
    await db.$executeRawUnsafe(`CREATE TABLE ${scratch} (LIKE public.waiting_list)`);
    await db.$executeRawUnsafe(`CREATE INDEX "waiting_list_scratch_9753_idx" ON ${scratch}("email")`);
    try {
      await db.$executeRawUnsafe(`INSERT INTO ${scratch} (id, email, created_at) VALUES ('a1', 'a@x.test', '2026-01-01'), ('a2', 'a@x.test', '2026-01-02'), ('b1', 'b@x.test', '2026-01-03')`);
      const seen: string[] = [];
      await db.$transaction(async tx => {
        seen.push(`start: ${await write()}, ${await read()}`);
        for (const statement of statements) {
          await tx.$executeRawUnsafe(statement);
          seen.push(`${statement.split(/\s+/).slice(0, 2).join(' ')}: ${await write()}, ${await read()}`);
        }
      });
      expect(seen).toEqual([
        'start: served, served',            // a control: before the lock, a repeat is accepted and reads go on
        'LOCK TABLE: refused, served',      // writes are held from the lock on, reads go on
        'DELETE FROM: refused, served',     // the delete runs under the lock
        'DROP INDEX: refused, refused',     // ACCESS EXCLUSIVE until commit: a read waits through the index build
        'CREATE UNIQUE: refused, refused',
      ]);
      expect(await db.$queryRawUnsafe<Array<{ id: string }>>(`SELECT id FROM ${scratch} ORDER BY id`)).toEqual([{ id: 'a1' }, { id: 'b1' }]);
      await expect(db.$executeRawUnsafe(`INSERT INTO ${scratch} (id, email, created_at) VALUES ('late', 'a@x.test', now())`)).rejects.toBeTruthy(); // the unique index holds
    } finally {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS ${scratch}`);
    }
  });

  it('the statement filter drops an indented comment that says LOCK TABLE, as it drops a comment at column 0 (#9956 F1)', () => {
    const text = '-- LOCK TABLE "a" IN SHARE MODE;\n   -- LOCK TABLE "b" IN SHARE MODE;\n\t-- DELETE FROM "b";\nLOCK TABLE "waiting_list" IN SHARE ROW EXCLUSIVE MODE;';
    expect(codeOf(text)).toBe('LOCK TABLE "waiting_list" IN SHARE ROW EXCLUSIVE MODE;');
    expect(codeOf(sql)).not.toMatch(/^\s*--/m);
  });

  it('the lock excludes a second holder of its own mode, and a write: a mode that does not conflict with itself fails (#9863)', async () => {
    // Pins the MODE, which the order test above cannot: it asks only whether a write is refused, and `SHARE` refuses writes too, but a mode
    // that does not conflict with itself lets two migrators hold it at once, and each then waits on the other's DELETE. So the second
    // connection replays the migration's OWN lock statement (whatever mode it names) with NOWAIT: it must be refused. A hard-coded
    // `SHARE ROW EXCLUSIVE` would not do: `SHARE` conflicts with that mode, so a `SHARE` migration would still be refused by it.
    // This row needs two pool connections at once (the holder's transaction and the second connection's): a `connection_limit=1` URL fails the
    // premise below loudly (a pool timeout), it does not hang or pass (#9956 F2).
    const scratch = '"waiting_list_scratch_9863"';
    const code = codeOf(sql); // the comments say LOCK TABLE too
    const lock = code.slice(code.indexOf('LOCK TABLE'), code.indexOf(';', code.indexOf('LOCK TABLE'))).replaceAll('"waiting_list"', scratch);
    expect(lock).toMatch(/^LOCK TABLE "waiting_list_scratch_9863" IN [A-Z ]+ MODE$/); // the statement was found and swapped, else the probe locks nothing
    const refusal = async (statement: string): Promise<string> => {
      try {
        await db.$transaction(async other => {
          await other.$executeRawUnsafe("SET LOCAL lock_timeout = '300ms'"); // a regression fails fast, never hangs
          await other.$executeRawUnsafe(statement);
        });
      } catch (e) { return String((e as Error).message); }
      return 'served';
    };
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS ${scratch}`);
    await db.$executeRawUnsafe(`CREATE TABLE ${scratch} (LIKE public.waiting_list)`);
    try {
      // the premise, with a mode that does not conflict with itself: a second holder is let in
      await db.$transaction(async tx => {
        await tx.$executeRawUnsafe(`LOCK TABLE ${scratch} IN SHARE MODE`);
        expect(await refusal(`LOCK TABLE ${scratch} IN SHARE MODE NOWAIT`)).toBe('served');
      });
      // the migration's lock: a second holder of the same mode is refused at once, and so is a write
      await db.$transaction(async tx => {
        await tx.$executeRawUnsafe(lock);
        expect(await refusal(`${lock} NOWAIT`)).toMatch(/could not obtain lock/);
        expect(await refusal(`INSERT INTO ${scratch} (id, email, created_at) VALUES ('probe', 'a@x.test', now())`)).toMatch(/lock timeout/);
      });
    } finally {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS ${scratch}`);
    }
  });
});
