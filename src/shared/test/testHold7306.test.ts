/**
 * #7306: globalSetup waits while a host test hold is live (HADRON_TEST_HOLD_FILE).
 * Real temp files; the clock and the sleep are injected so no test really waits.
 */
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitForTestHold } from './testHold.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'testhold7306-'));
  file = join(dir, 'hold');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(env: Record<string, string | undefined>, onSleep?: (n: number) => void) {
  const lines: string[] = [];
  let now = 0;
  let sleeps = 0;
  return {
    lines,
    sleeps: () => sleeps,
    run: () =>
      waitForTestHold({
        env,
        log: (l) => lines.push(l),
        now: () => now,
        sleep: async (ms) => {
          sleeps++;
          now += ms;
          onSleep?.(sleeps);
        },
      }),
  };
}

describe('waitForTestHold (#7306)', () => {
  it('does not wait when HADRON_TEST_HOLD_FILE is unset', async () => {
    writeFileSync(file, 'someone-else');
    const h = harness({});
    await h.run();
    expect(h.sleeps()).toBe(0);
    expect(h.lines).toEqual([]);
  });

  it('does not wait when the file does not exist', async () => {
    const h = harness({ HADRON_TEST_HOLD_FILE: file });
    await h.run();
    expect(h.sleeps()).toBe(0);
  });

  it('waits while another holder has the file, prints one line, then starts once the file is gone', async () => {
    writeFileSync(file, 'train-147\n');
    const h = harness({ HADRON_TEST_HOLD_FILE: file, HADRON_TEST_HOLD_TOKEN: 'mine' }, (n) => {
      if (n === 3) rmSync(file);
    });
    await h.run();
    expect(h.sleeps()).toBe(3);
    expect(h.lines).toHaveLength(1);
    expect(h.lines[0]).toContain(file);
    expect(existsSync(file)).toBe(false);
  });

  it('polls every 10 s', async () => {
    writeFileSync(file, 'other');
    const stamps: number[] = [];
    let now = 0;
    await waitForTestHold({
      env: { HADRON_TEST_HOLD_FILE: file },
      log: () => {},
      now: () => now,
      sleep: async (ms) => {
        stamps.push(ms);
        now += ms;
        if (stamps.length === 2) rmSync(file);
      },
    });
    expect(stamps).toEqual([10_000, 10_000]);
  });

  it('does not wait when the token matches the file content (trimmed)', async () => {
    writeFileSync(file, 'mine\n');
    const h = harness({ HADRON_TEST_HOLD_FILE: file, HADRON_TEST_HOLD_TOKEN: 'mine' });
    await h.run();
    expect(h.sleeps()).toBe(0);
  });

  it('waits when the token is unset and the file exists', async () => {
    writeFileSync(file, 'mine');
    const h = harness({ HADRON_TEST_HOLD_FILE: file }, (n) => n === 1 && rmSync(file));
    await h.run();
    expect(h.sleeps()).toBe(1);
  });

  it('throws a loud error at HADRON_TEST_HOLD_MAX_WAIT_S and never runs anyway', async () => {
    writeFileSync(file, 'other');
    const h = harness({ HADRON_TEST_HOLD_FILE: file, HADRON_TEST_HOLD_MAX_WAIT_S: '30' });
    await expect(h.run()).rejects.toThrow(/HADRON_TEST_HOLD_FILE.*30 s/s);
    expect(h.sleeps()).toBe(3);
  });

  it('defaults the maximum wait to 2700 s', async () => {
    writeFileSync(file, 'other');
    const h = harness({ HADRON_TEST_HOLD_FILE: file });
    await expect(h.run()).rejects.toThrow(/2700 s/);
    expect(h.sleeps()).toBe(270);
  });

  it('rejects an unparsable HADRON_TEST_HOLD_MAX_WAIT_S loudly', async () => {
    writeFileSync(file, 'other');
    const h = harness({ HADRON_TEST_HOLD_FILE: file, HADRON_TEST_HOLD_MAX_WAIT_S: 'soon' });
    await expect(h.run()).rejects.toThrow(/HADRON_TEST_HOLD_MAX_WAIT_S/);
  });
});
