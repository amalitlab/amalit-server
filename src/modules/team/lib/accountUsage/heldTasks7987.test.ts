/**
 * #7987 — the replay of a task's history into hold intervals (`intervalsOf`), one row per rule of `heldTasks.ts`, without a
 * database (LOCAL at b065e2b5, Belinda F1). An interval is [worker, start, end, uncertain]; times are epoch milliseconds.
 */
import { describe, expect, it } from 'vitest';
import { intervalsOf, type TaskHistoryEvent, type TaskRow } from './heldTasks.js';

const row = (o: Partial<TaskRow> = {}): TaskRow => ({
  id: 't', status: 'started', assigneeWorkerId: 'w1', assigneeUserId: null,
  startedAt: new Date(3000), finishedAt: null, cancelledAt: null, ...o,
});
const e = (type: string, at: number, payload: Record<string, unknown> = {}): TaskHistoryEvent => ({ type, at, payload });
const assigned = (at: number, workerId: string) => e('task.assigned', at, { assignee: { workerId } });
const started = (at: number) => e('task.started', at);
const short = (r: TaskRow, events: TaskHistoryEvent[]) =>
  intervalsOf(r, events).map((i) => [i.workerId, i.start, i.end, i.uncertain]);

describe('intervalsOf: what a history proves', () => {
  it('an assignment and a start: held from the start, still held', () => {
    expect(short(row(), [assigned(1000, 'w1'), started(3000)])).toEqual([['w1', 3000, null, false]]);
  });

  it('a reassignment of a started task: each holder for its own stint', () => {
    const events = [assigned(1000, 'w1'), started(3000), e('task.reassigned', 5000, { from: { workerId: 'w1' }, to: { workerId: 'w2' } })];
    expect(short(row({ assigneeWorkerId: 'w2' }), events)).toEqual([['w1', 3000, 5000, false], ['w2', 5000, null, false]]);
  });

  it('a hand-back, a match and a new start: the gap is no one\'s', () => {
    const events = [assigned(1000, 'w1'), started(3000), e('task.handed-back', 5000, { code: 'X' }),
      e('assignment.matched', 6000, { assignee: { workerId: 'w2' } }), started(7000)];
    expect(short(row({ assigneeWorkerId: 'w2', startedAt: new Date(7000) }), events)).toEqual([['w1', 3000, 5000, false], ['w2', 7000, null, false]]);
  });

  it('a rejection and a parking end the hold like a hand-back', () => {
    const pending = row({ status: 'pending', assigneeWorkerId: null, startedAt: null });
    expect(short(pending, [assigned(1000, 'w1'), started(3000), e('task.rejected', 5000, { code: 'X' })])).toEqual([['w1', 3000, 5000, false]]);
    const backlog = row({ status: 'backlog', assigneeWorkerId: null, startedAt: null });
    expect(short(backlog, [assigned(1000, 'w1'), started(3000), e('task.parked', 5000)])).toEqual([['w1', 3000, 5000, false]]);
  });

  it('a blocker release changes no hold (Belinda F2): an assigned task released and then started is proven', () => {
    expect(short(row(), [assigned(1000, 'w1'), e('task.released', 2000), started(3000)])).toEqual([['w1', 3000, null, false]]);
  });

  it('a finish ends the hold, and the row agrees', () => {
    const done = row({ status: 'finished', finishedAt: new Date(5000) });
    expect(short(done, [assigned(1000, 'w1'), started(3000), e('task.finished', 5000, { outcome: 'succeeded' })])).toEqual([['w1', 3000, 5000, false]]);
  });

  it('a task a person holds gives no worker a hold', () => {
    const person = row({ status: 'finished', assigneeWorkerId: null, assigneeUserId: 'u1', finishedAt: new Date(5000) });
    expect(short(person, [e('task.assigned', 1000, { assignee: { userId: 'u1' } }), started(3000), e('task.finished', 5000, { outcome: 'ok' })])).toEqual([]);
  });

  it('a reassignment at the instant of the start: only the new holder', () => {
    const events = [assigned(1000, 'w1'), started(3000), e('task.reassigned', 3000, { from: { workerId: 'w1' }, to: { workerId: 'w2' } })];
    expect(short(row({ assigneeWorkerId: 'w2' }), events)).toEqual([['w2', 3000, null, false]]);
  });
});

describe('intervalsOf: what a history cannot prove (uncertain, from the first start, for every worker it names)', () => {
  it('a start with no assignee, even when an assignment follows and the row agrees', () => {
    expect(short(row(), [started(3000), assigned(4000, 'w1')])).toEqual([['w1', 3000, null, true]]);
  });

  it('a start after a hand-back with no new assignment (a hand-back clears the holder)', () => {
    const events = [assigned(1000, 'w1'), started(3000), e('task.handed-back', 5000, { code: 'X' }), started(6000)];
    expect(short(row(), events)).toEqual([['w1', 3000, null, true]]);
  });

  it('a second start with no hand-back between', () => {
    expect(short(row(), [assigned(1000, 'w1'), started(3000), started(4000)])).toEqual([['w1', 3000, null, true]]);
  });

  it('a change after the end', () => {
    const done = row({ status: 'finished', finishedAt: new Date(5000) });
    const events = [assigned(1000, 'w1'), started(3000), e('task.finished', 5000, { outcome: 'ok' }),
      e('task.reassigned', 6000, { from: { workerId: 'w1' }, to: { workerId: 'w2' } })];
    expect(short(done, events)).toEqual([['w1', 3000, 5000, true], ['w2', 3000, 5000, true]]);
  });

  it('a reassignment from a worker who did not hold the task', () => {
    const events = [assigned(1000, 'w1'), started(3000), e('task.reassigned', 5000, { from: { workerId: 'w3' }, to: { workerId: 'w2' } })];
    expect(short(row({ assigneeWorkerId: 'w2' }), events)).toEqual([['w2', 3000, null, true], ['w1', 3000, null, true], ['w3', 3000, null, true]]);
  });

  it('an end state the row disagrees with: started by the history, back in the queue by the row', () => {
    const pending = row({ status: 'pending', assigneeWorkerId: null, startedAt: null });
    expect(short(pending, [assigned(1000, 'w1'), started(3000)])).toEqual([['w1', 3000, null, true]]);
  });

  it('a finish the row does not show', () => {
    expect(short(row(), [assigned(1000, 'w1'), started(3000), e('task.finished', 5000, { outcome: 'ok' })])).toEqual([['w1', 3000, null, true]]);
  });
});
