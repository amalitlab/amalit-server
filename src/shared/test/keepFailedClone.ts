/**
 * #8502 (the part both sides share; the teardown's pg work is in keepFailedCloneTeardown.ts, so a worker's setup file
 * never loads a database client): keep the worker clone a failing test file ran on, and print what it holds, so a flake such as #8408's
 * `different vector dimensions 768 and 0` can be read after the run instead of guessed at.
 *
 * Off unless `AMALIT_TEST_KEEP_FAILED_CLONE=1` (the former `HADRON_` name is read too). With it unset nothing here
 * runs: no hook is registered, no file is written, and globalSetup's teardown drops every clone of the run as before.
 *
 * How a failure reaches the teardown. The teardown runs in vitest's main process and sees no per-file result, so a
 * worker tells it through the run's graph root (graphRoot.ts, removed after the database teardown):
 * - `pool-<id>.files`: every test file that started on that pool, appended in order, so the teardown can list what
 *   ran on the clone before the failing one;
 * - `keep-failed-clone.json`: the marker `keepFailedCloneSetup.ts` writes when a test or a file fails, created
 *   exclusively (`wx`), so only the FIRST failure of the run is kept: a systemic failure cannot fill the disk.
 * Every write here is best-effort and swallows its own error: a marker that cannot be written costs the diagnosis,
 * never the run.
 *
 * Retention. A kept clone carries a database comment `amalit-keep-failed-clone until=<ISO time>` (24 hours on). The
 * orphan sweep (globalSetup `dropOrphanWorkerDbs`) skips a dead run's clone while that time is in the future, and
 * collects it after (#1091 rules otherwise unchanged). The sweep's own-name reset still drops it: a later run that
 * holds the same name (a reused pid in the same scope) would otherwise adopt it. Drop one by hand with
 * `DROP DATABASE "<name>" WITH (FORCE)` from the `postgres` database; the teardown prints the command.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRenamedEnv } from '../lib/renamedEnv.js';

/** How long the orphan sweep leaves a kept clone alone. */
export const KEEP_RETENTION_MS = 24 * 60 * 60 * 1000;

const NOTE_PREFIX = 'amalit-keep-failed-clone until=';
const MARKER_FILE = 'keep-failed-clone.json';
const STATE_FILE = 'keep-failed-clone.state.json';

export type FailureMarker = { datname: string; poolId: string; file: string };
/** What a worker read from its clone at the moment of the failure (keepFailedCloneSnapshot.ts). */
export type FailureState = { at: string; dbname: string; dims: unknown; indexSize: unknown } | { at: string; error: string };

export function keepFailedCloneEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return readRenamedEnv('TEST_KEEP_FAILED_CLONE', env)?.trim() === '1';
}

/** The database comment that marks a clone kept until `now + KEEP_RETENTION_MS`. */
export function keepComment(now: number): string {
  return `${NOTE_PREFIX}${new Date(now + KEEP_RETENTION_MS).toISOString()}`;
}

/** True while a clone's note says it is kept and its time has not come. No note, another note or a garbled one: false. */
export function isKeptUnexpired(note: string | null | undefined, now: number): boolean {
  if (typeof note !== 'string' || !note.startsWith(NOTE_PREFIX)) return false;
  const until = Date.parse(note.slice(NOTE_PREFIX.length));
  return Number.isFinite(until) && now < until;
}

const poolFile = (root: string, poolId: string) => join(root, `pool-${poolId.replace(/[^0-9]/g, '')}.files`);

/** A worker, at the start of a file: note the file on its pool. Never throws. */
export function recordPoolFile(root: string, poolId: string, file: string | undefined): void {
  try {
    if (file) appendFileSync(poolFile(root, poolId), `${file}\n`);
  } catch {
    // Diagnosis only.
  }
}

function poolLines(root: string, poolId: string): string[] {
  try {
    return readFileSync(poolFile(root, poolId), 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** The files that started on a pool before the last start of `failing`, in order. */
export function poolFilesBefore(root: string, poolId: string, failing: string): string[] {
  const lines = poolLines(root, poolId);
  const at = lines.lastIndexOf(failing);
  return at < 0 ? lines : lines.slice(0, at);
}

/** The files that started on a pool after the last start of `failing`: they kept writing to the clone, so the end-of-run state includes them. */
export function poolFilesAfter(root: string, poolId: string, failing: string): string[] {
  const lines = poolLines(root, poolId);
  const at = lines.lastIndexOf(failing);
  return at < 0 ? [] : lines.slice(at + 1);
}

/** Written by the worker that wrote the marker, right after it. Best-effort. */
export function writeFailureState(root: string, state: FailureState): void {
  try {
    writeFileSync(join(root, STATE_FILE), JSON.stringify(state), { flag: 'wx' });
  } catch {
    // Diagnosis only.
  }
}

export function readFailureState(root: string): FailureState | null {
  try {
    const s = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8')) as FailureState;
    return s && typeof s === 'object' && typeof s.at === 'string' ? s : null;
  } catch {
    return null;
  }
}

/** Write the marker if none exists yet. True when this call wrote it; false for a later failure or a write error. */
export function writeFailureMarker(root: string, marker: FailureMarker): boolean {
  try {
    writeFileSync(join(root, MARKER_FILE), JSON.stringify(marker), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function readFailureMarker(root: string): FailureMarker | null {
  try {
    const m = JSON.parse(readFileSync(join(root, MARKER_FILE), 'utf8')) as Partial<FailureMarker>;
    if (typeof m.datname !== 'string' || typeof m.poolId !== 'string' || typeof m.file !== 'string') return null;
    return { datname: m.datname, poolId: m.poolId, file: m.file };
  } catch {
    return null;
  }
}
