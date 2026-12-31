/**
 * #5212, the migration slice (items 2, 3, 4): the merge consent means something against a compromised serve credential.
 * Red on main: a consent can be inserted consumed, and the function takes one the same transaction created. Pins:
 *  A1  the trigger refuses an INSERT with consumed_at set, and stamps created_at itself (a backdated value is ignored);
 *  A2  it refuses an UPDATE of created_at, proof_hash, source_user_id, target_user_id or requested_by, and lets the columns the
 *      application writes through (consumed_at, expires_at, the approvals, the scope);
 *  A3  insert, spend and call in ONE transaction is refused, however the clock rounds, and changing created_at to get past it is refused;
 *  A4  a consent from an earlier committed transaction, spent in this one, is accepted;
 *  A5  both user rows are locked FOR UPDATE, in id order, by the function itself;
 *  A6  merged_by is the consent's requested_by, or its target when the requester is the source; never the source or a stranger;
 *  A7  the function and the trigger share one SQL source with the migration.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const FN = 'public.hadron_record_user_merge';
const open = async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); return c; };

let pg: Client;
let s: string;
let t: string;
let other: string;
beforeAll(async () => { pg = await open(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  const mk = async (n: number, name: string) => (await db.user.create({ data: { id: generateId(), githubId: 52130 + n, githubUsername: name } })).id;
  s = await mk(1, 'guard-source');
  t = await mk(2, 'guard-target');
  other = await mk(3, 'guard-other');
});

const insertConsent = (c: Client, hash: string, over: { source?: string; target?: string; requestedBy?: string; createdAt?: string; consumedAt?: string | null } = {}) =>
  c.query(
    `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, created_at, expires_at,
       source_login_at, source_login_method, target_login_at, target_login_method, consumed_at)
     VALUES ($1, $2, $3, $4, $5, 'FULL_CONSOLIDATION', $6::timestamp, now() + interval '1 hour', now(), 'x', now(), 'x', $7::timestamp)
     RETURNING id`,
    [generateId(), hash, over.source ?? s, over.target ?? t, over.requestedBy ?? t, over.createdAt ?? new Date().toISOString(), over.consumedAt ?? null],
  );
/** Committed by an earlier transaction (autocommit), and the database clock polled past its stamp, so the next BEGIN is a later millisecond (#9780: not a fixed wait). */
async function earlier(hash: string, over: Parameters<typeof insertConsent>[2] = {}) {
  await insertConsent(pg, hash, over);
  for (let i = 0; i < 2000; i += 1) {
    const r = await pg.query(`SELECT ((clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) > c.created_at) AS later FROM user_merge_consents c WHERE c.proof_hash = $1`, [hash]);
    if (r.rows[0].later) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('the database clock did not pass the consent stamp');
}
const spend = (hash: string) => pg.query('UPDATE user_merge_consents SET consumed_at = now() WHERE proof_hash = $1', [hash]);
const call = (source = s, target = t, hash: string | null = 'h1', mergedBy = t) =>
  pg.query(`SELECT ${FN}($1, $2, $3, $4, '{}'::jsonb) AS ok`, [source, target, mergedBy, hash]);
async function inTx<T>(fn: () => Promise<T>): Promise<T> {
  await pg.query('BEGIN');
  try { return await fn(); } finally { await pg.query('ROLLBACK'); }
}
/** The statement fails with the SQLSTATE and leaves the transaction usable (a savepoint around it). */
async function refusedWith(run: () => Promise<unknown>, pattern: RegExp, code?: string) {
  await pg.query('SAVEPOINT g');
  let error: { message?: string; code?: string } | undefined;
  try { await run(); } catch (e) { error = e as typeof error; }
  await pg.query('ROLLBACK TO SAVEPOINT g');
  await pg.query('RELEASE SAVEPOINT g');
  expect(error?.message ?? 'NOT REFUSED').toMatch(pattern);
  if (code) expect(error?.code).toBe(code);
}

describe('#5212 A1: the guard on INSERT', () => {
  it('refuses a consent inserted already consumed (SQLSTATE 23514), and writes no row', async () => {
    await inTx(async () => {
      await refusedWith(() => insertConsent(pg, 'forged', { consumedAt: new Date().toISOString() }), /created unconsumed/, '23514');
      expect((await pg.query('SELECT count(*)::int AS n FROM user_merge_consents')).rows[0].n).toBe(0);
    });
  });

  it('stamps created_at from the clock at the insert, whatever the caller wrote', async () => {
    const before = Date.now();
    await insertConsent(pg, 'backdated', { createdAt: '2001-01-01T00:00:00Z' });
    const row = (await pg.query(`SELECT (created_at AT TIME ZONE 'UTC') AS at FROM user_merge_consents WHERE proof_hash = 'backdated'`)).rows[0];
    const at = new Date(row.at).getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

describe('#5212 A1b: created_at is the clock at the insert, not the transaction\'s start', () => {
  it('a row inserted 60 ms into a transaction carries a created_at at least 40 ms after its start', async () => {
    // An approval counts only if its login is not older than created_at: the start of a long transaction would move that limit back.
    await inTx(async () => {
      await pg.query('SELECT pg_sleep(0.06)');
      await insertConsent(pg, 'late');
      const r = (await pg.query(
        `SELECT extract(epoch FROM (c.created_at - (transaction_timestamp() AT TIME ZONE 'UTC'))) * 1000 AS ms FROM user_merge_consents c WHERE proof_hash = 'late'`)).rows[0];
      expect(Number(r.ms)).toBeGreaterThanOrEqual(40);
    });
  });
});

describe('#5212 A2: the guard on UPDATE', () => {
  it.each([
    ['created_at', `created_at = created_at - interval '1 hour'`],
    ['proof_hash', `proof_hash = 'other-proof'`],
    ['source_user_id', `source_user_id = '__other__'`],
    ['target_user_id', `target_user_id = '__other__'`],
    ['requested_by', `requested_by = '__other__'`],
  ])('refuses a change of %s (SQLSTATE 23514)', async (_col, set) => {
    await inTx(async () => {
      await insertConsent(pg, 'h1');
      await refusedWith(() => pg.query(`UPDATE user_merge_consents SET ${set.replace('__other__', other)} WHERE proof_hash = 'h1'`), /never changes its proof/, '23514');
    });
  });

  it('lets through what the application writes: consumed_at, expires_at, the approvals and the scope', async () => {
    await insertConsent(pg, 'h1');
    const r = await pg.query(
      `UPDATE user_merge_consents SET consumed_at = now(), expires_at = now() + interval '2 hours', source_login_at = now(),
         source_login_method = 'y', target_login_at = NULL, target_login_method = NULL, scope = 'PARTIAL' WHERE proof_hash = 'h1'`);
    expect(r.rowCount).toBe(1);
  });

  it('an UPDATE that sets a column to its own value is not a change', async () => {
    await insertConsent(pg, 'h1');
    expect((await pg.query(`UPDATE user_merge_consents SET created_at = created_at, requested_by = requested_by WHERE proof_hash = 'h1'`)).rowCount).toBe(1);
  });
});

describe('#5212 A3: a consent the transaction created is not proof', () => {
  it('insert, spend and call in one transaction is refused: 20 runs, at every rounding of the clock', async () => {
    for (let run = 0; run < 20; run += 1) {
      await inTx(async () => {
        await insertConsent(pg, `same-${run}`);
        await pg.query(`SELECT pg_sleep(${(run % 5) * 0.0003})`); // the stamp lands at different fractions of a millisecond
        await spend(`same-${run}`);
        await refusedWith(() => call(s, t, `same-${run}`), /was not created by an earlier transaction/);
      });
    }
    expect((await pg.query('SELECT count(*)::int AS n FROM user_merges')).rows[0].n).toBe(0);
  });

  it('changing created_at to get past the check is refused by the trigger', async () => {
    await inTx(async () => {
      await insertConsent(pg, 'same');
      await refusedWith(() => pg.query(`UPDATE user_merge_consents SET created_at = created_at - interval '1 hour' WHERE proof_hash = 'same'`), /never changes/, '23514');
      await spend('same');
      await refusedWith(() => call(s, t, 'same'), /was not created by an earlier transaction/);
    });
  });

  it('writes nothing when refused: no merge row, the source stays live', async () => {
    await inTx(async () => {
      await insertConsent(pg, 'same');
      await spend('same');
      await refusedWith(() => call(s, t, 'same'), /earlier transaction/);
      expect((await pg.query('SELECT count(*)::int AS n FROM users WHERE deleted_at IS NOT NULL')).rows[0].n).toBe(0);
    });
  });
});

describe('#5212 A4: the real shape works', () => {
  it('a consent from an earlier committed transaction, spent in this one, records the merge', async () => {
    await earlier('real');
    await inTx(async () => {
      await spend('real');
      expect((await call(s, t, 'real')).rows[0].ok).toBe(true);
      expect((await pg.query('SELECT merged_by FROM user_merges')).rows).toEqual([{ merged_by: t }]);
    });
  });
});

describe('#5212 A5: the function locks both users, in id order, itself', () => {
  it('holds the TARGET (a row it does not otherwise write) FOR UPDATE until the transaction ends', async () => {
    await earlier('lock');
    const probe = await open();
    try {
      await inTx(async () => {
        await spend('lock');
        await call(s, t, 'lock');
        // FOR KEY SHARE conflicts with FOR UPDATE only (the insert's own foreign key takes a KEY SHARE on the target, which a FOR UPDATE probe
        // would also hit), so a refusal here means the function took the strongest lock.
        await expect(probe.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE NOWAIT', [t])).rejects.toMatchObject({ code: '55P03' });
        await expect(probe.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE NOWAIT', [other])).resolves.toBeDefined();
      });
    } finally { await probe.end(); }
  });

  it.each([['the source has the lower id', true], ['the source has the higher id', false]])('takes the lower id first when %s', async (_name, sourceLower) => {
    const [lo, hi] = [s, t].sort();
    const [source, target] = sourceLower ? [lo!, hi!] : [hi!, lo!];
    await earlier('order', { source, target, requestedBy: target });
    const holder = await open();
    const probe = await open();
    const waiter = await open();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [hi]); // the higher row is held by someone else
      await waiter.query('BEGIN');
      await waiter.query('UPDATE user_merge_consents SET consumed_at = now() WHERE proof_hash = $1', ['order']);
      const pending = waiter.query(`SELECT ${FN}($1, $2, $3, 'order', '{}'::jsonb)`, [source, target, target]).catch((e) => e);
      // Wait until the waiter is blocked on the higher row; a loop that ran out says so (#9780: it used to fall through silently).
      let waiterBlocked = false;
      for (let i = 0; i < 100 && !waiterBlocked; i += 1) {
        const blocked = await probe.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query LIKE '%hadron_record_user_merge%'`);
        if (blocked.rows[0].n > 0) waiterBlocked = true;
        else await new Promise((r) => setTimeout(r, 20));
      }
      expect(waiterBlocked).toBe(true);
      // In id order the waiter already holds the LOWER row while it waits for the higher one.
      await expect(probe.query('SELECT id FROM users WHERE id = $1 FOR KEY SHARE NOWAIT', [lo])).rejects.toMatchObject({ code: '55P03' });
      await holder.query('ROLLBACK');
      expect(await pending).not.toBeInstanceOf(Error);
    } finally {
      // The holder first: the waiter may still be blocked on it, and its own ROLLBACK queues behind that statement.
      await holder.query('ROLLBACK').catch(() => undefined);
      await waiter.query('ROLLBACK').catch(() => undefined);
      await Promise.all([holder.end(), probe.end(), waiter.end()]);
    }
  });
});

describe('#5212 A6: merged_by is bound to the consent', () => {
  const merge = async (hash: string, requestedBy: string, mergedBy: string | null) => {
    await earlier(hash, { requestedBy });
    await inTx(async () => {
      await spend(hash);
      await call(s, t, hash, mergedBy as string);
    });
  };
  it('accepts the requester when it is the target', async () => {
    await expect(merge('a', t, t)).resolves.toBeUndefined();
  });
  it('accepts the requester when it is another user (an administrator starts the merge)', async () => {
    await expect(merge('b', other, other)).resolves.toBeUndefined();
  });
  it('accepts the TARGET when the requester is the source (mergeUsers records the target then)', async () => {
    await expect(merge('c', s, t)).resolves.toBeUndefined();
  });
  it('refuses the SOURCE as merged_by, whoever requested (a source requester is recorded as the target)', async () => {
    await expect(merge('d', t, s)).rejects.toThrow(/merged_by is not the one who started the merge/);
    await expect(merge('e', s, s)).rejects.toThrow(/merged_by is not the one who started the merge/);
  });
  it('refuses a stranger and a missing merged_by', async () => {
    await expect(merge('f', t, other)).rejects.toThrow(/merged_by is not the one who started the merge/);
    await expect(merge('g', t, null)).rejects.toThrow(/merged_by is not the one who started the merge/);
  });
  it('refuses the TARGET when the requester is a third party', async () => {
    await expect(merge('h', other, t)).rejects.toThrow(/merged_by is not the one who started the merge/);
  });
});

describe('#5212 A7: one source', () => {
  it('the newest migration carries the whole source, which post-push.sql applies', () => {
    const source = read('user-merge-record-invariants.sql');
    expect(read('migrations/20261231140000_user_merge_consent_guard_keep_trigger/migration.sql')).toContain(source);
    expect(source).toContain('CREATE TRIGGER user_merge_consents_guard BEFORE INSERT OR UPDATE ON public.user_merge_consents');
    expect(read('post-push.sql')).toMatch(/\\ir user-merge-record-invariants\.sql/);
  });
});
