/**
 * amalit-server#7098 — the `job.pass` line and its steps, `jobStep` as a pass-through outside a pass, the
 * `HADRON_LOG_DETAIL` switch, and the `process.minute` line. #7184: the pins the #7098 seats asked for.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { log, redirectLogOutput } from '../log/index.js';
import { jobPassLineFields, jobStep, readLogDetail, runJobPass, setLogDetailForTest, statementLinesOn, writeDbOpLine } from './jobLine.js';
import * as processLine from './processLine.js';
import { processMinuteFields, startProcessMinuteLine } from './processLine.js';
import { currentWorkScope, newWorkScope, runInWorkScope } from './workScope.js';

const undo: Array<() => void> = [];
afterEach(() => { while (undo.length) undo.pop()!(); });
const capture = () => {
  const lines: Array<Record<string, unknown>> = [];
  undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
  return lines;
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
/** #7184: a sink that throws on every line, and counts the lines it was handed, so a test can see it really threw. */
const throwingSink = () => {
  const sink = { calls: 0, threw: 0 };
  undo.push(redirectLogOutput(() => { sink.calls++; sink.threw++; throw new Error('stdout gone'); }, 'info'));
  return sink;
};
/** #7184: burn at least `cpuMs` of this process's CPU, measured, not waited for, so no timer resolution is involved. */
const burnCpu = (cpuMs: number) => {
  const base = process.cpuUsage();
  let spin = 0;
  for (;;) {
    for (let i = 0; i < 1e5; i++) spin += i;
    const used = process.cpuUsage(base);
    if ((used.user + used.system) / 1000 >= cpuMs) return spin;
  }
};

describe('#7098 jobStep outside a pass is a pass-through', () => {
  it('returns the same value and throws the same error, with no scope, in a request scope, and inside a step', async () => {
    const lines = capture();
    const boom = Object.assign(new Error('x'), { code: 'P2002' });
    expect(await jobStep('s', () => 42)).toBe(42);
    await expect(jobStep('s', async () => { throw boom; })).rejects.toBe(boom);
    expect(await jobStep('s', () => currentWorkScope())).toBeUndefined();

    const request = newWorkScope('graphql');
    await runInWorkScope(request, async () => {
      expect(await jobStep('s', () => currentWorkScope())).toBe(request);
    });
    expect(request.children).toHaveLength(0);

    await runJobPass('job', async () => {
      await jobStep('outer', async () => {
        const outer = currentWorkScope();
        expect(await jobStep('inner', () => currentWorkScope())).toBe(outer);
      });
    });
    expect(lines).toHaveLength(1);
    expect((lines[0].steps as unknown[]).map((s) => (s as { step: string }).step)).toEqual(['outer']);
  });
});

