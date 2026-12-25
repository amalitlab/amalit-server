/** #6140: compare the wrappers' actual default lock arguments without ever taking the real gate. */
import { describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => [] as { mode: string; key: unknown }[]);
vi.mock('pg', () => ({
  Client: class {
    on() { return this; }
    async connect() {}
    async end() {}
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('pg_backend_pid')) return { rows: [{ pid: 123 }] };
      if (sql.includes('pg_advisory_lock')) calls.push({ mode: sql.includes('_shared') ? 'shared' : 'exclusive', key: values?.[0] });
      return { rows: [] };
    }
  },
}));

import { useTeamEventHorizonGate } from './teamEventHorizon.js';

describe('#6140 default gate key', () => {
  // The fake client records the shared wrapper's actual acquire call. No Postgres lock is taken.
  useTeamEventHorizonGate();
  it('both wrappers use the same nonempty default key', async () => {
    // Give the exclusive wrapper its own module state, as it has in a different test file/worker.
    vi.resetModules();
    const { withLongTransactionGate } = await import('./teamEventHorizon.js');
    let ran = false;
    await withLongTransactionGate(async () => { ran = true; });
    expect(ran).toBe(true);
    expect(calls.map(({ mode }) => mode)).toEqual(['shared', 'exclusive']);
    expect(calls[0]!.key).toEqual(expect.any(String));
    expect(calls[0]!.key).not.toBe('');
    expect(calls[1]!.key).toBe(calls[0]!.key);
  });
});
