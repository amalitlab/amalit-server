import { describe, expect, it } from 'vitest';
import { acquireAdvisoryKeySet } from '../../../shared/lib/lockSet.js';
import { acquireLockSet } from './nodeSubtreeLock.js';
import { recordingTx } from '../../../shared/test/recordingTx.js';

describe("core's lock set is the general one (#6153)", () => {
  it("core's acquireLockSet is the general set with a memory id as the domain and a loc as the key", async () => {
    const general = recordingTx([{ h1: 2, h2: 2 }, { h1: 1, h2: 1 }]);
    await acquireAdvisoryKeySet(general.tx, [{ domain: 'mem', key: 'a:b' }, { domain: 'mem', key: 'a' }, { domain: 'mem', key: 'a' }]);
    const cores = recordingTx([{ h1: 2, h2: 2 }, { h1: 1, h2: 1 }]);
    await acquireLockSet(cores.tx, [{ memoryId: 'mem', loc: 'a:b' }, { memoryId: 'mem', loc: 'a' }, { memoryId: 'mem', loc: 'a' }]);
    expect(cores.calls).toEqual(general.calls);
    expect(cores.calls).toHaveLength(3);
  });

  it("core's acquireLockSet with one key is one lock statement on the memory id and the loc", async () => {
    const one = recordingTx();
    await acquireLockSet(one.tx, [{ memoryId: 'mem', loc: 'a' }]);
    expect(one.calls).toEqual([{ kind: 'execute', sql: 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', values: ['mem', 'a'] }]);
  });
});
