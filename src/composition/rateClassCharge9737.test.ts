/**
 * amalit-server#9737 (follow-ups of #9711): what the charge does with a call that has no identity, and with a charged field that has no
 * request context. Terms are defined in the header of `rateClassCharge.ts`: a *count-only* row never refuses over a limit; a *busy*
 * (memory) class is FAN_OUT_READS, WRITES or OTHER_READS; CREDENTIALS and OUTBOUND are *closed* classes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { chargeClass, withRootFieldClassCharge } from './rateClassCharge.js';
import { RATE_CLASS_TABLE, type RateRow } from './rateClassTable.js';

beforeEach(async () => { await cleanDb(db); });
afterEach(() => { vi.restoreAllMocks(); });

const OPERATION = {} as never; // the object a request's admissions queue on
const NO_IDENTITY = { internal: false } as const; // no person, App key or address: the limiter has nothing to count by
const table = (row: RateRow) => new Map<string, RateRow>([['Query.probe', row]]);
const charge = (row: RateRow) => chargeClass(OPERATION, { db, workerCredential: null, limiterIdentity: NO_IDENTITY }, 'Query', 'probe', { table: table(row) });
const bucketCount = () => db.rateLimitBucket.count();

describe('#9737 every charged row of today\'s table is count-only (one premise of the skip and of the no-context path; the other is that its class is busy)', () => {
  it('has at least one charged row, and none that refuses, so a refusing row is a change to be reviewed', () => {
    const charged = [...RATE_CLASS_TABLE].filter(([, r]) => r.status === 'charged');
    expect(charged.length).toBeGreaterThan(0); // an empty table would pass the check below for nothing
    const refusing = charged.filter(([, r]) => r.countOnly !== true).map(([k]) => k);
    expect(refusing).toEqual([]);
  });
});

describe('#9737 (p2-1) the no-identity skip is for a count-only row of a busy class, nothing wider', () => {
  it('a count-only row of a busy class is skipped: not counted, no refusal', async () => {
    for (const fieldClass of ['FAN_OUT_READS', 'WRITES', 'OTHER_READS'] as const) {
      await expect(charge({ status: 'charged', fieldClass, countOnly: true }), fieldClass).resolves.toBeUndefined();
    }
    expect(await bucketCount()).toBe(0);
  });

  it('CREDENTIALS and OUTBOUND refuse a call with no identity, count-only or not', async () => {
    for (const fieldClass of ['CREDENTIALS', 'OUTBOUND'] as const) {
      for (const countOnly of [true, false]) {
        await expect(charge({ status: 'charged', fieldClass, countOnly }), `${fieldClass} countOnly=${countOnly}`).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      }
    }
  });

  it('a row of a busy class that is not count-only refuses such a call too (a future enforcing row)', async () => {
    await expect(charge({ status: 'charged', fieldClass: 'FAN_OUT_READS' })).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('#9737 (p2-2) a charged field called without a request context', () => {
  const wrap = (row: RateRow, resolver: () => Promise<string>) =>
    withRootFieldClassCharge({ Query: { probe: resolver } }, table(row)).Query.probe as (...a: unknown[]) => Promise<string>;

  it('a count-only row goes on uncounted and logs the miss', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const ran = vi.fn(async () => 'ok');
    await expect(wrap({ status: 'charged', fieldClass: 'FAN_OUT_READS', countOnly: true }, ran)({}, {}, undefined, {})).resolves.toBe('ok');
    expect(ran).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/Query\.probe was called without a request context/));
    expect(await bucketCount()).toBe(0);
  });

  it('a row that refuses, and a closed class even count-only, throws without a request context, and its resolver does not run (new with #9744: before it, a count-only row went on uncounted whatever its class)', async () => {
    const rows: RateRow[] = [
      { status: 'charged', fieldClass: 'CREDENTIALS' }, { status: 'charged', fieldClass: 'FAN_OUT_READS' },
      { status: 'charged', fieldClass: 'CREDENTIALS', countOnly: true }, { status: 'charged', fieldClass: 'OUTBOUND', countOnly: true },
    ];
    for (const row of rows) {
      const ran = vi.fn(async () => 'ok');
      await expect(wrap(row, ran)({}, {}, undefined, {}), JSON.stringify(row)).rejects.toThrow(/without a request context/);
      expect(ran).not.toHaveBeenCalled();
    }
  });
});
