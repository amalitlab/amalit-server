/**
 * #6356 — the per-call slots and the call deadline of the sessionless in-flight bounds, against a stand-in response.
 * The HTTP behaviour is pinned in server.inFlightBatch6356.test.ts; this file pins what that cannot see: the signal a
 * tool receives, that each slot is given back exactly once, and the deadline setting.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const NAMES = ['MCP_MAX_INFLIGHT_PER_PROCESS', 'MCP_MAX_INFLIGHT_PER_PRINCIPAL', 'MCP_CALL_DEADLINE_MS'] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** A fresh copy of the module: its own counters and its own warn-once memory, as another process would have. */
async function fresh() {
  vi.resetModules();
  return import('./sessionlessInFlight.js');
}

const response = () => new EventEmitter() as EventEmitter & { destroyed?: boolean; writableEnded?: boolean };

/** A tool call that runs until the test settles it, and records the signal it was given. */
function heldWork() {
  let settle!: (value: string) => void;
  let fail!: (error: Error) => void;
  let signal: AbortSignal | undefined;
  const run = (s: AbortSignal) => {
    signal = s;
    return new Promise<string>((resolve, reject) => { settle = resolve; fail = reject; });
  };
  return { run, settle: (v: string) => settle(v), fail: (e: Error) => fail(e), signal: () => signal };
}

describe('#6356 a request takes one slot per call', () => {
  it('holds one process slot before the principal is known, then takes the rest under both bounds or none', async () => {
    const mod = await fresh();
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '5';
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '4';
    const a = mod.admitInFlight(response(), 3)!;
    // #6581 security F1: still authenticating, so one slot whatever the request carries.
    expect(mod.inFlightStateForTests()).toEqual({ process: 1, principals: {} });
    expect(a.admitCalls('user:a')).toBeNull();
    expect(mod.inFlightStateForTests()).toEqual({ process: 3, principals: { 'user:a': 3 } });
    expect(() => a.admitCalls('user:a')).toThrow(/once/);

    // Over the principal bound (3 + 2 > 4): refused, and only the one pre-auth slot is held until the close.
    const res = response();
    const b = mod.admitInFlight(res, 2)!;
    expect(b.admitCalls('user:a')).toBe('principal');
    expect(mod.inFlightStateForTests()).toEqual({ process: 4, principals: { 'user:a': 3 } });
    res.emit('close');
    expect(mod.inFlightStateForTests()).toEqual({ process: 3, principals: { 'user:a': 3 } });

    // Over the process bound after authentication (3 + 1 + 2 > 5): refused the same way, nothing else taken.
    const res2 = response();
    const c = mod.admitInFlight(res2, 3)!;
    expect(c.admitCalls('user:b')).toBe('process');
    expect(mod.inFlightStateForTests()).toEqual({ process: 4, principals: { 'user:a': 3 } });
    res2.emit('close');

    // A full process bound refuses at the door.
    mod.admitInFlight(response(), 1)!.admitCalls('user:b');
    mod.admitInFlight(response(), 1)!.admitCalls('user:b');
    expect(mod.inFlightStateForTests().process).toBe(5);
    expect(mod.admitInFlight(response(), 1)).toBeNull();
  });

  it('a client that left during authentication is admitted to nothing and keeps nothing', async () => {
    const mod = await fresh();
    const res = response();
    const slot = mod.admitInFlight(res, 3)!;
    res.emit('close');
    expect(slot.admitCalls('user:a')).toBeNull();
    expect(slot.abandoned()).toBe(true);
    expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} });
  });

  it('refuses to count a request as no call', async () => {
    const mod = await fresh();
    expect(() => mod.admitInFlight(response(), 0)).toThrow(/at least one slot/);
  });

  it('knows a batch no bound can ever admit, by the smaller bound', async () => {
    const mod = await fresh();
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '3';
    expect(mod.batchCanNeverBeAdmitted(3)).toBe(false);
    expect(mod.batchCanNeverBeAdmitted(4)).toBe(true);
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '2';
    expect(mod.batchCanNeverBeAdmitted(3)).toBe(true);
    expect(mod.batchCanNeverBeAdmitted(2)).toBe(false);
  });
});

