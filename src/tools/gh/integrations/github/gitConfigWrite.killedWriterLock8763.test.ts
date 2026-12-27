/**
 * #8763: a config.lock stat'ed after a kill may not be the killed writer's.
 *
 * A killed config writer keeps its record with the identity (device, inode) of the config.lock it saw after the kill,
 * and the next holder unlinks that lock once both recorded processes are gone. So the lock seen after the kill must be
 * one the killed writer's processes made, and they must all be gone. Real git under a lock scope (no database).
 *
 * Reproduced, and fixed: a config.lock already there when the writer started (its mtime no older than the writer's
 * start) was claimed after the kill as the writer's own, though git never made it, and the next holder unlinked it.
 *
 * Not reproducible on main, pinned as evidence: a helper of git that holds a config.lock outliving the kill. Every kill
 * that leads to a claim reaches the whole group: the fence (and a hold that lost its lock writes no record at all), and
 * the deadline, which every timed config writer (the restore sites) runs under a hold, where it already stopped the
 * group. The output-limit kill, which stopped git alone before #8760, fails without a signal and so claims nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGitConfigWrite, runConfigWrite } from './gitConfigWrite.js';
import { newMirrorLockScope, runInMirrorLockScope } from './mirrorLockScope.js';

const hold = vi.hoisted(() => ({ root: '' }));
vi.mock('../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return hold.root; },
}));

const ORIGINAL = 'https://github.com/acme/repo.git';
const CHANGED = 'https://github.com/acme/other.git';
let root = '';
let repo = '';
let strays: number[] = [];

const lockPath = () => join(repo, '.git', 'config.lock');
const recordPath = () => join(repo, '.git', 'hadron-config-writer.json');
const helperPidFile = () => join(root, 'helper.pid');
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const held = <T,>(work: () => Promise<T>): Promise<T> => runInMirrorLockScope(newMirrorLockScope(), work);
const origin = () => execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: repo }).toString().trim();
async function deadProcess(): Promise<number> {
  const child = spawn('true');
  await new Promise((resolve) => child.once('close', resolve));
  return child.pid!;
}
/** The next holder, after this server is gone: the kept record's server pid is replaced by a dead one (as gitConfigWrite.test.ts does). */
async function nextHolderAfterRestart(): Promise<void> {
  if (existsSync(recordPath())) {
    const kept = JSON.parse(readFileSync(recordPath(), 'utf8'));
    writeFileSync(recordPath(), JSON.stringify({ ...kept, serverPid: await deadProcess() }));
  }
  await held(() => runConfigWrite(['remote', 'set-url', 'origin', CHANGED], { cwd: repo, recover: true }, {})).catch(() => {});
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cfg8763-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  hold.root = root;
  strays = [];
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGINAL], { cwd: repo });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (existsSync(helperPidFile())) strays.push(Number(readFileSync(helperPidFile(), 'utf8')));
  for (const pid of strays) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('#8763 the lock a killed writer claims is one its own, now dead, processes made', () => {
  // The alias's background shell stands in for a helper of git that writes the config: it holds config.lock and would
  // live on; it does not hold git's pipes.
  const lockingHelper = () => `sh -c 'echo $$ > ${helperPidFile()}; touch .git/config.lock; exec sleep 20' </dev/null >/dev/null 2>&1 &`;

  it('evidence: a deadline kill under a hold stops a helper holding a config.lock, so the lock the record claims has no live maker', async () => {
    await held(() => execGitConfigWrite(['-c', `alias.hang=!${lockingHelper()} exec sleep 5`, 'hang'], { cwd: repo, recover: true, timeout: 800 }))
      .then(() => { throw new Error('expected the deadline'); }, () => {});
    const kept = JSON.parse(readFileSync(recordPath(), 'utf8'));
    expect(kept.lockIno, 'the killed writer claims the lock its group left').toBe(Number(lstatSync(lockPath()).ino));
    const helperPid = Number(readFileSync(helperPidFile(), 'utf8'));
    await vi.waitFor(() => expect(alive(helperPid), 'the record claims a config.lock whose maker is still running').toBe(false), { timeout: 2_000 });
  }, 20_000);

  it('evidence: an output-limit kill claims no lock at all (it fails without a signal)', async () => {
    await held(() => execGitConfigWrite(['-c', `alias.flood=!${lockingHelper()} sleep 0.3; head -c 1200000 /dev/zero`, 'flood'], { cwd: repo, recover: true }))
      .then(() => { throw new Error('expected the output limit'); }, () => {});
    expect(existsSync(lockPath())).toBe(true);
    expect(existsSync(recordPath())).toBe(false);
  }, 20_000);

  it.each([
    // The judge's mtime lower bound refuses an older lock; these two mtimes pass it, so only the identity check refuses.
    ['made within the mtime tick before the writer started', 0],
    ['whose mtime was set later than the writer\'s start', -5_000],
  ])('a config.lock that was there before the writer started (%s) is not claimed after the kill, and the next holder leaves it', async (_name, ageMs) => {
    // A lock with no record: whoever left it is unknown, so no holder may ever unlink it.
    writeFileSync(lockPath(), 'not-this-writers-8763');
    const stamp = new Date(Date.now() - ageMs);
    utimesSync(lockPath(), stamp, stamp);
    await held(() => execGitConfigWrite(['-c', 'alias.hang=!exec sleep 5', 'hang'], { cwd: repo, recover: true, timeout: 600 }))
      .then(() => { throw new Error('expected the deadline'); }, () => {});
    const claimed = existsSync(recordPath()) ? JSON.parse(readFileSync(recordPath(), 'utf8')).lockIno : undefined;
    expect(claimed, 'the killed writer claimed a config.lock that was there before it started').toBeUndefined();
    await nextHolderAfterRestart();
    expect(readFileSync(lockPath(), 'utf8')).toBe('not-this-writers-8763');
    expect(origin()).toBe(ORIGINAL);
  }, 20_000);

  it('a lock the killed writer did leave is still claimed and recovered (control)', async () => {
    await held(() => execGitConfigWrite(['-c', 'alias.hang=!touch .git/config.lock; exec sleep 5', 'hang'], { cwd: repo, recover: true, timeout: 800 }))
      .then(() => { throw new Error('expected the deadline'); }, () => {});
    expect(JSON.parse(readFileSync(recordPath(), 'utf8')).lockIno).toBe(Number(lstatSync(lockPath()).ino));
    await nextHolderAfterRestart();
    expect(existsSync(lockPath())).toBe(false);
    expect(origin()).toBe(CHANGED);
  }, 20_000);
});
