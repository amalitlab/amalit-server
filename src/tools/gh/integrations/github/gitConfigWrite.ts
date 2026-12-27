/**
 * Git commands that write `.git/config`, under the checkout lock (#31).
 *
 * git creates `config.lock` exclusively and leaves it behind when the writer
 * dies, so every later config write in that checkout fails until something
 * removes it. The lock file carries no owner, so the evidence has to be ours:
 * before each config-writing command we record the writer in a sidecar file
 * under `.git`, and remove the record when the command has closed.
 *
 * A leftover `config.lock` is removed only when ALL of these hold:
 *   - this process holds the checkout lock and its scope is intact;
 *   - the lock is a regular file directly under `.git`, not older than the
 *     record's `startedAt` (a lower bound on belonging to that writer, never
 *     evidence of death);
 *   - the record parses and names this host and boot;
 *   - BOTH recorded processes are gone (ESRCH, or the pid is alive with a
 *     different start time).
 * Age or mtime alone never qualifies. Recovery re-lstats the lock, compares
 * device and inode, unlinks that one path once, and the command is retried once.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { execGit, type ExecGitOptions } from './execGit.js';
import { currentMirrorLockScope } from './mirrorLockScope.js';
import { readCheckoutFile, removeCheckoutFile, writeCheckoutFile } from '../localFs/confinedCheckoutPath.js';

const RECORD_NAME = 'hadron-config-writer.json';
const GIT_FATAL_EXIT = 128;
/** File times come from the kernel's coarse clock, which can read a few milliseconds behind Date.now(); the lower bound allows one tick. */
const MTIME_TICK_MS = 50;

interface WriterRecord {
  hostId: string;
  serverPid: number;
  serverStartTime: string | null;
  gitChildPid: number | null;
  gitChildStartTime: string | null;
  startedAt: number;
  /** Set when a killed writer's record was kept: the config.lock it left (device and inode); a different lock is not its own. */
  lockDev?: number;
  lockIno?: number;
}

export type ConfigLockOutcome = 'recovered' | 'refused_live' | 'refused_foreign';

export interface ConfigWriteOptions extends Pick<ExecGitOptions, 'timeout' | 'env'> {
  cwd: string;
  /** Only the token-install and restore sites retry; other config writers just record. */
  recover?: boolean;
  /** The log's phase for a recovery verdict: 'token' for an install site, 'restore' (default) for a restore site. */
  phase?: 'token' | 'restore';
}

/** Test seams: moments of the recovery a test makes something happen at. A caller of {@link execGitConfigWrite} cannot pass them. */
export interface ConfigWriteHooks {
  /** Runs after the command failed and before the lock is judged. */
  beforeJudge?: () => void;
  /** Runs between the identity read and the unlink. */
  beforeUnlink?: () => void;
}

/** Host and boot identity; null where it cannot be read (recovery then refuses). */
export function currentHostId(): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return boot ? `${hostname()}/${boot}` : null;
  } catch { return null; }
}

/** Start time of a process (field 22 of /proc/<pid>/stat), or null when unreadable. */
export function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19] ?? null;
  } catch { return null; }
}

/** True only when the process is proven gone; anything uncertain counts as alive. */
function provenGone(pid: number, recordedStart: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  const current = processStartTime(pid);
  return recordedStart !== null && current !== null && current !== recordedStart;
}

function recordPath(cwd: string): string { return join(cwd, '.git', RECORD_NAME); }

function parseRecord(text: string): WriterRecord | null {
  try {
    const value = JSON.parse(text) as Partial<WriterRecord>;
    const nullableString = (v: unknown) => v === null || typeof v === 'string';
    const int = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
    if (typeof value.hostId !== 'string' || !int(value.serverPid) || !nullableString(value.serverStartTime)
      || !(value.gitChildPid === null || int(value.gitChildPid)) || !nullableString(value.gitChildStartTime)
      || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) return null;
    return value as WriterRecord;
  } catch { return null; }
}

function readRecord(cwd: string): WriterRecord | null {
  try { return parseRecord(readCheckoutFile(cwd, recordPath(cwd))); } catch { return null; }
}

/** A hold that lost its lock no longer owns the checkout's evidence: it neither writes, restores nor drops a record. */
function holdLost(): boolean { return currentMirrorLockScope()?.aborted === true; }

function writeRecord(cwd: string, record: WriterRecord): void {
  if (holdLost()) return;
  try { writeCheckoutFile(cwd, recordPath(cwd), JSON.stringify(record)); } catch { /* the record is evidence, never a precondition */ }
}

function dropRecord(cwd: string): void {
  if (holdLost()) return;
  try { removeCheckoutFile(cwd, recordPath(cwd)); } catch { /* best effort */ }
}

function lockStat(cwd: string): ReturnType<typeof lstatSync> | null {
  try { return lstatSync(join(cwd, '.git', 'config.lock')); } catch { return null; }
}

