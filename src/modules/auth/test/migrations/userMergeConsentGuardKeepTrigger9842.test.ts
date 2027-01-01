/**
 * #9842 (follow-up of #9793, its BLIND F1; refs #9780, #5212): the guard trigger on user_merge_consents is re-created only when its
 * definition differs, so a run that changes only the guard's function takes no ACCESS EXCLUSIVE lock on the table.
 * Each source (the newest migration and the shared source) is APPLIED inside a transaction that is rolled back, and the locks and the
 * catalog are read before the rollback. Each test says, in a `Mutant:` line, what makes it red.
 *  K1  an unchanged trigger: the run takes no ACCESS EXCLUSIVE lock on the table, and the trigger is the same row (the same oid);
 *  K2  the same, observed from outside: with another transaction holding a write on the table open, the run does not wait for it;
 *  K3  a trigger that differs in any one field of its definition (timing, events, level, column list, WHEN clause, function,
 *      arguments) is re-created as the guard's, and the guard refuses again what it refused before;
 *  K4  a missing trigger is created, and a disabled, a replica-only or an always-enabled one is re-created enabled (#9874);
 *  K6  the production preflight (scripts/db/preflight/9842-consent-guard-keep-trigger.sql) runs read-only and predicts the branch the
 *      DO block takes: kept_as_is 1 on the guard's own trigger, 0 on each changed one.
 * The definition is asserted with pg_get_triggerdef (read under search_path = pg_catalog, so every name prints schema-qualified).
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const PREFLIGHT = readFileSync(new URL('../../../../../scripts/db/preflight/9842-consent-guard-keep-trigger.sql', import.meta.url), 'utf8');
const SOURCES = [
  ['the newest migration', read('migrations/20261231140000_user_merge_consent_guard_keep_trigger/migration.sql')],
  ['the shared source', read('user-merge-record-invariants.sql')],
] as const;
const WANT = 'CREATE TRIGGER user_merge_consents_guard BEFORE INSERT OR UPDATE ON public.user_merge_consents '
  + 'FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()';

const OTHER_FN = `CREATE FUNCTION public.zz_kt_other_guard() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NEW; END $f$`;
const FIELDS = [
  ['the events (INSERT only)', 'BEFORE INSERT ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['a superset of the events (INSERT OR UPDATE OR DELETE, tgtype 31)', 'BEFORE INSERT OR UPDATE OR DELETE ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['the timing (AFTER)', 'AFTER INSERT OR UPDATE ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['the level (FOR EACH STATEMENT)', 'BEFORE INSERT OR UPDATE ON public.user_merge_consents FOR EACH STATEMENT EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['a column list (UPDATE OF)', 'BEFORE INSERT OR UPDATE OF consumed_at ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['a WHEN clause', 'BEFORE INSERT OR UPDATE ON public.user_merge_consents FOR EACH ROW WHEN (NEW.consumed_at IS NULL) EXECUTE FUNCTION public.hadron_user_merge_consent_guard()'],
  ['the function', 'BEFORE INSERT OR UPDATE ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.zz_kt_other_guard()'],
  ['an argument', "BEFORE INSERT OR UPDATE ON public.user_merge_consents FOR EACH ROW EXECUTE FUNCTION public.hadron_user_merge_consent_guard('x')"],
] as const;

let pg: Client;
let other: Client;
let s: string;
let t: string;
beforeAll(async () => {
  pg = new Client({ connectionString: process.env.DATABASE_URL });
  other = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  await other.connect();
});
afterAll(async () => { await pg.end(); await other.end(); });
beforeEach(async () => {
  await cleanDb(db);
  const mk = async (n: number, name: string) => (await db.user.create({ data: { id: generateId(), githubId: 98420 + n, githubUsername: name } })).id;
  s = await mk(1, 'kt-source');
  t = await mk(2, 'kt-target');
});

const inTx = async (fn: () => Promise<void>) => { await pg.query('BEGIN'); try { await fn(); } finally { await pg.query('ROLLBACK'); } };
/** ACCESS EXCLUSIVE locks this connection holds on user_merge_consents. */
const exclusiveLocks = async () => Number((await pg.query(
  `SELECT count(*) AS n FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
      AND relation = 'public.user_merge_consents'::regclass AND mode = 'AccessExclusiveLock'`,
)).rows[0].n);
/**
 * The guard trigger as the catalog holds it, its definition read under search_path = pg_catalog (every name schema-qualified) and the
 * caller's search_path put back before it returns, so a run after it resolves names as the caller would.
 */
