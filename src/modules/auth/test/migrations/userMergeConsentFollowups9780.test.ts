/**
 * #9780 (follow-ups of #9734, the merge consent guard; refs #5212): the pins the seats of #9734 deferred, and the two changes of the trigger.
 * Each test says, in a `Mutant:` line, what removing makes it red; the PR lists the runs.
 *  B1  beginUserMergeConsent's expiry is exactly MERGE_CONSENT_TTL_MS after the creation time the database stamped (item 1);
 *  B2  the same call writes the consent in ONE statement, no update of expires_at (item 6);
 *  B3  the trigger moves expires_at with the stamp, keeping the lifetime the caller wrote (item 6);
 *  B4  a consumed_at that is set never changes: not cleared, not moved, and spending it again is refused (item 4, item 9);
 *  B5  two consents never share a proof hash (item 9);
 *  B6  the guard and the record function, as the migration and the shared source create them, carry `SET search_path = public, pg_temp` (item 2).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { transportRateIdentity } from '../../lib/rateLimit/identity.js';
import { beginUserMergeConsent, consumeUserMergeConsent, MERGE_CONSENT_TTL_MS } from '../../lib/userMergeConsent.js';
import { approvedMergeProof } from '../mergeConsent.js';

const read = (p: string) => readFileSync(new URL(`../../../../../prisma/${p}`, import.meta.url), 'utf8');
const digest = (proof: string) => createHash('sha256').update(proof).digest('hex');
let pg: Client;
let s: string;
let t: string;
let admin: string;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  const mk = async (n: number, name: string, roles: ('ADMIN')[] = []) =>
    (await db.user.create({ data: { id: generateId(), githubId: 97800 + n, githubUsername: name, ...(roles.length ? { roles } : {}) } })).id;
  s = await mk(1, 'fu-source');
  t = await mk(2, 'fu-target');
  admin = await mk(3, 'fu-admin', ['ADMIN']);
});

const insertConsent = (hash: string, over: { createdAt?: string; expiresAt?: string } = {}) =>
  pg.query(
    `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'FULL_CONSOLIDATION', $6::timestamp, $7::timestamp) RETURNING id`,
    [generateId(), hash, s, t, admin, over.createdAt ?? new Date().toISOString(), over.expiresAt ?? new Date(Date.now() + MERGE_CONSENT_TTL_MS).toISOString()],
  );
const refusedWith = async (run: () => Promise<unknown>, pattern: RegExp, code: string) => {
  await pg.query('SAVEPOINT g');
  let error: { message?: string; code?: string } | undefined;
  try { await run(); } catch (e) { error = e as typeof error; }
  await pg.query('ROLLBACK TO SAVEPOINT g');
  await pg.query('RELEASE SAVEPOINT g');
  expect(error?.message ?? 'NOT REFUSED').toMatch(pattern);
  expect(error?.code).toBe(code);
};
const inTx = async (fn: () => Promise<void>) => { await pg.query('BEGIN'); try { await fn(); } finally { await pg.query('ROLLBACK'); } };
const begin = () => beginUserMergeConsent(db, s, t, admin, transportRateIdentity({ workerCredential: null, userId: admin }));

describe('#9780 B1/B2: beginUserMergeConsent', () => {
  // Only usually red under that mutant: on a fast database the stamp can round to the same millisecond as the application's clock read. B3 is the
  // deterministic pin of the move (a backdated raw insert), and is red under it every time.
  // Mutant: the trigger without the move of expires_at (`NEW.expires_at := NEW.expires_at + (stamp - NEW.created_at)`), so the expiry stays
  // counted from the clock the application read some statements before the insert: the difference is then TTL minus those milliseconds.
  it('expires exactly MERGE_CONSENT_TTL_MS after the created_at the database stamped, and answers that expiry', async () => {
    const { proof, expiresAt } = await begin();
    const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: digest(proof) } });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(MERGE_CONSENT_TTL_MS);
    expect(expiresAt.getTime()).toBe(row.expiresAt.getTime());
  });

  // Mutant: beginUserMergeConsent back to an insert followed by `userMergeConsent.update({ data: { expiresAt } })`.
  it('writes the consent in one statement: no UPDATE of user_merge_consents', async () => {
    await pg.query(`CREATE TABLE IF NOT EXISTS zz_consent_updates (n serial)`);
    await pg.query(`CREATE OR REPLACE FUNCTION zz_count_consent_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO zz_consent_updates DEFAULT VALUES; RETURN NEW; END $$`);
    await pg.query(`CREATE TRIGGER zz_count AFTER UPDATE ON user_merge_consents FOR EACH ROW EXECUTE FUNCTION zz_count_consent_update()`);
    try {
      await begin();
      expect((await pg.query('SELECT count(*)::int AS n FROM user_merge_consents')).rows[0].n).toBe(1);
      expect((await pg.query('SELECT count(*)::int AS n FROM zz_consent_updates')).rows[0].n).toBe(0);
    } finally {
      await pg.query(`DROP TRIGGER IF EXISTS zz_count ON user_merge_consents`);
      await pg.query(`DROP FUNCTION IF EXISTS zz_count_consent_update()`);
      await pg.query(`DROP TABLE IF EXISTS zz_consent_updates`);
    }
  });
});

describe('#9780 B3: the guard moves expires_at with the stamp', () => {
  // Mutant: the INSERT branch without the move of expires_at.
  it('keeps the lifetime the caller wrote, counted from the stamp, whatever created_at it wrote', async () => {
    await insertConsent('moved', { createdAt: '2001-01-01T00:00:00Z', expiresAt: '2001-01-01T00:15:00Z' });
    const r = (await pg.query(`SELECT extract(epoch FROM (expires_at - created_at)) AS life, created_at > (now() AT TIME ZONE 'UTC') - interval '1 minute' AS stamped FROM user_merge_consents WHERE proof_hash = 'moved'`)).rows[0];
    expect(Number(r.life)).toBe(900);
    expect(r.stamped).toBe(true);
  });
});

describe('#9780 B4: a consumed_at that is set never changes', () => {
  const spent = async (hash: string) => { await insertConsent(hash); await pg.query(`UPDATE user_merge_consents SET consumed_at = now() WHERE proof_hash = $1`, [hash]); };

  // Mutant: the guard without the `OLD.consumed_at IS NOT NULL ...` refusal.
  it('refuses clearing it and moving it (SQLSTATE 23514), and the row is unchanged', async () => {
    await spent('done');
    const before = (await pg.query(`SELECT consumed_at FROM user_merge_consents WHERE proof_hash = 'done'`)).rows[0].consumed_at;
    await inTx(async () => {
      await refusedWith(() => pg.query(`UPDATE user_merge_consents SET consumed_at = NULL WHERE proof_hash = 'done'`), /stays spent/, '23514');
      await refusedWith(() => pg.query(`UPDATE user_merge_consents SET consumed_at = consumed_at + interval '1 second' WHERE proof_hash = 'done'`), /stays spent/, '23514');
    });
    expect((await pg.query(`SELECT consumed_at FROM user_merge_consents WHERE proof_hash = 'done'`)).rows[0].consumed_at).toEqual(before);
  });

  // Mutant: `IS DISTINCT FROM` written as `<>` (a NULL compares to nothing), or the refusal on every UPDATE of a spent row.
  it('lets a spent consent keep its own value, and its other columns still change', async () => {
    await spent('done');
    const r = await pg.query(`UPDATE user_merge_consents SET consumed_at = consumed_at, expires_at = expires_at + interval '1 hour', source_login_method = 'z' WHERE proof_hash = 'done'`);
    expect(r.rowCount).toBe(1);
  });

  // Mutant: consumeUserMergeConsent without `consumed_at IS NULL` in its WHERE: the refusal then comes from the trigger, with another code.
  it('re-consuming a consumed consent is MERGE_CONSENT_REQUIRED, from the function, and consumed_at stays as the first spend set it', async () => {
    const proof = await approvedMergeProof(db, s, t, admin);
    const consume = () => db.$transaction((tx) => consumeUserMergeConsent(tx, proof, s, t, admin));
    await consume();
    const first = (await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: digest(proof) } })).consumedAt;
    expect(first).not.toBeNull();
    await expect(consume()).rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_REQUIRED' } });
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: digest(proof) } })).consumedAt).toEqual(first);
  });
});

describe('#9780 B5: duplicate proof hashes', () => {
  // Mutant: the unique index on proof_hash dropped (prisma/schema.prisma `@unique`).
  it('a second consent with the same proof hash is refused (SQLSTATE 23505), and the first stays one row', async () => {
    await insertConsent('same');
    await inTx(async () => { await refusedWith(() => insertConsent('same'), /duplicate key|unique/i, '23505'); });
    expect((await pg.query(`SELECT count(*)::int AS n FROM user_merge_consents WHERE proof_hash = 'same'`)).rows[0].n).toBe(1);
  });
});

describe('#9780 B6: the search_path of the guard and of the record function', () => {
  // post-push.sql ends with guard-search-path-invariants.sql, which pins the search_path of EVERY function of schema public, so the live
  // test database carries `SET search_path` on these two whatever their own CREATE says: reading pg_proc there proves nothing about the
  // text that production runs. That text is the migration, which no sweep follows. So each source is APPLIED here, inside a transaction
  // that is rolled back, and the catalog is read straight after, with no sweep in between.
  // Mutant: `SET search_path = public, pg_temp` dropped from either CREATE in the migration or in the shared source (the live-database
  // reads in the last test stay green under it, which is why they are not the pin).
  const MIGRATION = read('migrations/20261231140000_user_merge_consent_guard_keep_trigger/migration.sql');
  const SOURCE = read('user-merge-record-invariants.sql');
  const FNS = [['hadron_user_merge_consent_guard()', false], ['hadron_record_user_merge(text, text, text, text, jsonb)', true]] as const;
  const configOf = async (fn: string) => (await pg.query(`SELECT proconfig, prosecdef FROM pg_proc WHERE oid = to_regprocedure('public.${fn}')`)).rows[0];

  it.each([['the newest migration', MIGRATION], ['the shared source', SOURCE]])('%s creates both functions with search_path = public, pg_temp', async (_name, sql) => {
    await pg.query('BEGIN');
    try {
      await pg.query(sql);
      for (const [fn, definer] of FNS) {
        const r = await configOf(fn);
        expect(r.proconfig, fn).toEqual(['search_path=public, pg_temp']);
        expect(r.prosecdef, fn).toBe(definer);
      }
    } finally { await pg.query('ROLLBACK'); }
  });

  it('the live functions are pinned too (by the sweep as well as by their own CREATE)', async () => {
    for (const [fn] of FNS) expect((await configOf(fn)).proconfig, fn).toEqual(['search_path=public, pg_temp']);
  });
});