describe('#7098 the job.pass line', () => {
  it('is one line per pass: the job, its outcome, duration and database work, and the same per step, in order', async () => {
    const lines = capture();
    const result = await runJobPass('task-stall', async () => {
      const a = await jobStep('first', async () => { await tick(); return 'a'; });
      await jobStep('failing', async () => { throw Object.assign(new Error('secret text'), { code: 'P2025' }); }).catch(() => undefined);
      await jobStep('plain-error', async () => { throw new Error('secret text'); }).catch(() => undefined);
      return a;
    });
    expect(result).toBe('a');
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line).toMatchObject({ level: 'info', event: 'job.pass', job: 'task-stall', outcome: 'ok', db_ops: 0, db_ms: 0, db_rows: 0 });
    expect(line.duration_ms).toBeGreaterThan(0);
    const steps = line.steps as Array<Record<string, unknown>>;
    expect(steps.map((s) => [s.step, s.outcome])).toEqual([['first', 'ok'], ['failing', 'P2025'], ['plain-error', 'error']]);
    expect(steps[0].duration_ms).toBeGreaterThan(0);
    expect(Object.keys(steps[0]).sort()).toEqual(['db_ms', 'db_ops', 'db_rows', 'duration_ms', 'outcome', 'step']);
    expect(JSON.stringify(lines)).not.toContain('secret text');
  });

  it('a step inside a pass passes its result and its error through unchanged (#7184, Blind F1)', async () => {
    const lines = capture();
    const boom = new Error('x');
    await runJobPass('j', async () => {
      await expect(jobStep('rethrows', async () => { throw boom; })).rejects.toBe(boom);
      expect(await jobStep('returns', () => null)).toBeNull();
    });
    expect(lines).toHaveLength(1);
    expect((lines[0].steps as Array<Record<string, unknown>>).map((s) => [s.step, s.outcome])).toEqual([['rethrows', 'error'], ['returns', 'ok']]);
  });

  it('is written when the pass throws, with the error passed through and its code as the outcome', async () => {
    const lines = capture();
    const boom = Object.assign(new Error('secret text'), { code: 'P1001' });
    await expect(runJobPass('task-matcher', async () => { await jobStep('one', () => 1); throw boom; })).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'job.pass', job: 'task-matcher', outcome: 'P1001', steps: [{ step: 'one', outcome: 'ok' }] });
    expect(JSON.stringify(lines)).not.toContain('secret text');
  });

  it('a logger that throws loses the line only (#7184, Blind F3: the sink was handed the line and threw)', async () => {
    const sink = throwingSink();
    expect(await runJobPass('job', () => jobStep('s', () => 7))).toBe(7);
    expect(sink.calls).toBe(1);
    expect(sink.threw).toBe(1);
    // The logger does not swallow the sink's error: it reaches the caller, so runJobPass's own catch is what held.
    expect(() => log.info({ event: 'probe' })).toThrow('stdout gone');
    expect(sink.calls).toBe(2);
  });

  // #7294 item 9: a step error the job swallows leaves `outcome: ok`; `failed_steps` counts the steps that did not end ok.
  it('counts the failed steps of a pass that ends ok: one failed step is 1, none is 0, a pass with no step is 0 (#7294)', async () => {
    const lines = capture();
    await runJobPass('task-stall', async () => {
      await jobStep('first', () => 1);
      await jobStep('failing', async () => { throw Object.assign(new Error('x'), { code: 'P2025' }); }).catch(() => undefined);
      await jobStep('last', () => 2);
    });
    await runJobPass('task-matcher', async () => { await jobStep('only', () => 1); });
    await runJobPass('empty', async () => undefined);
    expect(lines.map((l) => [l.job, l.outcome, l.failed_steps])).toEqual([
      ['task-stall', 'ok', 1], ['task-matcher', 'ok', 0], ['empty', 'ok', 0],
    ]);
  });

  it('counts every failed step, and a pass that skips itself after a failed step counts that step (#7294)', async () => {
    const lines = capture();
    // The stall pass's shape: its first step throws, the job catches it and skips the rest of the pass.
    await runJobPass('task-stall', async () => {
      try { await jobStep('record-pass', async () => { throw new Error('x'); }); } catch { return; }
      await jobStep('never', () => 1);
    });
    await runJobPass('two-failed', async () => {
      await jobStep('a', async () => { throw new Error('x'); }).catch(() => undefined);
      await jobStep('b', () => 1);
      await jobStep('c', async () => { throw Object.assign(new Error('y'), { code: 'P1001' }); }).catch(() => undefined);
    });
    expect(lines.map((l) => [l.job, l.outcome, l.failed_steps])).toEqual([['task-stall', 'ok', 1], ['two-failed', 'ok', 2]]);
  });

  it('counts the failed steps of a pass that itself throws, next to the pass\'s own outcome (#7294)', async () => {
    const lines = capture();
    await expect(runJobPass('j', async () => {
      await jobStep('a', async () => { throw new Error('x'); }).catch(() => undefined);
      throw Object.assign(new Error('boom'), { code: 'P1001' });
    })).rejects.toThrow('boom');
    expect(lines[0]).toMatchObject({ outcome: 'P1001', failed_steps: 1 });
  });

  // #7422 (Local F1 of #7410): a step with no outcome yet is read as `ok`, here and in the step lines, so it is not a failed step.
  it('a step that has no outcome yet is not a failed step, and its line says ok (#7422)', async () => {
    await runJobPass('j', async () => {
      const pass = currentWorkScope()!;
      await jobStep('failed', async () => { throw new Error('x'); }).catch(() => undefined);
      await jobStep('running', async () => {
        const running = pass.children[1]!;
        expect(running.outcome).toBeNull();
        const fields = jobPassLineFields(pass);
        expect(fields.failed_steps).toBe(1);
        expect((fields.steps as Array<Record<string, unknown>>).map((s) => [s.step, s.outcome])).toEqual([['failed', 'error'], ['running', 'ok']]);
      });
    });
  });

  it('sums the database work of the scope and of each step from the counters', () => {
    const scope = newWorkScope('job');
    scope.name = 'j';
    Object.assign(scope, { dbOps: 3, dbMs: 12.345, dbRows: 9 });
    expect(jobPassLineFields(scope, scope.startedAt + 100)).toMatchObject({ duration_ms: 100, db_ops: 3, db_ms: 12.3, db_rows: 9, steps: [] });
  });
});

