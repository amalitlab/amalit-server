/**
 * hadron-server#6652 — one claim over several transactions. A worker's committed write that names nothing is warned
 * (cor:agt:110:02; ruling QGG B), and only a committed write is.
 *
 * No door runs more than one committed transaction under one claim today, so this drives the seam the doors share
 * (`withTaskUsed` + `assertTaskUsed`) with real transactions, as a bulk door would.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { runAsActor } from '../../../shared/lib/requestActor.js';
import { assertTaskUsed, collectNodeWriteWarnings, withTaskUsed } from '../lib/taskUsed.js';

const saved = process.env.TASK_USED_ENFORCEMENT;
beforeEach(() => { process.env.TASK_USED_ENFORCEMENT = 'warn'; });
afterAll(() => {
  if (saved === undefined) delete process.env.TASK_USED_ENFORCEMENT;
  else process.env.TASK_USED_ENFORCEMENT = saved;
});

const rolledBack = new Error('rolled back');

/** One row of a bulk door: its own transaction, committed or rolled back. */
async function row(kind: 'changes' | 'unchanged', ends: 'commits' | 'rolls back' = 'commits'): Promise<void> {
  try {
    await db.$transaction(async (tx) => {
      await assertTaskUsed(tx, { changesNothing: kind === 'unchanged' });
      if (ends === 'rolls back') throw rolledBack;
    });
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
}

async function warningsOf(rows: () => Promise<void>, client: unknown = db): Promise<number> {
  const { filed } = await collectNodeWriteWarnings(() =>
    runAsActor({ workerId: 'worker-6652', agentId: null }, () => withTaskUsed({ db: client } as never, null, null, rows)));
  return filed.length;
}

describe('#6652 the missing-claim warning across transactions', () => {
  it('a committed row without a claim is still warned after a later row that changes nothing', async () => {
    expect(await warningsOf(async () => { await row('changes'); await row('unchanged'); })).toBe(1);
  });

  it('a rolled-back attempt whose retry finds nothing to change warns nothing', async () => {
    expect(await warningsOf(async () => { await row('changes', 'rolls back'); await row('unchanged'); })).toBe(0);
  });

  it('a committed row is still warned after a later row that rolls back', async () => {
    expect(await warningsOf(async () => { await row('changes'); await row('changes', 'rolls back'); })).toBe(1);
  });

  it('rows that all roll back warn nothing', async () => {
    expect(await warningsOf(async () => { await row('changes', 'rolls back'); await row('changes', 'rolls back'); })).toBe(0);
  });

  it('one row that rolls back, in a door that carries on, warns nothing', async () => {
    expect(await warningsOf(() => row('changes', 'rolls back'))).toBe(0);
  });

  it('a failed commit-status read leaves the write standing and its warning filed (cor:agt:110:02)', async () => {
    const broken = { $queryRaw: async () => { throw new Error('no status'); } };
    expect(await warningsOf(() => row('changes'), broken)).toBe(1);
  });

  it('two committed rows are one warning', async () => {
    expect(await warningsOf(async () => { await row('changes'); await row('changes'); })).toBe(1);
  });
});
