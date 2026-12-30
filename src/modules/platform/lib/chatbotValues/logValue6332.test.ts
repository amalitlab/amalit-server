/** amalit-server#6332: the LOG value codec (`logValue.ts`), shared by A2's append and Slice B's merge. Pure, no database. */
import { describe, expect, it } from 'vitest';
import { appendLogEntries, LogValueMalformed, parseLogValue } from './logValue.js';

const at = '2026-12-01T00:00:01.000Z';

describe('#6332 the log codec', () => {
  it('parses the format and keeps gaps', () => {
    expect(parseLogValue({ entries: [{ seq: 1, at, value: 1 }, { seq: 3, at, value: 2 }] }, 4).entries.map((e) => e.seq)).toEqual([1, 3]);
    expect(parseLogValue({ entries: [] }, 1).entries).toEqual([]);
  });

  it.each([
    ['not an object', [] as unknown, 5],
    ['an extra key', { entries: [], v: 1 }, 5],
    ['an entry with an extra key', { entries: [{ seq: 1, at, value: 1, x: 1 }] }, 5],
    ['numbers out of order', { entries: [{ seq: 2, at, value: 1 }, { seq: 1, at, value: 1 }] }, 5],
    ['a repeated number', { entries: [{ seq: 1, at, value: 1 }, { seq: 1, at, value: 1 }] }, 5],
    ['a number at log_next_seq', { entries: [{ seq: 5, at, value: 1 }] }, 5],
    ['a number below 1', { entries: [{ seq: 0, at, value: 1 }] }, 5],
    ['a time without ms', { entries: [{ seq: 1, at: '2026-12-01T00:00:01Z', value: 1 }] }, 5],
  ])('refuses %s, naming no value', (_, raw, next) => {
    const run = () => parseLogValue(raw, next);
    expect(run).toThrow(LogValueMalformed);
    try { run(); } catch (e) { expect((e as Error).message).not.toMatch(/\d{4}-|"seq"/); }
  });

  it('appends from log_next_seq, keeping each time and every earlier number', () => {
    const r = appendLogEntries({ entries: [{ seq: 2, at, value: 'a' }] }, 7, [{ at: '2026-01-01T00:00:00.000Z', value: 'b' }]);
    expect(r).toEqual({ value: { entries: [{ seq: 2, at, value: 'a' }, { seq: 7, at: '2026-01-01T00:00:00.000Z', value: 'b' }] }, logNextSeq: 8 });
  });
});