const trigger = async () => {
  const path = (await pg.query(`SELECT current_setting('search_path') AS p`)).rows[0].p as string;
  await pg.query(`SELECT set_config('search_path', 'pg_catalog', true)`);
  try {
    return (await pg.query(
      `SELECT t.oid::text AS oid, t.tgenabled AS enabled, pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t WHERE t.tgrelid = 'public.user_merge_consents'::regclass AND t.tgname = 'user_merge_consents_guard'`,
    )).rows[0] as { oid: string; enabled: string; def: string } | undefined;
  } finally { await pg.query(`SELECT set_config('search_path', $1, true)`, [path]); }
};
const insertConsumed = () => pg.query(
  `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, created_at, expires_at, consumed_at)
   VALUES ($1, $2, $3, $4, $3, 'FULL_CONSOLIDATION', now(), now() + interval '1 hour', now())`,
  [generateId(), `kt-${generateId()}`, s, t],
);
const refusedConsumedInsert = async () => {
  await pg.query('SAVEPOINT g');
  let error: { message?: string; code?: string } | undefined;
  try { await insertConsumed(); } catch (e) { error = e as typeof error; }
  await pg.query('ROLLBACK TO SAVEPOINT g');
  expect(error?.message ?? 'NOT REFUSED').toMatch(/a merge consent is created unconsumed/);
  expect(error?.code).toBe('23514');
};

describe('#9842: the guard trigger is kept when it is unchanged', () => {
  it('the test database starts with the guard trigger as the source defines it', async () => {
    await inTx(async () => {
      const tr = await trigger();
      expect(tr?.def).toBe(WANT);
      expect(tr?.enabled).toBe('O');
    });
  });

  // K1. Mutant: the DO block's early RETURN removed (the trigger dropped and created on every run, as before #9842).
  it.each(SOURCES)('K1 %s: an unchanged trigger takes no ACCESS EXCLUSIVE lock and stays the same row', async (_name, sql) => {
    await inTx(async () => {
      const before = await trigger();
      await pg.query(sql);
      expect(await exclusiveLocks()).toBe(0);
      expect((await trigger())?.oid).toBe(before?.oid);
    });
  });

  // K2, the issue's symptom. Mutant: as K1; the run then waits on the open write and fails on lock_timeout (55P03).
  it.each(SOURCES)('K2 %s: a run does not queue behind an open write on the table', async (_name, sql) => {
    await other.query('BEGIN');
    try {
      await other.query(
        `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $3, 'FULL_CONSOLIDATION', now(), now() + interval '1 hour')`,
        [generateId(), `kt-open-${generateId()}`, s, t],
      );
      await inTx(async () => {
        await pg.query(`SET LOCAL lock_timeout = '2s'`);
        await expect(pg.query(sql)).resolves.toBeDefined();
      });
    } finally { await other.query('ROLLBACK'); }
  });
});

