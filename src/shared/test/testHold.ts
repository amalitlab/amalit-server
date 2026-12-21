/**
 * #7306: honour a host test hold before the vitest run provisions anything.
 *
 * The host (a shared CI box) may set `AMALIT_TEST_HOLD_FILE` while a merge train runs its full suite.
 * `globalSetup` calls this first, so every vitest path (`pnpm test`, a focused `vitest run`, a bare
 * `npx vitest`) waits, not just callers of the host's own wrapper scripts.
 *
 * - `AMALIT_TEST_HOLD_FILE` unset: no wait; local dev and CI are unchanged.
 * - File present and its trimmed content is not `AMALIT_TEST_HOLD_TOKEN`: wait, polling every 10 s,
 *   with one log line. The holder itself (matching token) never waits.
 * - `AMALIT_TEST_HOLD_MAX_WAIT_S` (default 2700; whole seconds, 0 to 86400) bounds the wait; past it this throws.
 *   It never runs anyway. `0` means do not wait: a live hold fails the run at once. It is parsed only once a
 *   hold is live, so a typo cannot break runs on a host with no hold; with a hold live it throws.
 * - A hold file that cannot be read (a directory, EACCES) throws: a loud error, not a silent run.
 * - The token is compared with `===` and is a cooperative marker, not a secret: anyone who can read the hold
 *   file can set it. The hold stops accidental load, not a determined caller.
 *
 * Only runs that have not started wait; nothing here stops a run already in flight.
 */
import { readRenamedEnv } from '../lib/renamedEnv.js';
import { readFileSync } from 'node:fs';

export const HOLD_POLL_MS = 10_000;
export const HOLD_HEARTBEAT_MS = 300_000;
export const HOLD_DEFAULT_MAX_WAIT_S = 2700;
export const HOLD_MAX_WAIT_CAP_S = 86_400;

export interface TestHoldDeps {
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The file's trimmed content, or null when it does not exist. Any other read error is loud. */
function readHold(file: string): string | null {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function maxWaitSeconds(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return HOLD_DEFAULT_MAX_WAIT_S;
  const t = raw.trim();
  const n = /^\d{1,6}$/.test(t) ? Number(t) : NaN;
  if (!Number.isInteger(n) || n > HOLD_MAX_WAIT_CAP_S) {
    throw new Error(
      `AMALIT_TEST_HOLD_MAX_WAIT_S must be whole seconds from 0 to ${HOLD_MAX_WAIT_CAP_S}, got "${raw}".`,
    );
  }
  return n;
}

export async function waitForTestHold(deps: TestHoldDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const file = readRenamedEnv('TEST_HOLD_FILE', env)?.trim();
  if (!file) return;
  const token = readRenamedEnv('TEST_HOLD_TOKEN', env)?.trim();
  const log = deps.log ?? ((l: string) => console.log(l));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  // Held: the file exists (whatever its content) and is not the holder's own token.
  const isHeld = (): boolean => {
    const content = readHold(file);
    return content !== null && !(token && content === token);
  };

  if (!isHeld()) return;
  const maxS = maxWaitSeconds(readRenamedEnv('TEST_HOLD_MAX_WAIT_S', env));
  const start = now();
  const deadline = start + maxS * 1000;
  let lastLog = start;
  log(`[test-hold] ${file} is held by another run; waiting (polls every ${HOLD_POLL_MS / 1000} s, gives up after ${maxS} s).`);
  while (isHeld()) {
    const t = now();
    if (t >= deadline) {
      throw new Error(
        `AMALIT_TEST_HOLD_FILE ${file} was still held after ${maxS} s (AMALIT_TEST_HOLD_MAX_WAIT_S); not starting the run.`,
      );
    }
    if (t - lastLog >= HOLD_HEARTBEAT_MS) {
      lastLog = t;
      log(`[test-hold] still waiting on ${file} (${Math.round((t - start) / 1000)} s of ${maxS} s).`);
    }
    await sleep(Math.min(HOLD_POLL_MS, deadline - t));
  }
}
