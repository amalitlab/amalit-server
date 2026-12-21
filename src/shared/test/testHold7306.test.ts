/**
 * #7306: globalSetup waits while a host test hold is live (AMALIT_TEST_HOLD_FILE).
 * Real temp files; the clock and the sleep are injected so no test really waits.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  it('does not wait when AMALIT_TEST_HOLD_FILE is unset', async () => {
    writeFileSync(file, 'someone-else');
    const h = harness({});
    await h.run();
    expect(h.sleeps()).toBe(0);
    expect(h.lines).toEqual([]);
  });

  it('does not wait when the file does not exist', async () => {
    const h = harness({ AMALIT_TEST_HOLD_FILE: file });
    await h.run();
    expect(h.sleeps()).toBe(0);
  });

  it('waits while another holder has the file, prints one line, then starts once the file is gone', async () => {
    writeFileSync(file, 'train-147\n');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: 'mine' }, (n) => {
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
      env: { AMALIT_TEST_HOLD_FILE: file },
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
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: 'mine' });
    await h.run();
    expect(h.sleeps()).toBe(0);
  });

  it('waits when the token is unset and the file exists', async () => {
    writeFileSync(file, 'mine');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file }, (n) => n === 1 && rmSync(file));
    await h.run();
    expect(h.sleeps()).toBe(1);
  });

  it('throws a loud error at AMALIT_TEST_HOLD_MAX_WAIT_S and never runs anyway', async () => {
    writeFileSync(file, 'other');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: '30' });
    await expect(h.run()).rejects.toThrow(/AMALIT_TEST_HOLD_FILE.*after 30 s/s);
    expect(h.sleeps()).toBe(3);
  });

  it('defaults the maximum wait to 2700 s', async () => {
    writeFileSync(file, 'other');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file });
    await expect(h.run()).rejects.toThrow(/after 2700 s/);
    expect(h.sleeps()).toBe(270);
  });

  it.each(['soon', '0x10', '1e3', '-5', '1.5', '86401', '9999999'])(
    'rejects AMALIT_TEST_HOLD_MAX_WAIT_S=%s loudly once a hold is live',
    async (bad) => {
      writeFileSync(file, 'other');
      const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: bad });
      await expect(h.run()).rejects.toThrow(/AMALIT_TEST_HOLD_MAX_WAIT_S/);
      expect(h.sleeps()).toBe(0);
    },
  );

  it('does not read AMALIT_TEST_HOLD_MAX_WAIT_S when no hold is live (a typo cannot break a free host)', async () => {
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: 'soon' });
    await h.run();
    expect(h.sleeps()).toBe(0);
    const h2 = harness({ AMALIT_TEST_HOLD_MAX_WAIT_S: 'soon' });
    await h2.run();
    expect(h2.sleeps()).toBe(0);
  });

  it('accepts a padded max wait, and 0 fails a live hold at once without sleeping', async () => {
    writeFileSync(file, 'other');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: ' 0 ' });
    await expect(h.run()).rejects.toThrow(/after 0 s/);
    expect(h.sleeps()).toBe(0);
  });

  it('clamps the last sleep so the wait never overshoots the maximum', async () => {
    writeFileSync(file, 'other');
    const slept: number[] = [];
    let now = 0;
    await expect(
      waitForTestHold({
        env: { AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: '25' },
        log: () => {},
        now: () => now,
        sleep: async (ms) => {
          slept.push(ms);
          now += ms;
        },
      }),
    ).rejects.toThrow(/after 25 s/);
    expect(slept).toEqual([10_000, 10_000, 5_000]);
    expect(now).toBe(25_000);
  });

  it('logs a heartbeat every 5 minutes while waiting', async () => {
    writeFileSync(file, 'other');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_MAX_WAIT_S: '700' });
    await expect(h.run()).rejects.toThrow();
    expect(h.lines).toHaveLength(3);
    expect(h.lines[1]).toMatch(/still waiting.*300 s of 700 s/);
    expect(h.lines[2]).toMatch(/still waiting.*600 s of 700 s/);
  });

  it('fails loudly when the hold path cannot be read (a directory), instead of running or waiting', async () => {
    mkdirSync(file);
    const h = harness({ AMALIT_TEST_HOLD_FILE: file });
    await expect(h.run()).rejects.toThrow(/EISDIR/);
    expect(h.sleeps()).toBe(0);
  });

  it('a token mismatch alone waits; an empty or blank token counts as no token', async () => {
    writeFileSync(file, 'theirs');
    const a = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: 'mine' }, (n) => n === 1 && rmSync(file));
    await a.run();
    expect(a.sleeps()).toBe(1);
    writeFileSync(file, '');
    const b = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: '  ' }, (n) => n === 1 && rmSync(file));
    await b.run();
    expect(b.sleeps()).toBe(1);
  });

  it('a whitespace-only AMALIT_TEST_HOLD_FILE counts as unset', async () => {
    const h = harness({ AMALIT_TEST_HOLD_FILE: '   ' });
    await h.run();
    expect(h.sleeps()).toBe(0);
  });

  it('the holder that finds its token in a file that reappears does not wait', async () => {
    writeFileSync(file, 'theirs');
    const h = harness({ AMALIT_TEST_HOLD_FILE: file, AMALIT_TEST_HOLD_TOKEN: 'mine' }, (n) => {
      if (n === 1) writeFileSync(file, 'mine');
    });
    await h.run();
    expect(h.sleeps()).toBe(1);
  });

  it('globalSetup calls waitForTestHold before it provisions anything', () => {
    const src = readFileSync(join(__dirname, 'globalSetup.ts'), 'utf8');
    const body = src.slice(src.indexOf('export async function setup()'));
    const wait = body.indexOf('await waitForTestHold()');
    expect(wait).toBeGreaterThan(-1);
    expect(wait).toBeLessThan(body.indexOf('assertGeneratedPrismaClient()'));
    expect(wait).toBeLessThan(body.indexOf('stampTestRunIdentity()'));
  });
});