describe('#9842: a trigger that is not the guard\'s is re-created', () => {
  const CASES = SOURCES.flatMap(([name, sql]) => FIELDS.map(([field, def]) => [name, field, def, sql] as const));

  // K3. Mutant: the DO block always returns early (never re-creates): every row is red. Mutant per field: the predicate of that field
  // removed from the DO block (tgtype for events, timing and level; tgattr, tgqual, tgfoid, tgnargs): its row is red. The superset row
  // (#9874, SECURITY F2; tgtype 1 + 2 + 4 + 8 + 16 = 31) is red under `(t.tgtype & 23) = 23` in place of `t.tgtype = 23`: a trigger that also fires on DELETE is kept.
  it.each(CASES)('K3 %s: a trigger that differs in %s is re-created, and the guard refuses as before', async (_name, _field, def, sql) => {
    await inTx(async () => {
      await pg.query(OTHER_FN);
      await pg.query('DROP TRIGGER user_merge_consents_guard ON public.user_merge_consents');
      await pg.query(`CREATE TRIGGER user_merge_consents_guard ${def}`);
      expect((await trigger())?.def).not.toBe(WANT);
      await pg.query(sql);
      expect((await trigger())?.def).toBe(WANT);
      expect(await exclusiveLocks()).toBeGreaterThan(0);
      await refusedConsumedInsert();
      const id = generateId();
      await pg.query(
        `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $3, 'FULL_CONSOLIDATION', now(), now() + interval '1 hour')`,
        [id, `kt-${id}`, s, t],
      );
      await pg.query('SAVEPOINT u');
      await expect(pg.query(`UPDATE user_merge_consents SET proof_hash = 'kt-forged' WHERE id = $1`, [id]))
        .rejects.toThrow(/never changes its proof, its pair, its requester or its creation time/);
      await pg.query('ROLLBACK TO SAVEPOINT u');
    });
  });

  // K4. Mutant: as K3's first for the missing trigger; the `tgenabled = 'O'` predicate removed for the disabled one.
  it.each(SOURCES)('K4 %s: a missing trigger is created', async (_name, sql) => {
    await inTx(async () => {
      await pg.query('DROP TRIGGER user_merge_consents_guard ON public.user_merge_consents');
      await pg.query(sql);
      expect((await trigger())?.def).toBe(WANT);
      await refusedConsumedInsert();
    });
  });

  // #9874 (SECURITY F1): every state but 'O' is re-created, not only the disabled one. Mutant: `t.tgenabled = 'O'` widened to `<> 'D'`: the
  // REPLICA and ALWAYS rows are red (a trigger enabled only for replication, or one that fires even in a replica session, would be kept).
  // Why 'A' is re-created too: the rule is that the source defines the trigger (ORIGIN, enabled), so any other state is put back as the source
  // writes it, and the gate asked for these rows; keeping 'A' as a deliberate hardening would be its own change to the rule.
  const STATES = [
    ['disabled', 'DISABLE TRIGGER', 'D'],
    ['enabled for replication only', 'ENABLE REPLICA TRIGGER', 'R'],
    ['enabled always', 'ENABLE ALWAYS TRIGGER', 'A'],
  ] as const;
  it.each(SOURCES.flatMap(([name, sql]) => STATES.map(([state, alter, code]) => [name, state, alter, code, sql] as const)))(
    'K4 %s: a trigger that is %s is re-created enabled', async (_name, _state, alter, code, sql) => {
      await inTx(async () => {
        await pg.query(`ALTER TABLE public.user_merge_consents ${alter} user_merge_consents_guard`);
        expect((await trigger())?.enabled).toBe(code);
        await pg.query(sql);
        const tr = await trigger();
        expect(tr?.def).toBe(WANT);
        expect(tr?.enabled).toBe('O');
        await refusedConsumedInsert();
      });
    });
});

describe('#9842 K6: the production preflight', () => {
  /**
   * The preflight's two result sets. The first test runs it as the runner does, in a READ ONLY transaction; the rows that first change
   * the trigger cannot (READ ONLY must come before any write in the transaction), so they run the same text after their change.
   */
  const preflight = async (readOnly = false) => {
    if (readOnly) await pg.query('SET TRANSACTION READ ONLY');
    const results = await pg.query(PREFLIGHT) as unknown as { rows: Record<string, unknown>[] }[];
    expect(results).toHaveLength(2);
    return { first: results[0].rows[0], second: results[1].rows[0] };
  };

  // Mutant: any predicate dropped from the preflight's FILTER (its changed row then reads kept_as_is 1).
  it('reads kept_as_is 1 on the guard\'s own trigger, with the function present and the table in public', async () => {
    await inTx(async () => {
      const { first, second } = await preflight(true);
      expect(first).toMatchObject({ user_merge_consents_resolves_to: 'user_merge_consents', guard_function_present: true });
      expect(second).toEqual({ guard_triggers: '1', kept_as_is: '1' });
    });
  });

  it.each(FIELDS)('reads kept_as_is 0 on a trigger that differs in %s', async (_field, def) => {
    await inTx(async () => {
      await pg.query(OTHER_FN);
      await pg.query('DROP TRIGGER user_merge_consents_guard ON public.user_merge_consents');
      await pg.query(`CREATE TRIGGER user_merge_consents_guard ${def}`);
      expect((await preflight()).second).toEqual({ guard_triggers: '1', kept_as_is: '0' });
    });
  });

  it('reads guard_triggers 0 on a missing trigger, and kept_as_is 0 on a disabled, a replica-only and an always-enabled one', async () => {
    await inTx(async () => {
      await pg.query('DROP TRIGGER user_merge_consents_guard ON public.user_merge_consents');
      expect((await preflight()).second).toEqual({ guard_triggers: '0', kept_as_is: '0' });
    });
    for (const alter of ['DISABLE TRIGGER', 'ENABLE REPLICA TRIGGER', 'ENABLE ALWAYS TRIGGER']) {
      await inTx(async () => {
        await pg.query(`ALTER TABLE public.user_merge_consents ${alter} user_merge_consents_guard`);
        expect((await preflight()).second, alter).toEqual({ guard_triggers: '1', kept_as_is: '0' });
      });
    }
  });
});
