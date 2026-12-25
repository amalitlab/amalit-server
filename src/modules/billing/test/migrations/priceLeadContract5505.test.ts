/**
 * #5505 CONTRACT step (hrn:node:hadronmemory.com:specs:cor:dmo:170:06, Holger A 2026-11-28; Xan's gate and its amendment):
 * the price-row trigger's INSERT arm refuses a row dated earlier than the DATABASE clock plus the cache lifetime. The
 * expand step (#5512) already made `setAiModelPrice` write rows this bound accepts and recognise its refusal; the
 * previous image's default (`now + PRICE_CACHE_TTL_MS` on the app clock) is retired, and Hugo confirms that on the PR.
 *
 * Red on main: pins 1 to 4 and 8 (main's INSERT arm refuses only the past, with its own wording), pin 6 (no migration
 * carries the bound). Pins 5, 7 and 9 are guards that hold before and after: the opt-out and the other arms.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateId } from '../../../../shared/lib/id.js';
import { PRICE_CACHE_TTL_MS, PRICE_ROW_LEAD_REFUSAL_PREFIX } from '../../lib/metering/priceCache.js';
import { suiteRoleCapabilities } from '../../../../shared/test/roleCapabilities.js';

const caps = await suiteRoleCapabilities();

const PRISMA = new URL('../../../../../prisma/', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, PRISMA), 'utf8');
const SOURCE = read('ai-model-price-invariants.sql');
const PRIOR_MIGRATION = read('migrations/20261127230000_ai_model_prices_not_past_dated/migration.sql');
const CONTRACT_DIR = readdirSync(new URL('migrations/', PRISMA)).find((d) => d.endsWith('_ai_model_prices_lead_contract'));
const LEAD_S = PRICE_CACHE_TTL_MS / 1000;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

// `at` is a SQL expression and is interpolated: pass constants only. `model` is bound.
const ins = (at: string, model = 'claude-lead-contract') => pg.query(
  `INSERT INTO ai_model_prices (id, provider, model, tier, input_micro_cents_per_mtok, output_micro_cents_per_mtok, effective_at)
   VALUES ($1, 'anthropic', $2, 1, 7, 9, ${at})`, [generateId(), model]);
const ahead = (s: number) => `(clock_timestamp() AT TIME ZONE 'UTC') + interval '${s} seconds'`;
const inTx = async (fn: () => Promise<void>) => {
  await pg.query('BEGIN');
  try { await fn(); } finally { await pg.query('ROLLBACK'); }
};
const refused = async (at: string) => {
  await pg.query('SAVEPOINT s');
  const err = await ins(at).then(() => null, (e: unknown) => e as { code?: string; message?: string });
  await pg.query('ROLLBACK TO SAVEPOINT s');
  return err;
};

describe('#5505 contract: the database enforces the lead', () => {
  it('pin 1: 30 s ahead is refused 23514 with the recognised wording, as the owner without the setting', async () => {
    await inTx(async () => {
      const err = await refused(ahead(30));
      expect(err?.code).toBe('23514');
      expect(err?.message).toMatch(new RegExp(`^${PRICE_ROW_LEAD_REFUSAL_PREFIX} ${LEAD_S} seconds from now`));
    });
  });

  it('pin 2: the past and now are refused; 61 s ahead is accepted', async () => {
    await inTx(async () => {
      expect((await refused(ahead(-1)))?.code).toBe('23514');
      expect((await refused(ahead(0)))?.code).toBe('23514');
      await ins(ahead(LEAD_S + 1));
    });
  });

  it('pin 3: the bound follows the session TimeZone the same way (UTC compare, never a bare clock)', async () => {
    for (const tz of ['Pacific/Kiritimati', 'Pacific/Pago_Pago']) {
      await inTx(async () => {
        await pg.query(`SET LOCAL TimeZone = '${tz}'`);
        expect((await refused(ahead(30)))?.code).toBe('23514');
        await ins(ahead(LEAD_S + 1));
      });
    }
  });

  // #8028: creates a role (CREATEROLE or a superuser); skips, visibly, under the merge train's role, and runs in hosted CI.
  it.skipIf(!caps.createRole)('pin 4: a non-owner is refused at 30 s and past, with the setting on; it inserts 2 minutes ahead', async () => {
    await inTx(async () => {
      await pg.query('CREATE ROLE hadron_5505_serve NOLOGIN');
      await pg.query('GRANT USAGE ON SCHEMA public TO hadron_5505_serve');
      await pg.query('GRANT INSERT, SELECT ON ai_model_prices TO hadron_5505_serve');
      await pg.query('SET LOCAL ROLE hadron_5505_serve');
      await pg.query(`SET LOCAL hadron.allow_past_price_row = 'on'`);
      expect((await refused(`'2020-01-01'`))?.code).toBe('23514');
      expect((await refused(ahead(30)))?.code).toBe('23514');
      await ins(ahead(120));
    });
  });

  it('pin 5 (guard): the owner with the setting on still inserts a past row and one 30 s ahead; any other value does not opt out', async () => {
    await inTx(async () => {
      await pg.query(`SET LOCAL hadron.allow_past_price_row = 'on'`);
      await ins(`'2020-01-01'`);
      await ins(ahead(30));
    });
    await inTx(async () => {
      await pg.query(`SET LOCAL hadron.allow_past_price_row = 'true'`);
      expect((await refused(`'2020-01-01'`))?.code).toBe('23514');
    });
  });

  it('pin 6: the bound is written once in SQL, equal to PRICE_CACHE_TTL_MS, in the shared source and in the new migration', () => {
    expect(CONTRACT_DIR, 'a migration named *_ai_model_prices_lead_contract').toBeDefined();
    const migration = read(`migrations/${CONTRACT_DIR}/migration.sql`);
    for (const sql of [SOURCE, migration]) {
      const bounds = [...sql.matchAll(/interval '(\d+) seconds'/g)].map((m) => Number(m[1]) * 1000);
      expect(bounds).toEqual([PRICE_CACHE_TTL_MS]);
    }
    expect(migration.endsWith(SOURCE)).toBe(true);
  });

  it('pin 7 (guard): the UPDATE and DELETE arms, the user-merge function and the trigger are byte-identical to the prior migration', () => {
    const tail = (sql: string) => sql.slice(sql.indexOf("  IF TG_OP = 'DELETE' THEN"));
    expect(tail(SOURCE)).toBe(tail(PRIOR_MIGRATION));
    const head = (sql: string) => sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION hadron_ai_model_price_user_merged'), sql.indexOf('CREATE OR REPLACE FUNCTION hadron_ai_model_prices_kept'));
    expect(head(SOURCE)).toBe(head(PRIOR_MIGRATION));
    expect(SOURCE).toContain('SET search_path = public, pg_temp AS $$');
  });

  it('pin 8: the migration is CREATE OR REPLACE FUNCTION and the trigger only; no data change; dated after the waiting migrations (an explicit ordering dependency on #6450, 20261215000000)', () => {
    expect(CONTRACT_DIR).toBeDefined();
    const code = read(`migrations/${CONTRACT_DIR}/migration.sql`).split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      .replace(/\$\$[\s\S]*?\$\$/g, '$$$$'); // function bodies blanked: only the top-level statements remain
    const statements = code.split(';').map((x) => x.trim().split(/\s+/).slice(0, 4).join(' ')).filter(Boolean);
    expect(statements).toEqual([
      'CREATE OR REPLACE FUNCTION', 'CREATE OR REPLACE FUNCTION', 'DROP TRIGGER IF EXISTS', 'CREATE TRIGGER ai_model_prices_kept BEFORE',
    ]);
    expect(CONTRACT_DIR!.slice(0, 14) > '20261215000000').toBe(true); // the latest waiting in the queue: #6450
  });

  it('pin 9 (guard): replaying the migration on a populated table leaves every row untouched', async () => {
    expect(CONTRACT_DIR).toBeDefined();
    const migration = read(`migrations/${CONTRACT_DIR}/migration.sql`);
    await inTx(async () => {
      await pg.query(`SET LOCAL hadron.allow_past_price_row = 'on'`);
      await ins(`'2020-01-01'`, 'claude-replay-a');
      await ins(ahead(120), 'claude-replay-b');
      const before = await pg.query(`SELECT * FROM ai_model_prices WHERE model LIKE 'claude-replay-%' ORDER BY model`);
      await pg.query(migration);
      await pg.query(migration);
      const after = await pg.query(`SELECT * FROM ai_model_prices WHERE model LIKE 'claude-replay-%' ORDER BY model`);
      expect(after.rows).toEqual(before.rows);
      expect(after.rows).toHaveLength(2);
    });
  });
});
