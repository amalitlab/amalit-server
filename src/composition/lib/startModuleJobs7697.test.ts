/** #7697 item 2: a job's reason for being off is logged, and a job that throws at start is named. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModuleJob } from '../../shared/lib/moduleManifest.js';
import { startModuleJobs } from './startModuleJobs.js';

afterEach(() => { vi.unstubAllEnvs(); });

const job = (name: string, off: string | null, start: () => void | Promise<void>): ModuleJob => ({ name, disabledReason: () => off, start });

describe('#7697: startModuleJobs', () => {
  it('starts the jobs that are on, in order, and logs each job that is off with its reason', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const order: string[] = [];
    const lines: string[] = [];
    await startModuleJobs('auth', [
      job('a', null, () => { order.push('a'); }),
      job('b', 'DISABLE_B=true', () => { order.push('b'); }),
      job('c', null, async () => { order.push('c'); }),
    ], (l) => lines.push(l));
    expect(order).toEqual(['a', 'c']);
    expect(lines).toEqual(['[jobs] auth/b not started: DISABLE_B=true']);
  });

  it('logs nothing in tests, where every job is off', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const lines: string[] = [];
    await startModuleJobs('auth', [job('a', 'NODE_ENV=test', () => {})], (l) => lines.push(l));
    expect(lines).toEqual([]);
  });

  it.each([
    ['sync', () => { throw new Error('bad retention'); }],
    ['async', async () => { throw new Error('bad retention'); }],
  ])('a job whose %s start throws refuses with its name, the module and the reason, and the later jobs do not start', async (_k, boom) => {
    const later = vi.fn();
    const cause = await startModuleJobs('auth', [job('passkeyCeremonySweep', null, boom), job('next', null, later)], () => {}).catch((e: Error) => e);
    expect(cause).toBeInstanceOf(Error);
    expect((cause as Error).message).toBe('auth job passkeyCeremonySweep failed to start: bad retention');
    expect(((cause as Error).cause as Error).message).toBe('bad retention');
    expect(later).not.toHaveBeenCalled();
  });

  it('a job whose disabledReason throws is named too, and the jobs before it stay started (#8249)', async () => {
    const first = vi.fn();
    const broken: ModuleJob = { name: 'flaky', disabledReason: () => { throw new Error('bad switch'); }, start: vi.fn() };
    const error = await startModuleJobs('auth', [job('first', null, first), broken, job('after', null, vi.fn())], () => {}).catch((e: Error) => e) as Error;
    expect(error.message).toBe('auth job flaky failed to start: bad switch');
    expect((error.cause as Error).message).toBe('bad switch');
    expect(first).toHaveBeenCalledTimes(1);
    expect(broken.start).not.toHaveBeenCalled();
  });
});
