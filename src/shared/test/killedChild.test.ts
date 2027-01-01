import { describe, expect, it } from 'vitest';
import { describeChildOutcome, runKilledChild } from './killedChild.js';

describe('runKilledChild reports why a child crashed (#6515)', () => {
  it('an exit by code shows the code and the stderr', async () => {
    const r = await runKilledChild(`process.stderr.write('boom'); process.exit(3);`, { budgetMs: 5_000 });
    expect(r).toMatchObject({ outcome: 'crashed', exitCode: 3, signal: null, stderr: 'boom' });
    const msg = describeChildOutcome(r);
    expect(msg).toContain('exit code: 3');
    expect(msg).toContain('signal: none');
    expect(msg).toContain('stderr: boom');
  }, 90_000);

  it('a kill by signal shows the signal', async () => {
    const r = await runKilledChild(`process.kill(process.pid, 'SIGKILL');`, { budgetMs: 5_000 });
    expect(r).toMatchObject({ outcome: 'crashed', exitCode: null, signal: 'SIGKILL' });
    const msg = describeChildOutcome(r);
    expect(msg).toContain('signal: SIGKILL');
    expect(msg).toContain('stderr: (empty)');
  }, 90_000);

  it('a child that finishes is unchanged: done, no exit code or signal recorded', async () => {
    const r = await runKilledChild(`ready(); done({ ok: 1 });`, { budgetMs: 5_000 });
    expect(r).toMatchObject({ outcome: 'done', result: { ok: 1 } });
    expect(r.exitCode).toBeUndefined();
  }, 90_000);
});
