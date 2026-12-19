/**
 * #7306: honour a host test hold before the vitest run provisions anything.
 *
 * The host (a shared CI box) may set `HADRON_TEST_HOLD_FILE` while a merge train runs its full suite.
 * `globalSetup` calls this first, so every vitest path (`pnpm test`, a focused `vitest run`, a bare
 * `npx vitest`) waits, not just callers of the host's own wrapper scripts.
 *
 * - `HADRON_TEST_HOLD_FILE` unset: no wait; local dev and CI are unchanged.
 * - File present and its trimmed content is not `HADRON_TEST_HOLD_TOKEN`: wait, polling every 10 s,
 *   with one log line. The holder itself (matching token) never waits.
 * - `HADRON_TEST_HOLD_MAX_WAIT_S` (default 2700) bounds the wait; past it this throws. It never runs anyway.
 *
 * Only runs that have not started wait; nothing here stops a run already in flight.
 */
import { readFileSync } from 'node:fs';

export const HOLD_POLL_MS = 10_000;
export const HOLD_DEFAULT_MAX_WAIT_S = 2700;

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
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`HADRON_TEST_HOLD_MAX_WAIT_S must be a non-negative number of seconds, got "${raw}".`);
  }
  return n;
}

export async function waitForTestHold(deps: TestHoldDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const file = env.HADRON_TEST_HOLD_FILE?.trim();
  if (!file) return;
  const token = env.HADRON_TEST_HOLD_TOKEN?.trim();
  const maxS = maxWaitSeconds(env.HADRON_TEST_HOLD_MAX_WAIT_S);
  const log = deps.log ?? ((l: string) => console.log(l));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const heldByOther = (): boolean => {
    const content = readHold(file);
    return content !== null && !(token && content === token);
  };

  if (!heldByOther()) return;
  const start = now();
  log(`[test-hold] ${file} is held by another run; waiting (polls every ${HOLD_POLL_MS / 1000} s, gives up after ${maxS} s).`);
  while (heldByOther()) {
    if (now() - start >= maxS * 1000) {
      throw new Error(
        `HADRON_TEST_HOLD_FILE ${file} was still held after ${maxS} s (HADRON_TEST_HOLD_MAX_WAIT_S); not starting the run.`,
      );
    }
    await sleep(HOLD_POLL_MS);
  }
}
