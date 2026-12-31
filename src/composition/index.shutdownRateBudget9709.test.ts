/**
 * amalit-server#9709 item 1: the drain gives the rate memory write a time budget that ends before its hard deadline
 * (the stopping window plus 10 s), leaving room for the disconnect and the span export after it. The step is called with that
 * budget in milliseconds; a step that drops counts inside it is not a failed step (both busy classes count LOG_ONLY).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ close: vi.fn(), rate: vi.fn(), disconnect: vi.fn(), events: [] as string[] }));
vi.mock('./instrument.js', () => ({}));
vi.mock('../modules/platform/lib/automation/config.js', () => ({}));
vi.mock('./server.js', () => ({ createServer: async () => ({
  listen: () => ({ close: state.close, closeIdleConnections: () => undefined }), locals: { stopEmbeddingWorker: async () => ({ worker: 'ok', publisher: 'ok' }), stopRateMemory: state.rate },
}) }));
vi.mock('./controller/controller.js', () => ({ controller: { startup: vi.fn() } }));
vi.mock('../shared/integrations/db/client.js', () => ({ db: { $disconnect: state.disconnect } }));

let signals: Map<string, () => void>;
let logged: string[];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

async function stopWith(windowMs: number, rate: (budgetMs?: number) => Promise<unknown>, afterSignalMs = 0) {
  process.env.STOPPING_DRAIN_WINDOW_MS = String(windowMs);
  state.close.mockImplementation((cb: (e?: Error) => void) => cb());
  state.rate.mockImplementation(rate);
  await import('./index.js');
  signals.get('SIGTERM')!();
  if (afterSignalMs > 0) await vi.advanceTimersByTimeAsync(afterSignalMs);
  await flush();
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  state.events.length = 0;
  logged = [];
  signals = new Map();
  state.disconnect.mockImplementation(async () => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const once = process.once.bind(process);
  vi.spyOn(process, 'once').mockImplementation(((event: string, listener: () => void) => {
    if (event === 'SIGTERM' || event === 'SIGINT') { signals.set(event, listener); return process; }
    return once(event, listener);
  }) as typeof process.once);
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => { state.events.push(`exit:${code}`); }) as never);
});
afterEach(() => { delete process.env.STOPPING_DRAIN_WINDOW_MS; vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('#9709 the drain budgets the rate memory write', { timeout: 30_000 }, () => {
  it('with no stopping window the step gets a budget below the 10 s hard deadline, with room kept for what follows', async () => {
    let seen: number | undefined;
    await stopWith(0, async budget => { seen = budget; return 'ok'; });
    expect(typeof seen).toBe('number');
    expect(seen!).toBeGreaterThan(0);
    expect(seen!).toBeLessThanOrEqual(8_000);
    expect(state.events).toEqual(['exit:0']);
  });

  it('a stopping window is not part of the budget: the step starts after it and still has the same room', async () => {
    let seen: number | undefined;
    await stopWith(5_000, async budget => { seen = budget; return 'ok'; }, 5_000);
    expect(seen!).toBeGreaterThan(0);
    expect(seen!).toBeLessThanOrEqual(8_000);
  });

  it('what the requests took from the 10 s is taken from the budget, down to nothing', async () => {
    const seen: number[] = [];
    // The listener closes late: the hard deadline is 10 s after the window, so a close at 9.5 s leaves the step no time.
    state.close.mockImplementation((cb: (e?: Error) => void) => { setTimeout(cb, 9_500); });
    state.rate.mockImplementation(async (budget?: number) => { seen.push(budget!); return 'ok'; });
    process.env.STOPPING_DRAIN_WINDOW_MS = '0';
    await import('./index.js');
    signals.get('SIGTERM')!();
    await vi.advanceTimersByTimeAsync(9_500);
    await flush();
    expect(seen).toEqual([0]);
  });

  it('a step that dropped counts inside its budget is not a failed step: no step_failed line, exit 0', async () => {
    await stopWith(0, async () => 'ok');
    expect(logged.filter(l => l.startsWith('shutdown.step_failed'))).toEqual([]);
    expect(state.events).toEqual(['exit:0']);
  });
});
