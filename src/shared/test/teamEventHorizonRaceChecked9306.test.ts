/**
 * #9306: `raceCheckedHorizonDb` routes a statement that embeds the horizon through `checkedTeamEventRead`, judged from the
 * settle point, so a transaction of another database that ends during the statement (the #8569 commit race) repeats it
 * instead of showing as a missing row, a lag line on a caught-up App or a probe fault. Driven on a stand-in client that
 * answers the helper's own statements, so the race is deterministic (the file's loaded-run reproduction is in the PR).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/index.js';
import { thisDatabaseEventHorizon } from '../integrations/db/eventHorizon.js';
import { embedsEventHorizon, HORIZON_STATEMENT_KEY, raceCheckedHorizonDb, VIA_CLIENT_REPEAT_BUDGET_MS } from './teamEventHorizon.js';

type Statement = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
// #9367: the REAL fragment, not a hand-written one, so a rewrite of `thisDatabaseEventHorizon()` that loses what the detection looks for
// turns every test of this file red instead of un-routing the statements silently.
const HORIZON = thisDatabaseEventHorizon();

/**
 * `endsDuring`: how many of the product statement's runs a recorded transaction ends in (the race). `via` is a second client
 * that runs the product statement only (a transaction client of the same database), each run taking `runMs` of fake time.
 */
function standIn(options: { endsDuring: number; fails?: 'always' | 'first'; runMs?: number; baseRefusesProduct?: boolean }) {
  const seen: string[] = [];
  let productRuns = 0;
  const runProduct = (): unknown => {
    productRuns += 1;
    seen.push('product');
    if (options.runMs) vi.setSystemTime(Date.now() + options.runMs);
    if (options.fails === 'always' || (options.fails === 'first' && productRuns === 1)) throw new Error('integer out of range');
    return [{ run: productRuns }];
  };
  const $queryRaw: Statement = async (strings, ...values) => {
    const text = strings.join('?');
    // The same detection `raceCheckedHorizonDb` uses, not a substring of its own.
    if (embedsEventHorizon(values) && text.includes('PRODUCT')) {
      if (options.baseRefusesProduct) throw new Error('the product statement ran on base, not on via');
      return runProduct();
    }
    if (text.includes('AS done')) { seen.push('done'); return [{ done: true }]; }
    if (text.includes('pg_snapshot_xip(pg_current_snapshot()) t')) { seen.push('open'); return [{ open: ['41'] }]; }
    if (text.includes('unnest')) { seen.push('ended'); return [{ ended: productRuns <= options.endsDuring ? ['41'] : [] }]; }
    if (text.includes('pg_current_xact_id()::text')) { seen.push('fresh-xid'); return [{ x: '999' }]; }
    seen.push(`other:${text}`);
    return [{ other: true }];
  };
  const db = { $queryRaw } as unknown as Parameters<typeof raceCheckedHorizonDb>[0];
  const via = { $queryRaw: (async () => runProduct()) as Statement } as unknown as Parameters<typeof raceCheckedHorizonDb>[0];
  return { db, via, seen, runs: () => productRuns };
}
const product = (db: { $queryRaw: Statement }) => db.$queryRaw`PRODUCT ${HORIZON}` as Promise<Array<{ run: number }>>;

describe('#9367 the detection of a horizon statement', () => {
  it('finds the real thisDatabaseEventHorizon() fragment, with or without its own snapshot, and nothing else', () => {
    expect(embedsEventHorizon([thisDatabaseEventHorizon()])).toBe(true);
    expect(embedsEventHorizon([1, thisDatabaseEventHorizon(Prisma.sql`pg_current_snapshot()`)])).toBe(true);
    expect(HORIZON_STATEMENT_KEY).toBe('pg_snapshot_xmax'); // spelled out here, so changing the key and the fragment together is not silent
    expect(thisDatabaseEventHorizon().sql).toContain('pg_snapshot_xmax');
    expect(embedsEventHorizon([])).toBe(false);
    expect(embedsEventHorizon([null, undefined, 'pg_snapshot_xmax', { sql: 5 }, Prisma.sql`SELECT 1`])).toBe(false);
  });
});

