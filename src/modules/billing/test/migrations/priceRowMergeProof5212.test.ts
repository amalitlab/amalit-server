/**
 * #5212 item 6: the price-row trigger (ai-model-price-invariants.sql, #5208) lets an audit user id move only along a `user_merges` row,
 * and the only writer of that row is hadron_record_user_merge, which writes it only for a consent an EARLIER transaction created and THIS
 * one consumed. So a consent alone, and a consent the same transaction created, move nothing. (The serve role's lack of INSERT on
 * user_merges is the verifier's: scripts/db/verify-runtime-role.test.ts; a single-role suite runs as the owner.)
 */
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

let pg: Client;
let s: string;
let t: string;
let price: string;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  const mk = async (n: number, name: string) => (await db.user.create({ data: { id: generateId(), githubId: 52140 + n, githubUsername: name } })).id;
  s = await mk(1, 'price-source');
  t = await mk(2, 'price-target');
  price = generateId();
  await pg.query(
    `INSERT INTO ai_model_prices (id, provider, model, tier, input_micro_cents_per_mtok, output_micro_cents_per_mtok, effective_at, created_by)
     VALUES ($1, 'anthropic', 'claude-5212', 1, 7, 9, now() + interval '1 day', $2)`, [price, s]);
});

const consent = async (hash: string) => {
  await pg.query(
    `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, expires_at,
       source_login_at, source_login_method, target_login_at, target_login_method)
     VALUES ($1, $2, $3, $4, $4, 'FULL_CONSOLIDATION', now() + interval '1 hour', now(), 'x', now(), 'x')`, [generateId(), hash, s, t]);
  await pg.query('SELECT pg_sleep(0.01)');
};
const spend = (hash: string) => pg.query('UPDATE user_merge_consents SET consumed_at = now() WHERE proof_hash = $1', [hash]);
const record = (hash: string) => pg.query(`SELECT public.hadron_record_user_merge($1, $2, $2, $3, '{}'::jsonb)`, [s, t, hash]);
const repoint = () => pg.query('UPDATE ai_model_prices SET created_by = $1 WHERE id = $2', [t, price]);
const createdBy = async () => (await pg.query('SELECT created_by FROM ai_model_prices WHERE id = $1', [price])).rows[0].created_by;
async function inTx(fn: () => Promise<void>) {
  await pg.query('BEGIN');
  try { await fn(); } finally { await pg.query('ROLLBACK'); }
}
const REFUSAL = /Price rows are kept/;

describe('#5212 item 6: a price row\'s audit id moves only along a function-written merge', () => {
  it('with no merge row it is refused', async () => {
    await inTx(async () => { await expect(repoint()).rejects.toThrow(REFUSAL); });
    expect(await createdBy()).toBe(s);
  });

  it('a consent that was never recorded as a merge moves nothing, spent or not', async () => {
    await consent('h1');
    await inTx(async () => { await spend('h1'); await expect(repoint()).rejects.toThrow(REFUSAL); });
  });

  it('a consent created and spent by the same transaction cannot record the merge, so nothing moves', async () => {
    await inTx(async () => {
      await pg.query(
        `INSERT INTO user_merge_consents (id, proof_hash, source_user_id, target_user_id, requested_by, scope, expires_at,
           source_login_at, source_login_method, target_login_at, target_login_method)
         VALUES ($1, 'same', $2, $3, $3, 'FULL_CONSOLIDATION', now() + interval '1 hour', now(), 'x', now(), 'x')`, [generateId(), s, t]);
      await spend('same');
      await pg.query('SAVEPOINT r');
      await expect(record('same')).rejects.toThrow(/earlier transaction/);
      await pg.query('ROLLBACK TO SAVEPOINT r');
      await expect(repoint()).rejects.toThrow(REFUSAL);
    });
  });

  it('the function-written row, in the transaction that consumed an earlier consent, lets it move', async () => {
    await consent('h2');
    await inTx(async () => {
      await spend('h2');
      await record('h2');
      expect((await repoint()).rowCount).toBe(1);
      expect(await createdBy()).toBe(t);
    });
    expect(await createdBy()).toBe(s); // rolled back
  });
});