describe('#7098 HADRON_LOG_DETAIL', () => {
  it('is off unset, empty or off; statements, case ignored; anything else refuses without echoing it', () => {
    expect(readLogDetail({})).toBe('off');
    expect(readLogDetail({ HADRON_LOG_DETAIL: ' ' })).toBe('off');
    expect(readLogDetail({ HADRON_LOG_DETAIL: 'OFF' })).toBe('off');
    expect(readLogDetail({ HADRON_LOG_DETAIL: 'Statements' })).toBe('statements');
    for (const bad of ['sql', 'statement', 'on', 'true', 'detail99x']) {
      expect(() => readLogDetail({ HADRON_LOG_DETAIL: bad }), bad).toThrow(/HADRON_LOG_DETAIL/);
    }
    expect(() => readLogDetail({ HADRON_LOG_DETAIL: 'detail99x' })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('detail99x') }));
  });

  it('is off when HADRON_LOG_DETAIL is unset (#7184, Blind F2)', () => {
    vi.stubEnv('HADRON_LOG_DETAIL', undefined);
    undo.push(() => vi.unstubAllEnvs());
    undo.push(setLogDetailForTest(null));
    expect(statementLinesOn()).toBe(false);
  });

  it('a process that never booted reads a malformed value once, then logs no detail without reading it again (#7184, Local F2)', () => {
    vi.stubEnv('HADRON_LOG_DETAIL', 'detail99x');
    undo.push(() => vi.unstubAllEnvs());
    undo.push(setLogDetailForTest(null));
    expect(statementLinesOn()).toBe(false);
    // Had the failure not been kept, this read would parse the environment again and turn the lines on.
    vi.stubEnv('HADRON_LOG_DETAIL', 'statements');
    expect(statementLinesOn()).toBe(false);
    // The boot read still refuses: keeping the failure for the client does not turn a malformed value into "off".
    vi.stubEnv('HADRON_LOG_DETAIL', 'detail99x');
    expect(() => readLogDetail()).toThrow(/HADRON_LOG_DETAIL/);
  });

  it('a process that never booted says once that its value is malformed, without echoing it (#7304)', () => {
    const lines = capture();
    vi.stubEnv('HADRON_LOG_DETAIL', 'detail99x');
    undo.push(() => vi.unstubAllEnvs());
    undo.push(setLogDetailForTest(null));
    expect(statementLinesOn()).toBe(false);
    expect(statementLinesOn()).toBe(false);
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', event: 'log.detail_invalid' })]);
    expect(JSON.stringify(lines)).not.toContain('detail99x');
  });

  it('a logger that throws on that warning does not fail the caller (#7304)', () => {
    vi.stubEnv('HADRON_LOG_DETAIL', 'detail99x');
    undo.push(() => vi.unstubAllEnvs());
    undo.push(setLogDetailForTest(null));
    const sink = throwingSink();
    expect(statementLinesOn()).toBe(false);
    expect(sink.threw).toBe(1);
  });

  it('writing a db.op line never throws, whatever the logger does (#7184, security P3-1, mutant J4)', () => {
    const sink = throwingSink();
    expect(() => writeDbOpLine('Worker', 'findMany', 1, 2, false)).not.toThrow();
    expect(sink.threw).toBe(1);
  });

  it('a db.op line inside a request carries no job or step, even when the request is named (#7184, security N1, mutant J5)', async () => {
    const lines = capture();
    const request = newWorkScope('graphql');
    request.name = 'listNodes';
    await runInWorkScope(request, async () => { writeDbOpLine('Node', 'findMany', 1, 3, false); });
    const ops = lines.filter((l) => l.event === 'db.op');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ model: 'Node', operation: 'findMany' });
    expect(ops[0]).not.toHaveProperty('job');
    expect(ops[0]).not.toHaveProperty('step');
  });

  it('a db.op line names the job and step inside a pass, nothing of the kind outside one', async () => {
    const lines = capture();
    writeDbOpLine(undefined, '$queryRaw', 1.234, 2, false);
    await runJobPass('task-stall', async () => {
      writeDbOpLine('Worker', 'findMany', 3, 4, false);
      await jobStep('stalls', () => writeDbOpLine('AgentTask', 'update', 5, 1, true));
    });
    const ops = lines.filter((l) => l.event === 'db.op');
    expect(ops).toEqual([
      expect.objectContaining({ model: null, operation: '$queryRaw', ms: 1.2, rows: 2, outcome: 'ok' }),
      expect.objectContaining({ model: 'Worker', operation: 'findMany', job: 'task-stall', step: null }),
      expect.objectContaining({ model: 'AgentTask', operation: 'update', outcome: 'error', job: 'task-stall', step: 'stalls' }),
    ]);
    expect(ops[0]).not.toHaveProperty('job');
  });
});

