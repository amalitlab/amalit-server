/**
 * amalit-server#2727: cleanDb's TRUNCATE transaction (truncateAfterQuiescence) runs again when Postgres makes it the
 * victim of a deadlock, and only then.
 *
 * The sighting (hosted CI, 2026-12-17, src/composition/test/authUserMergePreviewNeeds838.test.ts): a test left a read
 * behind that named `sign_ins` and `auth_codes`; the next test's cleanup locked `auth_codes` and then waited for
 * `sign_ins`, the read held `sign_ins` and waited for `auth_codes`, and the cleanup was failed with 40P01. The wait
 * for quiet had looked before the read started. Two more files met the same deadlock in the same step on 2026-12-15.
 *
 * The first test below builds that cycle on purpose with a second connection. The others drive the transaction with
 * statements that raise an error themselves, so the number of attempts is exact and no timing is involved.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../integrations/db/client.js';
import { TRUNCATE_DEADLOCK_ATTEMPTS, truncateAfterQuiescence } from './helpers.js';

const ATTEMPTS = 'clean_db_deadlock_attempts_2727';
const TAG = 'holder2727';
const warnings: string[] = [];
let warn: ReturnType<typeof vi.spyOn> | undefined;
const opened: Client[] = [];

function captureWarnings(): void {
  warnings.length = 0;
  warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(String(args[0])); });
}
const deadlockWarnings = () => warnings.filter((w) => w.includes('deadlock (40P01)'));
const busyWarnings = () => warnings.filter((w) => w.includes('still busy'));

/** A sequence counts the attempts: `nextval` is not undone by the ROLLBACK that follows a failed attempt. */
async function resetAttempts(): Promise<void> {
  await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${ATTEMPTS}`);
  await db.$executeRawUnsafe(`CREATE SEQUENCE ${ATTEMPTS}`);
}
async function attempts(): Promise<number> {
  const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM ${ATTEMPTS}`);
  return Number(row!.n);
}
/** A statement that counts an attempt and raises `code` while the count is at most `failures`. */
const raising = (code: string, failures: number) => `DO $$
BEGIN
  IF nextval('${ATTEMPTS}') <= ${failures} THEN
    RAISE EXCEPTION 'made up for the test' USING ERRCODE = '${code}';
  END IF;
END $$`;

afterEach(async () => {
  warn?.mockRestore();
  warn = undefined;
  await Promise.all(opened.splice(0).map((c) => c.query('ROLLBACK').catch(() => undefined).then(() => c.end()).catch(() => undefined)));
  await db.$executeRawUnsafe(`DROP SEQUENCE IF EXISTS ${ATTEMPTS}`);
});