describe('#6356 a call holds its slot until its work settles', () => {
  it('past the response close; the untaken slots go back at the close', async () => {
    const mod = await fresh();
    const res = response();
    const slot = mod.admitInFlight(res, 3)!;
    slot.admitCalls('user:a');
    const work = heldWork();
    const answer = mod.runInFlightCall(slot, 'hadron_x', undefined, work.run);

    res.emit('close');
    expect(mod.inFlightStateForTests()).toEqual({ process: 1, principals: { 'user:a': 1 } });
    // The client left: the work's signal asks it to stop.
    expect(work.signal()?.aborted).toBe(true);

    work.settle('late');
    await expect(answer).resolves.toBe('late');
    await vi.waitFor(() => expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} }));
  });

  it('a call that fails gives its slot back too', async () => {
    const mod = await fresh();
    const slot = mod.admitInFlight(response(), 1)!;
    slot.admitCalls('user:a');
    const work = heldWork();
    const answer = mod.runInFlightCall(slot, 'hadron_x', undefined, work.run);
    work.fail(new Error('boom'));
    await expect(answer).rejects.toThrow('boom');
    await vi.waitFor(() => expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} }));
  });

  it('a call after the client left does not start', async () => {
    const mod = await fresh();
    const res = response();
    const slot = mod.admitInFlight(res, 1)!;
    res.emit('close');
    const run = vi.fn(async () => 'ran');
    await expect(mod.runInFlightCall(slot, 'hadron_x', undefined, run)).rejects.toBeInstanceOf(mod.McpRequestAbandonedError);
    expect(run).not.toHaveBeenCalled();
    expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} });
  });

  it('a request cannot start more calls than it took slots', async () => {
    const mod = await fresh();
    const slot = mod.admitInFlight(response(), 1)!;
    expect(slot.takeCall()).not.toBeNull();
    expect(() => slot.takeCall()).toThrow(/more tool calls than it took slots/);
  });

  it('the SDK cancelling the call reaches the tool', async () => {
    const mod = await fresh();
    const slot = mod.admitInFlight(response(), 1)!;
    const sdk = new AbortController();
    const work = heldWork();
    const answer = mod.runInFlightCall(slot, 'hadron_x', sdk.signal, work.run);
    expect(work.signal()?.aborted).toBe(false);
    sdk.abort();
    expect(work.signal()?.aborted).toBe(true);
    work.settle('done');
    await answer;
  });
});

describe('#6356 security F2 (#6581): a response that has ended starts no call, before its close event', () => {
  for (const state of ['writableEnded', 'destroyed'] as const) {
    it(`takeCall is null once the response is ${state}, and no slot moves`, async () => {
      const mod = await fresh();
      const res = response();
      const slot = mod.admitInFlight(res, 2)!;
      res[state] = true;
      expect(slot.takeCall()).toBeNull();
      expect(slot.abandoned()).toBe(true);
      res.emit('close');
      expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} });
    });
  }
});

describe('#6356 the deadline', () => {
  it('answers the typed refusal, aborts the work, gives the slot back once and drops the late result', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const mod = await fresh();
    process.env.MCP_CALL_DEADLINE_MS = '1000';
    const res = response();
    const slot = mod.admitInFlight(res, 2)!;
    slot.admitCalls('user:a');
    const work = heldWork();
    const answer = mod.runInFlightCall(slot, 'hadron_slow', undefined, work.run);
    const caught = answer.catch((e: unknown) => e);

    await vi.advanceTimersByTimeAsync(999);
    expect(work.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = await caught as InstanceType<typeof mod.McpCallDeadlineError>;
    expect(error).toBeInstanceOf(mod.McpCallDeadlineError);
    expect({ code: error.code, message: error.message, data: error.data }).toEqual({
      code: -32000, message: mod.CALL_DEADLINE_MESSAGE, data: { code: 'MCP_CALL_DEADLINE' },
    });
    expect(work.signal()?.aborted).toBe(true);
    expect(mod.inFlightStateForTests()).toEqual({ process: 1, principals: { 'user:a': 1 } });
    // Logged by the tool's name only.
    expect(warn.mock.calls.filter(([line]) => line === '[mcp] mcp_call_deadline').map(([, f]) => f)).toEqual([{ event: 'mcp_call_deadline', tool: 'hadron_slow' }]);

    // The work ignored the signal and ends late: its result goes nowhere and its slot is not given back again.
    work.settle('late');
    await vi.advanceTimersByTimeAsync(0);
    expect(mod.inFlightStateForTests()).toEqual({ process: 1, principals: { 'user:a': 1 } });
    res.emit('close');
    expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} });
  });

  it('work that settles first clears the deadline', async () => {
    vi.useFakeTimers();
    const mod = await fresh();
    process.env.MCP_CALL_DEADLINE_MS = '1000';
    const slot = mod.admitInFlight(response(), 1)!;
    const work = heldWork();
    const answer = mod.runInFlightCall(slot, 'hadron_x', undefined, work.run);
    work.settle('ok');
    await expect(answer).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('MCP_CALL_DEADLINE_MS: 120000 by default, 1 to 3600000, anything else the default with one warn line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const mod = await fresh();
    delete process.env.MCP_CALL_DEADLINE_MS;
    expect(mod.callDeadlineMs()).toBe(120_000);
    for (const value of ['1', '400', '3600000']) {
      process.env.MCP_CALL_DEADLINE_MS = value;
      expect(mod.callDeadlineMs(), value).toBe(Number(value));
    }
    expect(warn).not.toHaveBeenCalled();
    for (const value of ['', '0', '-5', '2.5', '1e3', '3600001', 'off']) {
      process.env.MCP_CALL_DEADLINE_MS = value;
      expect(mod.callDeadlineMs(), value).toBe(120_000);
    }
    const lines = warn.mock.calls.filter(([line]) => line === '[mcp] mcp_inflight_bound_env_invalid');
    expect(lines).toEqual([['[mcp] mcp_inflight_bound_env_invalid', { event: 'mcp_inflight_bound_env_invalid', variable: 'MCP_CALL_DEADLINE_MS', fallback: 120_000 }]]);
  });
});
