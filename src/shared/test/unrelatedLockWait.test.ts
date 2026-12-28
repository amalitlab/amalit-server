/** #8985 item 3: the unrelated-wait helper keeps the failure of the body it wraps. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb } from './helpers.js';
import { generateId } from '../lib/id.js';
import { answerOrThrow, withUnrelatedWait } from './unrelatedLockWait.js';

const ok: PromiseSettledResult<unknown> = { status: 'fulfilled', value: undefined };
const failedCleanup: PromiseSettledResult<unknown> = { status: 'rejected', reason: new Error('the cleanup failed') };

describe('answerOrThrow: what the helper ends with', () => {
  it('the body\'s own failure wins over a failed cleanup (the old `await c; await d` in a finally replaced it)', () => {
    expect(() => answerOrThrow({ error: new Error('the body failed') }, [ok, failedCleanup], 'x')).toThrow('the body failed');
  });
  it('a failed cleanup is thrown when the body succeeded, whichever of C and D failed', () => {
    expect(() => answerOrThrow(null, [failedCleanup, ok], 'x')).toThrow('the cleanup failed');
    expect(() => answerOrThrow(null, [ok, failedCleanup], 'x')).toThrow('the cleanup failed');
  });
  it('the answer comes back when nothing failed', () => {
    expect(answerOrThrow(null, [ok, ok], 'x')).toBe('x');
  });
});

describe('withUnrelatedWait', () => {
  let nodeId: string;
  beforeEach(async () => {
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Unrelated Wait', urn: 'unrelated-wait.example' } });
    const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'kb', urn: 'unrelated-wait.example:kb', class: 'knowledge' } as never });
    nodeId = (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'other', name: 'other', nodeType: 'info' } as never })).id;
  });

  it('runs the body while another backend waits, returns its answer, and leaves no wait behind', async () => {
    const during = await withUnrelatedWait(db, nodeId, async () => {
      const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return waiting;
    });
    expect(during).toBe(1);
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect(waiting).toBe(0);
  });

  it('throws the body\'s error after the wait is released', async () => {
    await expect(withUnrelatedWait(db, nodeId, async () => { throw new Error('the body failed'); })).rejects.toThrow('the body failed');
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    expect(waiting).toBe(0);
  });
});
