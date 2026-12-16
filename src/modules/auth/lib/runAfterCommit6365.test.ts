/**
 * #6365 (cor:aut:020:03): `runAfterCommit` is what makes an `AfterCommit` "never failing" a fact, not a comment. Each
 * step is run in the stated order; a synchronous throw or a rejected promise from one is logged (the label and the
 * step name, never the error's text) and the next one still runs; the caller never sees a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAfterCommit } from './runAfterCommit.js';

let logged: string[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('runAfterCommit', () => {
  it('runs every step once, in the order given', () => {
    const ran: number[] = [];
    runAfterCommit('probe', [1, 2, 3].map((n) => ({ name: `s${n}`, run: () => { ran.push(n); } })));
    expect(ran).toEqual([1, 2, 3]);
    expect(logged).toEqual([]);
  });

  it('a callback that throws does not stop the next, and the caller sees no failure', () => {
    const ran: number[] = [];
    expect(() => runAfterCommit('probe', [
      { name: 'first', run: () => { throw new Error('first failed'); } },
      { name: 'second', run: () => { ran.push(2); } },
    ])).not.toThrow();
    expect(ran).toEqual([2]);
    expect(logged).toHaveLength(1);
  });

  it('a callback that returns a rejected promise is caught too, and the next one still runs', async () => {
    const ran: number[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      runAfterCommit('probe', [
        { name: 'first', run: (() => Promise.reject(new Error('async failed'))) as never },
        { name: 'second', run: () => { ran.push(2); } },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally { process.off('unhandledRejection', onUnhandled); }
    expect(unhandled).toEqual([]);
    expect(ran).toEqual([2]);
    expect(logged).toHaveLength(1);
  });

  it('the log names the label and the step name and carries none of the error\'s text', async () => {
    runAfterCommit('deleteUser user=u1', [
      { name: 'connections', run: () => { throw new Error('token=SECRET-1'); } },
      { name: 'owned data', run: (() => Promise.reject(new Error('provider said SECRET-2'))) as never },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(logged).toHaveLength(2);
    expect(logged[0]).toContain('deleteUser user=u1: connections failed');
    expect(logged[1]).toContain('deleteUser user=u1: owned data failed');
    expect(logged.join('\n')).not.toMatch(/SECRET/);
  });

  it('a logger that throws does not stop the later steps', () => {
    const logger = vi.spyOn(console, 'error').mockImplementation(() => { throw new Error('stderr closed'); });
    const ran: number[] = [];
    expect(() => runAfterCommit('probe', [
      { name: 'first', run: () => { throw new Error('x'); } },
      { name: 'second', run: () => { ran.push(2); } },
    ])).not.toThrow();
    expect(logger).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([2]);
  });

  it('does not wait for a callback that returns a promise', () => {
    const ran: string[] = [];
    runAfterCommit('probe', [
      { name: 'first', run: (() => new Promise(() => {})) as never },
      { name: 'second', run: () => { ran.push('second'); } },
    ]);
    expect(ran).toEqual(['second']);
  });
});
