/**
 * hadron-server#7097 — the request line's fields, its slow warning, its threshold variable, and the logger under it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log, readLogLevel, redirectLogOutput } from '../log/index.js';
import { DEFAULT_SLOW_REQUEST_MS, readSlowRequestMs, requestLineFields, requestLineRecords, slowRequestMs, stableCode, writeRequestLines } from './requestLine.js';
import { addRefusedChild, nameWork, newWorkScope, noteCaller, recordDbOperation, runInChildWorkScope, runInWorkScope, setWorkOutcome } from './workScope.js';

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; vi.restoreAllMocks(); });
const capture = () => {
  const lines: Array<Record<string, unknown>> = [];
  restore = redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info');
  return lines;
};
const done = { statusCode: 200, writableFinished: true };

describe('#7097 AMALIT_SLOW_REQUEST_MS', () => {
  it('is 2000 unset or empty, a whole number from 1 to 3600000 otherwise, and refuses anything else without echoing it', () => {
    expect(readSlowRequestMs({})).toBe(DEFAULT_SLOW_REQUEST_MS);
    expect(readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: ' ' })).toBe(2000);
    expect(readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: '1' })).toBe(1);
    expect(readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: '3600000' })).toBe(3_600_000);
    for (const bad of ['0', '-5', '1.5', '1e3', '0x10', '3600001', 'slow99x']) {
      expect(() => readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: bad }), bad).toThrow(/AMALIT_SLOW_REQUEST_MS/);
    }
    expect(() => readSlowRequestMs({ AMALIT_SLOW_REQUEST_MS: 'slow99x' })).toThrow(expect.objectContaining({ message: expect.not.stringContaining('slow99x') }));
  });
});

describe('#7097 LOG_LEVEL', () => {
  it('names a level, case ignored; unset is info (silent under vitest); anything else is info, flagged', () => {
    expect(readLogLevel({})).toEqual({ level: 'info', invalid: false });
    expect(readLogLevel({ VITEST: 'true' })).toEqual({ level: 'silent', invalid: false });
    expect(readLogLevel({ LOG_LEVEL: 'DEBUG' })).toEqual({ level: 'debug', invalid: false });
    expect(readLogLevel({ LOG_LEVEL: 'verbose' })).toEqual({ level: 'info', invalid: true });
  });
});

describe('#7097 the logger', () => {
  it('writes the mandatory fields, redacts listed keys one level down, and keeps an error to name, code and frames', () => {
    const lines = capture();
    const err = Object.assign(new Error('secret message mk7097'), { code: 'E_X' });
    log.info({ event: 'probe', token: 't0k', nested: { email: 'a@b.c', fine: 1 }, err });
    expect(lines).toHaveLength(1);
    const [line] = lines;
    expect(line).toMatchObject({ level: 'info', service: 'hadron-server', event: 'probe', token: '[redacted]', nested: { email: '[redacted]', fine: 1 } });
    expect(typeof line.time).toBe('string');
    expect(line).toHaveProperty('release');
    expect(line).not.toHaveProperty('pid');
    expect(line).not.toHaveProperty('hostname');
    expect(line.err).toMatchObject({ name: 'Error', code: 'E_X' });
    expect(line.msg).toBe('Error');
    expect(JSON.stringify(line)).not.toContain('mk7097');
    log.error(err);
    expect(lines[1]).toMatchObject({ level: 'error', msg: 'Error', err: { name: 'Error', code: 'E_X' } });
    expect(JSON.stringify(lines[1])).not.toContain('mk7097');
  });
});

describe('#7097 request lines', () => {
  it('a request with no tool call is one line, with the closed field list', () => {
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => { nameWork('query me', 'query'); noteCaller('sign_in', 'bound'); setWorkOutcome('ok'); });
    scope.dbOps = 2; scope.dbMs = 1.234; scope.dbRows = 5;
    const [line, ...rest] = requestLineFields(scope, done, 'rid', scope.startedAt + 12.34);
    expect(rest).toEqual([]);
    expect(line).toEqual({
      event: 'request', surface: 'graphql', name: 'query me', op_type: 'query', caller: 'sign_in', session: 'bound', outcome: 'ok',
      status: 200, duration_ms: 12.3, db_ops: 2, db_ms: 1.2, db_rows: 5, requestId: 'rid',
    });
  });

  it('an unnamed request falls back to unresolved, and its outcome to the status or a client that left', () => {
    const scope = newWorkScope('mcp');
    expect(requestLineFields(scope, { statusCode: 401, writableFinished: true }, null)[0]).toMatchObject({ name: 'unresolved', caller: 'unresolved', session: 'none', outcome: 'HTTP_401' });
    expect(requestLineFields(scope, { statusCode: 200, writableFinished: false }, null)[0]).toMatchObject({ outcome: 'CLIENT_CLOSED' });
  });

  it('one tool call is the request; several are one line each with their own counts', async () => {
    const one = newWorkScope('mcp');
    await runInWorkScope(one, async () => {
      noteCaller('app_key', 'none');
      one.dbOps = 3;
      await runInChildWorkScope(async () => { nameWork('hadron_whoami', 'tools/call'); setWorkOutcome('ok'); });
    });
    expect(requestLineFields(one, done, 'r1')).toEqual([expect.objectContaining({ name: 'hadron_whoami', caller: 'app_key', db_ops: 3, outcome: 'ok' })]);

    const batch = newWorkScope('mcp');
    await runInWorkScope(batch, async () => {
      await Promise.all(['a', 'b'].map((name) => runInChildWorkScope(async () => { nameWork(name, 'tools/call'); setWorkOutcome(name === 'a' ? 'ok' : 'NOT_FOUND'); })));
    });
    expect(requestLineFields(batch, done, 'r2')).toEqual([
      expect.objectContaining({ name: 'a', outcome: 'ok', db_ops: 0 }),
      expect.objectContaining({ name: 'b', outcome: 'NOT_FOUND', db_ops: 0 }),
    ]);
  });

  it('#8003 in a batch the first call\'s line carries the request\'s own work and window; the lines add up to the request', async () => {
    const batch = Object.assign(newWorkScope('mcp'), { startedAt: 1000 });
    await runInWorkScope(batch, async () => {
      recordDbOperation(4, 1); // the request's own (the key and session lookups)
      for (const name of ['a', 'b']) {
        await runInChildWorkScope(async () => { nameWork(name, 'tools/call'); recordDbOperation(name === 'a' ? 1 : 2, 3); });
      }
    });
    const [a, b] = batch.children;
    Object.assign(a, { startedAt: 1010, durationMs: 5 });
    Object.assign(b, { startedAt: 1020, durationMs: 7 });
    const records = requestLineRecords(batch, done, null, 1030);
    expect(records.map((r) => [r.fields.name, r.fields.db_ops, r.fields.db_ms, r.fields.db_rows, r.fields.duration_ms, r.startedAt, r.endedAt])).toEqual([
      ['a', 2, 5, 4, 15, 1000, 1015],
      ['b', 1, 2, 3, 7, 1020, 1027],
    ]);
    expect(records[0].dbScopes).toEqual([batch, a]);
    expect(records[1].dbScopes).toEqual([b]);
  });

  it('the first error code stands; ok never replaces it', () => {
    const scope = newWorkScope('graphql');
    runInWorkScope(scope, () => { setWorkOutcome('ok'); setWorkOutcome('FORBIDDEN'); setWorkOutcome('ok'); setWorkOutcome('NOT_FOUND'); });
    expect(scope.outcome).toBe('FORBIDDEN');
  });

  it('above the threshold the line is a warning with slow: true; below it, info without slow', () => {
    const lines = capture();
    const fast = newWorkScope('graphql');
    writeRequestLines(fast, done, 'fast');
    const slow = Object.assign(newWorkScope('graphql'), { startedAt: performance.now() - slowRequestMs() - 50 });
    writeRequestLines(slow, done, 'slow');
    expect(lines.find((l) => l.requestId === 'fast')).toMatchObject({ level: 'info' });
    expect(lines.find((l) => l.requestId === 'fast')).not.toHaveProperty('slow');
    expect(lines.find((l) => l.requestId === 'slow')).toMatchObject({ level: 'warn', slow: true });
  });

  it('a logger that throws loses the line and nothing else', () => {
    vi.spyOn(log, 'info').mockImplementation(() => { throw new Error('down'); });
    expect(() => writeRequestLines(newWorkScope('graphql'), done, 'x')).not.toThrow();
  });

  it('a destination that throws loses the line and nothing else', () => {
    restore = redirectLogOutput(() => { throw new Error('stdout gone'); }, 'info');
    expect(() => writeRequestLines(newWorkScope('graphql'), done, 'x')).not.toThrow();
  });

  it('a call that finished ok inside a response that failed takes the response outcome', async () => {
    const scope = newWorkScope('mcp');
    await runInWorkScope(scope, () => runInChildWorkScope(async () => { nameWork('hadron_whoami', 'tools/call'); setWorkOutcome('ok'); }));
    expect(requestLineFields(scope, { statusCode: 500, writableFinished: true }, null)[0]).toMatchObject({ name: 'hadron_whoami', outcome: 'HTTP_500' });
    expect(requestLineFields(scope, { statusCode: 200, writableFinished: false }, null)[0]).toMatchObject({ outcome: 'CLIENT_CLOSED' });
    expect(requestLineFields(scope, { statusCode: 200, writableFinished: true }, null)[0]).toMatchObject({ outcome: 'ok' });
  });

  it('a refused child is a finished line with no time and no database work', () => {
    const scope = newWorkScope('mcp');
    addRefusedChild(scope, 'tools/call (refused)', 'tools/call', 'INVALID_PARAMS');
    expect(requestLineFields(scope, done, null)).toEqual([expect.objectContaining({ name: 'tools/call (refused)', outcome: 'INVALID_PARAMS' })]);
  });

  it('a refused child has duration 0 and no database work beside a sibling, and is the whole request when alone (#7162)', async () => {
    // A whole `startedAt`, so that the duration is exact.
    const alone = Object.assign(newWorkScope('mcp'), { startedAt: 1000 });
    addRefusedChild(alone, 'tools/call (refused)', 'tools/call', 'INVALID_PARAMS');
    alone.dbOps = 3;
    alone.dbRows = 5;
    // A request with exactly one line is that line: it carries the request's own duration and database work.
    expect(requestLineFields(alone, done, null, 1012.5)).toEqual([
      expect.objectContaining({ duration_ms: 12.5, db_ops: 3, db_rows: 5, outcome: 'INVALID_PARAMS' }),
    ]);

    const batch = newWorkScope('mcp');
    await runInWorkScope(batch, () => runInChildWorkScope(async () => { nameWork('hadron_whoami', 'tools/call'); setWorkOutcome('ok'); }));
    addRefusedChild(batch, 'tools/call (refused)', 'tools/call', 'INVALID_PARAMS');
    const refused = requestLineFields(batch, done, null, batch.startedAt + 40).find((l) => l.name === 'tools/call (refused)');
    expect(refused).toMatchObject({ duration_ms: 0, db_ops: 0, db_ms: 0, db_rows: 0, outcome: 'INVALID_PARAMS' });
  });

  it('a code is kept only when it is a plain identifier', () => {
    expect(stableCode('FORBIDDEN')).toBe('FORBIDDEN');
    for (const bad of [undefined, 7, '', 'has space', 'a@b.c', 'x'.repeat(65), '1ABC']) expect(stableCode(bad)).toBeNull();
  });
});