describe('#7098 the process.minute line', () => {
  it('reports CPU, event-loop delay and utilisation, and memory, as numbers only', () => {
    const fields = processMinuteFields({
      intervalMs: 60_000, cpu: { user: 3_000_000, system: 1_500_000 }, delayP50: 10_500_000, delayP99: 52_340_000,
      delayMax: 80_000_000, elu: 0.12345, memory: { rss: 512 * 1_048_576, heapUsed: 100 * 1_048_576, heapTotal: 150 * 1_048_576 },
    });
    expect(fields).toEqual({
      event: 'process.minute', interval_ms: 60_000, cpu_user_ms: 3000, cpu_system_ms: 1500, cpu_pct: 7.5,
      el_delay_p50_ms: 10.5, el_delay_p99_ms: 52.34, el_delay_max_ms: 80, elu: 0.123, rss_mib: 512, heap_used_mib: 100, heap_total_mib: 150,
    });
    expect(processMinuteFields({ intervalMs: 0, cpu: { user: 0, system: 0 }, delayP50: NaN, delayP99: NaN, delayMax: 0, elu: 0, memory: { rss: 0, heapUsed: 0, heapTotal: 0 } }))
      .toMatchObject({ cpu_pct: 0, el_delay_p50_ms: 0, el_delay_p99_ms: 0 });
  });

  it('writes one line per flush, from the running process (#7184, Blind F10: measured, not timed)', () => {
    const lines = capture();
    const before = performance.now();
    const line = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => line.stop());
    expect(burnCpu(5)).toBeGreaterThan(0);
    line.flush();
    const elapsed = performance.now() - before;
    expect(lines).toHaveLength(1);
    const l = lines[0];
    expect(l.event).toBe('process.minute');
    expect(l.interval_ms).toBeGreaterThanOrEqual(0);
    expect(l.interval_ms as number).toBeLessThanOrEqual(Math.ceil(elapsed));
    // At least 5 ms of CPU was spent inside the interval; the line rounds each half to whole milliseconds.
    expect((l.cpu_user_ms as number) + (l.cpu_system_ms as number)).toBeGreaterThanOrEqual(4);
    expect(l.rss_mib).toBeGreaterThan(0);
    expect(l.heap_used_mib).toBeGreaterThan(0);
    for (const key of ['el_delay_p50_ms', 'el_delay_p99_ms', 'el_delay_max_ms', 'elu']) expect(typeof l[key], key).toBe('number');
  });

  it('a logger that throws in a flush loses the line only (#7184, security P3-2)', () => {
    const line = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => line.stop());
    const sink = throwingSink();
    expect(() => line.flush()).not.toThrow();
    expect(sink.threw).toBe(1);
  });

  it('the next line starts where the last flush ended, even when that flush lost its line (#7184, Blind F7)', () => {
    const line = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => line.stop());
    burnCpu(40);
    const sink = throwingSink();
    // #7304: taken before the failing flush, which takes its baseline when it starts, so however long the failure takes,
    // the next interval is no longer than the time since this anchor.
    const failedAt = performance.now();
    line.flush();
    expect(sink.threw).toBe(1);
    undo.pop()!();
    const lines = capture();
    line.flush();
    const sinceFailed = performance.now() - failedAt;
    expect(lines).toHaveLength(1);
    // The lost line's interval (40 ms of CPU and more) is not carried into this one.
    expect(lines[0].interval_ms as number).toBeLessThanOrEqual(Math.ceil(sinceFailed));
    expect((lines[0].cpu_user_ms as number) + (lines[0].cpu_system_ms as number)).toBeLessThan(40);
  });

  it('stopping the process line writes the time since the last line first (#7304)', () => {
    const lines = capture();
    startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => processLine.stopProcessMinuteLine());
    processLine.stopProcessMinuteLine();
    processLine.stopProcessMinuteLine(); // nothing runs: no second line
    expect(lines.map((l) => l.event)).toEqual(['process.minute']);
  });

  it('starts once: a second start hands back the running line, and a stop lets the next start begin anew (#7184, Blind F8)', () => {
    const first = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => first.stop());
    expect(startProcessMinuteLine({ intervalMs: 3_600_000 })).toBe(first);
    processLine.stopProcessMinuteLine();
    const second = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => second.stop());
    expect(second).not.toBe(first);
    second.stop();
    expect(startProcessMinuteLine({ intervalMs: 3_600_000 })).not.toBe(second);
    processLine.stopProcessMinuteLine();
    expect(() => processLine.stopProcessMinuteLine()).not.toThrow();
  });
});
