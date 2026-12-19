/**
 * hadron-server#7098 — the `job.pass` line and its steps, `jobStep` as a pass-through outside a pass, the
 * `HADRON_LOG_DETAIL` switch, and the `process.minute` line.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { redirectLogOutput } from '../log/index.js';
import { jobPassLineFields, jobStep, readLogDetail, runJobPass, setLogDetailForTest, statementLinesOn, writeDbOpLine } from './jobLine.js';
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
    const boom = new Error('x');
    await runJobPass('j', async () => {
      await expect(jobStep('rethrows', async () => { throw boom; })).rejects.toBe(boom);
      expect(await jobStep('returns', () => null)).toBeNull();
    });
    lines.splice(1);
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

  it('is written when the pass throws, with the error passed through and its code as the outcome', async () => {
    const lines = capture();
    const boom = Object.assign(new Error('secret text'), { code: 'P1001' });
    await expect(runJobPass('task-matcher', async () => { await jobStep('one', () => 1); throw boom; })).rejects.toBe(boom);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: 'job.pass', job: 'task-matcher', outcome: 'P1001', steps: [{ step: 'one', outcome: 'ok' }] });
    expect(JSON.stringify(lines)).not.toContain('secret text');
  });

  it('a logger that throws loses the line only', async () => {
    undo.push(redirectLogOutput(() => { throw new Error('stdout gone'); }, 'info'));
    expect(await runJobPass('job', () => jobStep('s', () => 7))).toBe(7);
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

  it('is off by default under the test environment', () => {
    undo.push(setLogDetailForTest(null));
    expect(statementLinesOn()).toBe(process.env.HADRON_LOG_DETAIL?.trim().toLowerCase() === 'statements');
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

  it('writes one line per flush, from the running process', async () => {
    const lines = capture();
    const line = startProcessMinuteLine({ intervalMs: 3_600_000 });
    undo.push(() => line.stop());
    let spin = 0;
    for (let i = 0; i < 2e6; i++) spin += i;
    expect(spin).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    line.flush();
    expect(lines).toHaveLength(1);
    const l = lines[0];
    expect(l.event).toBe('process.minute');
    expect(l.interval_ms).toBeGreaterThanOrEqual(50);
    expect((l.cpu_user_ms as number) + (l.cpu_system_ms as number)).toBeGreaterThan(0);
    expect(l.rss_mib).toBeGreaterThan(0);
    expect(l.heap_used_mib).toBeGreaterThan(0);
    for (const key of ['el_delay_p50_ms', 'el_delay_p99_ms', 'el_delay_max_ms', 'elu']) expect(typeof l[key], key).toBe('number');
  });
});
