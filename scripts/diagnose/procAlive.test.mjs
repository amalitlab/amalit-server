// #8728 (from #8718's review, F1 and F4): the one liveness helper the diagnose tests share, and its X (dead) state pinned.
// `deadStat` is the pure part: it reads the text of /proc/<pid>/stat, so each state is pinned from a string, no process needed.
import { test, expect } from 'vitest';
import { deadStat, isAlive } from './procAlive.mjs';

const stat = (state, comm = 'sleep') => `4242 (${comm}) ${state} 1 4242 4242 0 -1 4194304 100 0 0 0 0 0 0 0 20 0 1 0 12345 1000000 100 18446744073709551615`;

test('Z (zombie) and X (dead) read as dead; R, S, D, T and I read as alive', () => {
  for (const s of ['Z', 'X']) expect(deadStat(stat(s)), `state ${s}`).toBe(true);
  for (const s of ['R', 'S', 'D', 'T', 'I']) expect(deadStat(stat(s)), `state ${s}`).toBe(false);
});

test('a command name with blanks or parentheses does not hide the state', () => {
  expect(deadStat(stat('Z', 'my cmd (x)'))).toBe(true);
  expect(deadStat(stat('S', 'my cmd (x)'))).toBe(false);
});

test('isAlive: this process is alive, a pid that does not exist is not', () => {
  expect(isAlive(process.pid)).toBe(true);
  expect(isAlive(2 ** 22 + 12345)).toBe(false);
});
