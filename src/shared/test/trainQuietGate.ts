/**
 * #7502: a merge train's quiet-host hold also stops a bare vitest run.
 *
 * On orca1 a merge train takes a hold (`train-quiet hold`, host tooling) while its full suite runs, and the
 * host's `test-slot` and `tsc-slot` wrappers wait on it. A bare `vitest` or `pnpm test` in a worktree did not
 * see it (three runs inside holds on 2026-12-20, one of which turned a train RED). `globalSetup` calls
 * {@link assertNoTrainQuietHold}, so every vitest path refuses while a hold applies to it.
 *
 * The rules are the host module's (`~/.local/lib/trainquiet/trainquiet.py`, `live_hold`), re-implemented
 * here so the repo imports no host code:
 * - The hold is `$TRAIN_QUIET_DIR/hold.json` (default `~/.local/state/train-quiet/hold.json`), shaped
 *   `{ train, pid, since, expires? }`, `expires` in epoch seconds.
 * - A hold with `expires` is live while now < expires; one without it is live while its owner pid exists.
 *   A hold that is not live is stale: ignored, with one warning naming the train.
 * - `TRAIN_QUIET_OVERRIDE=1`, or the hold's pid among this process and its ancestors, exempts the run: the
 *   train's own suite runs under its own hold.
 * - A live hold that applies refuses at once, never waits: a waiting setup reads as a hung run. The message
 *   is one line and names the train only.
 * - No file (CI, every other host), an unreadable or malformed one, or any error in the check means no gate,
 *   never a failed run, and prints nothing.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The most parent links {@link ancestorPids} follows, as the host module does. */
export const ANCESTOR_STEPS = 64;

export interface TrainQuietDeps {
  env?: Record<string, string | undefined>;
  warn?: (line: string) => void;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** The pid the ancestor walk starts from. */
  pid?: number;
}

/** The refusal, one line naming the train and nothing else. */
export const trainQuietRefusal = (train: string) =>
  `train-quiet: merge train ${train} holds orca1 quiet; vitest not run. Re-run after its RESULT post.`;

/** `pid` and its ancestors, read from `/proc/<pid>/stat`; no `/proc` means only `pid` itself. */
export function ancestorPids(pid: number): Set<number> {
  const out = new Set<number>([pid]);
  let current = pid;
  for (let step = 0; step < ANCESTOR_STEPS; step += 1) {
    let parent: number;
    try {
      const stat = readFileSync(`/proc/${current}/stat`, 'utf8');
      // After the command name in parentheses (which may itself hold ')'): state, then the parent pid.
      parent = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1]);
    } catch {
      break;
    }
    if (!Number.isInteger(parent) || parent <= 1) break;
    out.add(parent);
    current = parent;
  }
  return out;
}

/** True while `pid` exists; EPERM means it exists under another user. Only a positive integer can be alive. */
function alive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** A number from a JSON number or numeric string; anything else is a malformed hold. */
function numberOf(value: unknown, field: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`malformed hold: ${field}`);
  return n;
}

/**
 * The train whose hold applies to this run, or null: no hold, a stale one (warned), an exempt run, or any
 * fault. Never throws.
 */
export function liveTrainQuietHold(deps: TrainQuietDeps = {}): { train: string } | null {
  try {
    const env = deps.env ?? process.env;
    const file = join(env.TRAIN_QUIET_DIR || join(homedir(), '.local/state/train-quiet'), 'hold.json');
    let hold: unknown;
    try {
      hold = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
    if (hold === null || typeof hold !== 'object' || Array.isArray(hold) || Object.keys(hold).length === 0) return null;
    const { train, pid, expires } = hold as { train?: unknown; pid?: unknown; expires?: unknown };
    const name = train === undefined || train === null ? '?' : String(train);
    const now = (deps.now ?? Date.now)();
    const live = expires !== undefined && expires !== null && expires !== 0 && expires !== '' && expires !== false
      ? now / 1000 < numberOf(expires, 'expires')
      : alive(pid);
    if (!live) {
      (deps.warn ?? ((l: string) => console.warn(l)))(
        `train-quiet: ignoring stale hold of ${name} (owner pid ${pid === undefined ? '?' : String(pid)} is gone or the TTL ran out)`,
      );
      return null;
    }
    if (env.TRAIN_QUIET_OVERRIDE === '1') return null;
    const owner = pid === undefined || pid === null ? 0 : numberOf(pid, 'pid');
    if (ancestorPids(deps.pid ?? process.pid).has(owner)) return null;
    return { train: name };
  } catch {
    return null;
  }
}

/** #7502: refuse the run while a merge train's quiet hold applies to it (see the file comment). */
export function assertNoTrainQuietHold(deps: TrainQuietDeps = {}): void {
  const hold = liveTrainQuietHold(deps);
  if (hold) throw new Error(trainQuietRefusal(hold.train));
}

/**
 * #7535: what `globalSetup` calls. A throw from `globalSetup` makes vitest print `No test files found, exiting with code
 * 1` with its filter lines first, then the refusal as an Unhandled Error with a stack of about 23 lines, so the first
 * lines read as if the test file were missing. This writes the refusal as the one line to stderr and exits 1 with no
 * stack. A hold that does not apply, or any fault in the check, still changes nothing ({@link liveTrainQuietHold} never
 * throws).
 */
export function exitIfTrainQuietHold(
  deps: TrainQuietDeps & { write?: (text: string) => void; exit?: (code: number) => never } = {},
): void {
  const hold = liveTrainQuietHold(deps);
  if (!hold) return;
  (deps.write ?? ((text: string) => void process.stderr.write(text)))(`${trainQuietRefusal(hold.train)}\n`);
  (deps.exit ?? ((code: number) => process.exit(code)))(1);
}
