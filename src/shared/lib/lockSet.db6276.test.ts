/**
 * #6276: the multi-key path of the general lock set against a real database. The recorded-statement tests in
 * `lockSet.test.ts` answer the resolution query from a mock, so they cannot tell a broken `k(domain text, key text)`
 * resolution from a good one. Here the locks really are taken, and the test reads them back from `pg_locks`.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../integrations/db/client.js';
import { acquireAdvisoryKeySet, type AdvisoryKey } from './lockSet.js';

type Held = { classid: string; objid: string };

/** The two-argument advisory locks this transaction's backend holds, as unsigned pairs (`pg_locks` shows `oid`s). */
async function heldPairs(tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]): Promise<string[]> {
  const rows = await tx.$queryRaw<Held[]>`
    SELECT classid::bigint::text AS classid, objid::bigint::text AS objid
    FROM pg_locks
    WHERE locktype = 'advisory' AND objsubid = 2 AND pid = pg_backend_pid() AND granted`;
  return rows.map((r) => `${r.classid},${r.objid}`).sort();
}

/** What `hashtext` says each key's two parts are, as the same unsigned pairs. */
async function expectedPairs(tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], keys: AdvisoryKey[]): Promise<string[]> {
  const out: string[] = [];
  for (const k of keys) {
    const [r] = await tx.$queryRaw<Held[]>`
      SELECT (hashtext(${k.domain})::bigint & 4294967295)::text AS classid, (hashtext(${k.key})::bigint & 4294967295)::text AS objid`;
    out.push(`${r.classid},${r.objid}`);
  }
  return out.sort();
}

describe('acquireAdvisoryKeySet against the database (#6276)', () => {
  it('several keys take exactly the locks (hashtext(domain), hashtext(key)), one per key', async () => {
    // Asymmetric on purpose: swapping the two columns of the resolution would give (h(b), h(a)), which is not in the set.
    const keys: AdvisoryKey[] = [
      { domain: 'd6276-a', key: 'k6276-b' },
      { domain: 'd6276-c', key: 'k6276-d' },
      { domain: 'd6276-a', key: 'k6276-d' },
    ];
    const { held, expected } = await db.$transaction(async (tx) => {
      await acquireAdvisoryKeySet(tx, keys);
      return { held: await heldPairs(tx), expected: await expectedPairs(tx, keys) };
    });
    expect(held).toHaveLength(3);
    expect(held).toEqual(expected);
  });

  it('two texts that only differ in where the parts split are two locks', async () => {
    // Both pairs join to the same text ('6276abc'), so only the split tells them apart; the dedup id's separator carries it.
    const keys: AdvisoryKey[] = [{ domain: '6276ab', key: 'c' }, { domain: '6276a', key: 'bc' }];
    const { held, expected } = await db.$transaction(async (tx) => {
      await acquireAdvisoryKeySet(tx, keys);
      return { held: await heldPairs(tx), expected: await expectedPairs(tx, keys) };
    });
    expect(held).toHaveLength(2);
    expect(held).toEqual(expected);
  });

  it('the locks are released when the transaction ends', async () => {
    await db.$transaction((tx) => acquireAdvisoryKeySet(tx, [{ domain: 'd6276-r', key: 'k1' }, { domain: 'd6276-r', key: 'k2' }]));
    const after = await db.$transaction((tx) => heldPairs(tx));
    expect(after).toEqual([]);
  });
});
