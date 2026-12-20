import { describe, expect, it } from 'vitest';
import { acquireAdvisoryKeySet } from './lockSet.js';
import { recordingTx } from '../test/recordingTx.js';

describe('acquireAdvisoryKeySet (#6153: the general lock set)', () => {
  it('an empty set makes no database call', async () => {
    const { tx, calls } = recordingTx();
    await acquireAdvisoryKeySet(tx, []);
    expect(calls).toEqual([]);
  });

  it('one distinct key, given twice, is one lock statement on the two hashed texts and no resolution query', async () => {
    const { tx, calls } = recordingTx();
    await acquireAdvisoryKeySet(tx, [{ domain: 'd', key: 'k' }, { domain: 'd', key: 'k' }]);
    expect(calls).toEqual([{ kind: 'execute', sql: 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', values: ['d', 'k'] }]);
  });

  it('two texts that only differ in where the parts split are two keys', async () => {
    const { tx, calls } = recordingTx([{ h1: 1, h2: 1 }, { h1: 2, h2: 2 }]);
    await acquireAdvisoryKeySet(tx, [{ domain: 'ab', key: 'c' }, { domain: 'a', key: 'bc' }]);
    expect(JSON.parse(calls[0].values[0] as string)).toEqual([{ domain: 'ab', key: 'c' }, { domain: 'a', key: 'bc' }]);
    // Both inputs reach the resolution query as two entries; the database-backed case (lockSet.db6276.test.ts) checks
    // that two locks are really held, which this recording cannot.
  });

  it('several keys are resolved in ONE query and locked one awaited statement per distinct pair, in signed pair order', async () => {
    // The answer comes back unordered, with one collision (two inputs resolving to the same pair) and negative halves.
    const { tx, calls } = recordingTx([{ h1: 5, h2: -1 }, { h1: -7, h2: 9 }, { h1: 5, h2: -3 }, { h1: -7, h2: 9 }]);
    await acquireAdvisoryKeySet(tx, [{ domain: 'm', key: 'x' }, { domain: 'm', key: 'y' }, { domain: 'n', key: 'x' }, { domain: 'n', key: 'z' }]);
    expect(calls.map((c) => c.kind)).toEqual(['query', 'execute', 'execute', 'execute']);
    expect(calls[0].sql).toBe(
      'SELECT hashtext(k.domain) AS h1, hashtext(k.key) AS h2 FROM jsonb_to_recordset(?::jsonb) AS k(domain text, key text)',
    );
    expect(calls.slice(1).map((c) => c.values)).toEqual([[-7, 9], [5, -3], [5, -1]]);
    expect(calls[1].sql).toBe('SELECT pg_advisory_xact_lock(?::int, ?::int)');
  });
});
