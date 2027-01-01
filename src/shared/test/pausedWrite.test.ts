/** #8823: `pausedWrite` hands out the holder's pid, and a `backendPid` that throws shows as that error instead of a hang. No database: a fake client. */
import { describe, expect, it } from 'vitest';
import { pausedWrite } from './pausedWrite.js';

const fake = (pid: () => unknown) => {
  const tx = {
    agent: { update: async (args: { data: string }) => `wrote ${args.data}` },
    $queryRaw: async () => [{ pid: pid() }],
  };
  return { $transaction: async (callback: (t: typeof tx) => Promise<unknown>) => callback(tx) };
};

describe('#8823 pausedWrite', () => {
  it('pauses the write after it happens, names the holder, and returns the write\'s result on release', async () => {
    const paused = pausedWrite(fake(() => 4242), 'agent', 'update');
    expect(() => paused.holderPid(), 'before the write is paused').toThrow(/nothing is paused yet/);
    const done = paused.db.$transaction((tx) => tx.agent.update({ data: 'x' }));
    await paused.held;
    expect(paused.holderPid()).toBe(4242);
    paused.release();
    expect(await done).toBe('wrote x');
  });

  it('a backendPid that throws does not leave `held` unfired: the write and holderPid() both throw that error', async () => {
    const paused = pausedWrite(fake(() => 'not a pid'), 'agent', 'update');
    const done = paused.db.$transaction((tx) => tx.agent.update({ data: 'x' })).then(() => 'resolved', (e: Error) => e.message);
    await Promise.race([paused.held, new Promise((_, no) => setTimeout(() => no(new Error('held never fired: the test would hang')), 2000))]);
    expect(() => paused.holderPid()).toThrow(/did not answer one pid/);
    expect(await done).toMatch(/did not answer one pid/);
  });
});