describe('#9306 raceCheckedHorizonDb', () => {
  it('repeats a horizon statement during which a recorded transaction of another database ended, and returns the last run', async () => {
    const s = standIn({ endsDuring: 1 });
    const checked = raceCheckedHorizonDb(s.db, () => '100') as unknown as { $queryRaw: Statement };
    expect(await product(checked)).toEqual([{ run: 2 }]);
    expect(s.runs()).toBe(2);
    expect(s.seen).not.toContain('fresh-xid'); // judged from the settle point, never from a fresh id above a test's own holder
  });

  it('runs a horizon statement once when nothing ended during it', async () => {
    const s = standIn({ endsDuring: 0 });
    const checked = raceCheckedHorizonDb(s.db, () => '100') as unknown as { $queryRaw: Statement };
    expect(await product(checked)).toEqual([{ run: 1 }]);
    expect(s.runs()).toBe(1);
  });

  it('repeats a horizon statement that REJECTED while a recorded transaction ended (the lowered horizon is the cause)', async () => {
    const s = standIn({ endsDuring: 1, fails: 'first' });
    const checked = raceCheckedHorizonDb(s.db, () => '100') as unknown as { $queryRaw: Statement };
    expect(await product(checked)).toEqual([{ run: 2 }]);
  });

  it('throws the rejection of a horizon statement during which nothing ended: a real fault is not retried', async () => {
    const s = standIn({ endsDuring: 0, fails: 'always' });
    const checked = raceCheckedHorizonDb(s.db, () => '100') as unknown as { $queryRaw: Statement };
    await expect(product(checked)).rejects.toThrow('integer out of range');
    expect(s.runs()).toBe(1);
  });

  it('leaves every other statement untouched, and a test that has not settled yet is not wrapped', async () => {
    const s = standIn({ endsDuring: 1 });
    const checked = raceCheckedHorizonDb(s.db, () => '100') as unknown as { $queryRaw: Statement };
    await checked.$queryRaw`SELECT 1`;
    expect(s.seen).toEqual(['other:SELECT 1']);
    const unsettled = standIn({ endsDuring: 1 });
    const bare = raceCheckedHorizonDb(unsettled.db, () => undefined) as unknown as { $queryRaw: Statement };
    expect(await product(bare)).toEqual([{ run: 1 }]);
    expect(unsettled.seen).toEqual(['product']);
  });
});

describe('#9367 raceCheckedHorizonDb with a client to run the statement on', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('runs the statement on `via` and its checks on `base`', async () => {
    const s = standIn({ endsDuring: 1, baseRefusesProduct: true }); // base answers the helper's own statements only
    const checked = raceCheckedHorizonDb(s.db, () => '100', s.via) as unknown as { $queryRaw: Statement };
    expect(await product(checked)).toEqual([{ run: 2 }]);
    expect(s.seen).toEqual(['done', 'open', 'product', 'ended', 'done', 'open', 'product', 'ended']);
    expect(s.seen.filter(x => x === 'product')).toHaveLength(2);
  });

  it('repeats a statement that rejected on `via` while a recorded transaction ended, and throws a rejection during which nothing ended', async () => {
    const raced = standIn({ endsDuring: 1, fails: 'first', baseRefusesProduct: true });
    const checked = raceCheckedHorizonDb(raced.db, () => '100', raced.via) as unknown as { $queryRaw: Statement };
    expect(await product(checked)).toEqual([{ run: 2 }]);
    const real = standIn({ endsDuring: 0, fails: 'always', baseRefusesProduct: true });
    const onVia = raceCheckedHorizonDb(real.db, () => '100', real.via) as unknown as { $queryRaw: Statement };
    await expect(product(onVia)).rejects.toThrow('integer out of range');
    expect(real.runs()).toBe(1);
  });

  it(`gives up a repeat on a transaction client after ${VIA_CLIENT_REPEAT_BUDGET_MS / 1000} s, inside Prisma's 5 s timeout; on the client itself the budget is 20 s`, async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const viaRun = standIn({ endsDuring: Number.POSITIVE_INFINITY, runMs: 1_500 });
    const onVia = raceCheckedHorizonDb(viaRun.db, () => '100', viaRun.via) as unknown as { $queryRaw: Statement };
    await expect(product(onVia)).rejects.toThrow(/kept ending during the read for 4 seconds/);
    expect(viaRun.runs()).toBe(3); // 1.5 s a run: the third ends past the 4 s budget

    const plain = standIn({ endsDuring: Number.POSITIVE_INFINITY, runMs: 1_500 });
    const onBase = raceCheckedHorizonDb(plain.db, () => '100') as unknown as { $queryRaw: Statement };
    await expect(product(onBase)).rejects.toThrow(/kept ending during the read for 20 seconds/);
    expect(plain.runs()).toBe(14);
  });
});