describe('amalit-server#2727: a deadlock in cleanDb\'s TRUNCATE transaction', () => {
  it('a real lock cycle with a leftover reader: the cleanup is rolled back, the reader finishes, and the same transaction then runs', async () => {
    // Which of the two Postgres fails is decided by whose deadlock check runs first: the one that began to wait
    // first, here the cleanup, as long as the reader asks for its second lock within `deadlock_timeout` (1 s). If a
    // stalled host ever makes the reader the victim, the cleanup simply succeeds and the round proves nothing, so the
    // cycle is built again.
    let cleanupWasVictim = false;
    for (let round = 1; round <= 4 && !cleanupWasVictim; round++) {
      captureWarnings();
      const reader = new Client({ connectionString: process.env.DATABASE_URL });
      await reader.connect();
      opened.push(reader);
      await reader.query('BEGIN');
      await reader.query(`LOCK TABLE sign_ins IN ACCESS SHARE MODE /* ${TAG} first */`);

      // The cleanup takes auth_codes, then waits for sign_ins. The bound is short: the reader's open transaction is
      // seen by the wait for quiet, which gives up after the bound, as it does for any straggler.
      const cleanup = truncateAfterQuiescence('LOCK TABLE auth_codes, sign_ins IN ACCESS EXCLUSIVE MODE', 100);
      let settled: 'resolved' | unknown = undefined;
      cleanup.then(() => { settled = 'resolved'; }, (e) => { settled = e; });
      await vi.waitFor(async () => {
        const waiting = await db.$queryRawUnsafe<unknown[]>(
          `SELECT 1 FROM pg_locks WHERE NOT granted AND mode = 'AccessExclusiveLock' AND relation = 'public.sign_ins'::regclass
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        expect(waiting).toHaveLength(1);
      }, { timeout: 10_000, interval: 10 });

      // The reader asks for the table the cleanup holds: the cycle. Postgres fails one of the two.
      const second = await reader.query(`LOCK TABLE auth_codes IN ACCESS SHARE MODE /* ${TAG} second */`).then(() => 'granted' as const, (e: { code?: string }) => e.code);
      // The reader keeps its transaction open until the cleanup has logged "still busy" a second time: the wait for
      // quiet after the deadlock. A COMMIT at the deadlock warning would race that re-check, which logs only while the
      // reader is still open (amalit-server#7400). The deadlock warning comes before it, so it too is taken while the
      // reader's statement is still the last thing its backend ran.
      if (second === 'granted') {
        await vi.waitFor(() => expect(busyWarnings(), 'the cleanup waited for quiet again after the deadlock').toHaveLength(2), { timeout: 10_000, interval: 10 });
      }
      await reader.query(second === 'granted' ? 'COMMIT' : 'ROLLBACK');
      await cleanup;
      expect(settled, 'the cleanup never fails on the deadlock').toBe('resolved');

      if (second === 'granted') {
        cleanupWasVictim = true;
        const logged = deadlockWarnings();
        expect(logged, 'one deadlock, one warning').toHaveLength(1);
        expect(logged[0]).toContain(`attempt 1 of ${TRUNCATE_DEADLOCK_ATTEMPTS}`);
        expect(logged[0], "the warning names the other backend's statement").toContain(`${TAG} second`);
        expect(logged[0], "and Postgres' own account of the cycle").toMatch(/waits for AccessExclusiveLock .* blocked by process \d+/);
        // It waited for quiet again before the second attempt: the reader's open transaction was seen once before
        // the first attempt and once more after the deadlock (each wait gives up at the bound and says so).
        const order = warnings.map((w) => (w.includes('deadlock (40P01)') ? 'deadlock' : w.includes('still busy') ? 'busy' : 'other'));
        expect(order).toEqual(['busy', 'deadlock', 'busy']);
      } else {
        expect(second, 'the reader was the victim').toBe('40P01');
        expect(deadlockWarnings()).toHaveLength(0);
      }
      warn?.mockRestore();
      await reader.end();
      opened.splice(opened.indexOf(reader), 1);
    }
    expect(cleanupWasVictim, 'in four rounds the cleanup was the victim at least once').toBe(true);
  }, 60_000);

  it('one reported deadlock: the transaction runs a second time and succeeds, with one warning', async () => {
    await resetAttempts();
    captureWarnings();
    await truncateAfterQuiescence(raising('40P01', 1));
    expect(await attempts()).toBe(2);
    expect(deadlockWarnings()).toHaveLength(1);
  });

  it(`a deadlock every time: ${TRUNCATE_DEADLOCK_ATTEMPTS} attempts and no more, and the last failure is thrown as it is`, async () => {
    await resetAttempts();
    captureWarnings();
    await expect(truncateAfterQuiescence(raising('40P01', 1_000))).rejects.toMatchObject({ code: '40P01', message: 'made up for the test' });
    expect(await attempts()).toBe(TRUNCATE_DEADLOCK_ATTEMPTS);
    expect(deadlockWarnings()).toHaveLength(TRUNCATE_DEADLOCK_ATTEMPTS - 1);
  });

  it.each(['40001', '55P03', '23505', 'P0001'])('any other error (%s) fails at once: one attempt, no warning', async (code) => {
    await resetAttempts();
    captureWarnings();
    await expect(truncateAfterQuiescence(raising(code, 1_000))).rejects.toMatchObject({ code, message: 'made up for the test' });
    expect(await attempts()).toBe(1);
    expect(deadlockWarnings()).toHaveLength(0);
  });

  it('a failed attempt leaves nothing behind: what the transaction wrote before the deadlock is rolled back', async () => {
    await resetAttempts();
    captureWarnings();
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS clean_db_deadlock_rows_2727`);
    await db.$executeRawUnsafe(`CREATE TABLE clean_db_deadlock_rows_2727 (attempt int)`);
    try {
      // Each attempt inserts its number, then the first one is failed: only the second attempt's row may remain.
      await truncateAfterQuiescence(`DO $$
DECLARE n bigint := nextval('${ATTEMPTS}');
BEGIN
  INSERT INTO clean_db_deadlock_rows_2727 VALUES (n);
  IF n <= 1 THEN RAISE EXCEPTION 'made up for the test' USING ERRCODE = '40P01'; END IF;
END $$`);
      const rows = await db.$queryRawUnsafe<Array<{ attempt: number }>>(`SELECT attempt FROM clean_db_deadlock_rows_2727`);
      expect(rows.map((r) => r.attempt)).toEqual([2]);
    } finally {
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS clean_db_deadlock_rows_2727`);
    }
  });
});