function logOutcome(outcome: ConfigLockOutcome, phase: 'token' | 'restore'): void {
  console.error('[git-mirror] config.lock recovery', { phase, class: 'CONFIG_LOCK_RECOVERY', outcome });
}

/** Judge the lock against the record that was on disk before this command wrote its own. */
function judge(cwd: string, prior: WriterRecord | null): { outcome: ConfigLockOutcome; dev?: number | bigint; ino?: number | bigint } {
  const scope = currentMirrorLockScope();
  const lock = lockStat(cwd);
  const host = currentHostId();
  if (!scope || scope.aborted || !lock || !lock.isFile() || !prior || host === null
    || prior.hostId !== host || lock.mtimeMs < prior.startedAt - MTIME_TICK_MS) return { outcome: 'refused_foreign' };
  if (prior.lockIno !== undefined && (Number(lock.dev) !== prior.lockDev || Number(lock.ino) !== prior.lockIno)) return { outcome: 'refused_foreign' };
  if (!provenGone(prior.serverPid, prior.serverStartTime)) return { outcome: 'refused_live' };
  if (prior.gitChildPid === null || !provenGone(prior.gitChildPid, prior.gitChildStartTime)) return { outcome: 'refused_live' };
  return { outcome: 'recovered', dev: lock.dev, ino: lock.ino };
}

export function execGitConfigWrite(args: string[], options: ConfigWriteOptions): Promise<{ stdout: string; stderr: string }> {
  return runConfigWrite(args, options, {});
}

/** {@link execGitConfigWrite} with the test hooks: for tests only. */
export async function runConfigWrite(args: string[], options: ConfigWriteOptions, hooks: ConfigWriteHooks): Promise<{ stdout: string; stderr: string }> {
  const { cwd, recover, phase = 'restore', ...gitOptions } = options;
  const { beforeJudge, beforeUnlink } = hooks;
  const prior = readRecord(cwd);
  const run = async (): Promise<{ stdout: string; stderr: string }> => {
    const record: WriterRecord = {
      hostId: currentHostId() ?? 'unknown', serverPid: process.pid, serverStartTime: processStartTime(process.pid),
      gitChildPid: null, gitChildStartTime: null, startedAt: Date.now(),
    };
    // #8763: the lock that was already there when this writer started, if any. git never leaves such a lock behind for
    // this writer, so after a kill it is not this writer's to claim.
    const before = lockStat(cwd);
    writeRecord(cwd, record);
    try {
      const result = await execGit(args, {
        ...gitOptions, cwd,
        onSpawn: (pid) => writeRecord(cwd, { ...record, gitChildPid: pid, gitChildStartTime: processStartTime(pid) }),
      });
      dropRecord(cwd);
      return result;
    } catch (error) {
      // A child that was killed (the fence, a deadline) may have left its config lock behind: its record stays, naming
      // the now-dead writer and that lock's identity, so the next holder can judge it. Any other failure, or a kill that
      // left no lock, is git's own end: no record. (GitCommandError carries a signal only for a real signal.)
      // #8763: a lock seen here is claimed only when it was not already there when this writer started (same device and
      // inode): that one belongs to whoever left it, and claiming it would let the next holder unlink it once this
      // server is gone. No other process can have made it since: under a hold the kill stopped git's whole group
      // (#8760), and nothing outside the hold writes the checkout.
      const lock = typeof (error as { signal?: unknown }).signal === 'string' ? lockStat(cwd) : null;
      const preexisting = !!lock && !!before && before.dev === lock.dev && before.ino === lock.ino;
      if (lock && lock.isFile() && !preexisting) writeRecord(cwd, { ...readRecord(cwd) ?? record, lockDev: Number(lock.dev), lockIno: Number(lock.ino) });
      else dropRecord(cwd);
      throw error;
    }
  };
  try {
    return await run();
  } catch (error) {
    if (!recover || (error as { exitCode?: number }).exitCode !== GIT_FATAL_EXIT || !lockStat(cwd)) throw failureKeepingEvidence(cwd, prior, error);
    beforeJudge?.();
    const verdict = judge(cwd, prior);
    logOutcome(verdict.outcome, phase);
    if (verdict.outcome !== 'recovered') throw failureKeepingEvidence(cwd, prior, error);
    beforeUnlink?.();
    const again = lockStat(cwd);
    if (!again || !again.isFile() || again.dev !== verdict.dev || again.ino !== verdict.ino) throw failureKeepingEvidence(cwd, prior, error);
    removeCheckoutFile(cwd, join(cwd, '.git', 'config.lock'));
    return await run();
  }
}

/** A refused or unrelated failure leaves the earlier writer's record in place for the next judgment. */
function failureKeepingEvidence(cwd: string, prior: WriterRecord | null, error: unknown): unknown {
  if (prior && lockStat(cwd)) writeRecord(cwd, prior);
  return error;
}
