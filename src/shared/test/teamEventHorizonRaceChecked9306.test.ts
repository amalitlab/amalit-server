/**
 * #9306: `raceCheckedHorizonDb` routes a statement that embeds the horizon through `checkedTeamEventRead`, judged from the
 * settle point, so a transaction of another database that ends during the statement (the #8569 commit race) repeats it
 * instead of showing as a missing row, a lag line on a caught-up App or a probe fault. Driven on a stand-in client that
 * answers the helper's own statements, so the race is deterministic (the file's loaded-run reproduction is in the PR).
 */
import { describe, expect, it } from 'vitest';
import { raceCheckedHorizonDb } from './teamEventHorizon.js';

type Statement = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
const HORIZON = { sql: '(SELECT least(pg_snapshot_xmax(pg_current_snapshot())))' }; // what thisDatabaseEventHorizon() puts in a statement

/** `endsDuring`: how many of the product statement's runs a recorded transaction ends in (the race). */
function standIn(options: { endsDuring: number; fails?: 'always' | 'first' }) {
  const seen: string[] = [];
  let productRuns = 0;
  const $queryRaw: Statement = async (strings, ...values) => {
    const text = strings.join('?');
    if (values.some(v => typeof (v as { sql?: string } | null)?.sql === 'string' && (v as { sql: string }).sql.includes('pg_snapshot_xmax')) && text.includes('PRODUCT')) {
      productRuns += 1;
      seen.push('product');
      if (options.fails === 'always' || (options.fails === 'first' && productRuns === 1)) throw new Error('integer out of range');
      return [{ run: productRuns }];
    }
    if (text.includes('AS done')) { seen.push('done'); return [{ done: true }]; }
    if (text.includes('pg_snapshot_xip(pg_current_snapshot()) t')) { seen.push('open'); return [{ open: ['41'] }]; }
    if (text.includes('unnest')) { seen.push('ended'); return [{ ended: productRuns <= options.endsDuring ? ['41'] : [] }]; }
    if (text.includes('pg_current_xact_id()::text')) { seen.push('fresh-xid'); return [{ x: '999' }]; }
    seen.push(`other:${text}`);
    return [{ other: true }];
  };
  const db = { $queryRaw } as unknown as Parameters<typeof raceCheckedHorizonDb>[0];
  return { db, seen, runs: () => productRuns };
}
const product = (db: { $queryRaw: Statement }) => db.$queryRaw`PRODUCT ${HORIZON}` as Promise<Array<{ run: number }>>;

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
