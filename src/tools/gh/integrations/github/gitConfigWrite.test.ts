/**
 * #31: recorded config writers, recovery of an abandoned config lock, and the
 * fence on a lost checkout-lock connection. Real git against temporary
 * checkouts and the real PostgreSQL advisory lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { generateId } from '../../../../shared/lib/id.js';
import { execGit } from './execGit.js';
import { currentHostId, execGitConfigWrite, processStartTime } from './gitConfigWrite.js';
import { MirrorLockLostError, mirrorCheckoutLockKey, withMirrorCheckoutLock } from './mirrorCheckoutLock.js';

const hold = vi.hoisted(() => ({ root: '' }));
vi.mock('../../../../shared/config.js', async (original) => ({
  ...await original<typeof import('../../../../shared/config.js')>(),
  get GRAPHS_PATH() { return hold.root; },
}));

const ORIGINAL = 'https://github.com/acme/repo.git';
const CHANGED = 'https://github.com/acme/other.git';
const RECORD = 'hadron-config-writer.json';
let root = '';
let repo = '';
let sleepers: ChildProcess[] = [];

const origin = () => execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: repo }).toString().trim();
const lockPath = () => join(repo, '.git', 'config.lock');
const recordPath = () => join(repo, '.git', RECORD);
const inLock = <T,>(work: () => Promise<T>) => withMirrorCheckoutLock(generateId(), work);

function deadPid(): number {
  const child = spawn('true');
  const pid = child.pid!;
  execFileSync('sh', ['-c', `while kill -0 ${pid} 2>/dev/null && ! [ -z "$(ps -o stat= -p ${pid} | grep -v Z)" ]; do sleep 0.01; done`]);
  return pid;
}
async function deadProcess(): Promise<number> {
  const child = spawn('true');
  await new Promise((resolve) => child.once('close', resolve));
  return child.pid!;
}
function liveProcess(): number {
  const child = spawn('sleep', ['60']);
  sleepers.push(child);
  return child.pid!;
}
function plantRecord(over: Record<string, unknown> = {}): void {
  writeFileSync(recordPath(), JSON.stringify({
    hostId: currentHostId(), serverPid: 1, serverStartTime: null, gitChildPid: 1, gitChildStartTime: null,
    startedAt: Date.now() - 60_000, ...over,
  }));
}
function plantLock(ageMs = 0): void {
  writeFileSync(lockPath(), 'abandoned-owner-31');
  const stamp = new Date(Date.now() - ageMs);
  utimesSync(lockPath(), stamp, stamp);
}
const write = (over: Partial<Parameters<typeof execGitConfigWrite>[1]> = {}) =>
  execGitConfigWrite(['remote', 'set-url', 'origin', CHANGED], { cwd: repo, recover: true, ...over });
const logged = () => vi.mocked(console.error).mock.calls.filter(([m]) => String(m).includes('config.lock recovery'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cfg31-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  hold.root = root;
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', ORIGINAL], { cwd: repo });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const child of sleepers) child.kill('SIGKILL');
  sleepers = [];
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('abandoned config lock recovery', () => {
  it.each([0, 20_000])('recovers a lock aged %dms when both recorded writers are gone', async (age) => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock(age);
    await inLock(() => write());
    expect(origin()).toBe(CHANGED);
    expect(existsSync(lockPath())).toBe(false);
    expect(existsSync(recordPath())).toBe(false);
    expect(logged()).toHaveLength(1);
    expect(logged()[0][1]).toEqual({ phase: 'restore', class: 'CONFIG_LOCK_RECOVERY', outcome: 'recovered' });
  });

  it('counts a live pid with a different start time as gone (pid reuse)', async () => {
    const live = liveProcess();
    plantRecord({ serverPid: live, serverStartTime: '1', gitChildPid: live, gitChildStartTime: '1' });
    plantLock();
    await inLock(() => write());
    expect(origin()).toBe(CHANGED);
    expect(existsSync(lockPath())).toBe(false);
  });

  describe.each([
    ['no record', async () => {}],
    ['both writers alive', async () => { const pid = liveProcess(); plantRecord({ serverPid: pid, serverStartTime: processStartTime(pid), gitChildPid: pid, gitChildStartTime: processStartTime(pid) }); }],
    ['server alive, child gone', async () => { const pid = liveProcess(); plantRecord({ serverPid: pid, serverStartTime: processStartTime(pid), gitChildPid: await deadProcess() }); }],
    ['server gone, child alive', async () => { const pid = liveProcess(); plantRecord({ serverPid: await deadProcess(), gitChildPid: pid, gitChildStartTime: processStartTime(pid) }); }],
    ['child never recorded', async () => { plantRecord({ serverPid: await deadProcess(), gitChildPid: null }); }],
    ['other host or boot', async () => { plantRecord({ hostId: 'elsewhere/other-boot', serverPid: await deadProcess(), gitChildPid: await deadProcess() }); }],
    ['unparseable record', async () => { writeFileSync(recordPath(), '{not json'); }],
    ['record newer than the lock', async () => { plantRecord({ startedAt: Date.now() + 60_000, serverPid: await deadProcess(), gitChildPid: await deadProcess() }); }],
  ])('refuses: %s', (_name, arrange) => {
    it('leaves the lock byte for byte and the command fails', async () => {
      await arrange();
      plantLock();
      await expect(inLock(() => write())).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
      expect(readFileSync(lockPath(), 'utf8')).toBe('abandoned-owner-31');
      expect(origin()).toBe(ORIGINAL);
      expect(logged()).toHaveLength(1);
      expect(['refused_live', 'refused_foreign']).toContain((logged()[0][1] as { outcome: string }).outcome);
    });
  });

  it('refuses a lock that is a symlink, and one that is a directory', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    writeFileSync(join(root, 'target'), 'x');
    symlinkSync(join(root, 'target'), lockPath());
    await expect(inLock(() => write())).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    expect(lstatSync(lockPath()).isSymbolicLink()).toBe(true);
    unlinkSync(lockPath());
    mkdirSync(lockPath());
    await expect(inLock(() => write())).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    expect(lstatSync(lockPath()).isDirectory()).toBe(true);
  });

  it('refuses outside a held checkout lock', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    await expect(write()).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    expect(readFileSync(lockPath(), 'utf8')).toBe('abandoned-owner-31');
  });

  it('does not retry for a writer that did not ask to recover', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    await expect(inLock(() => write({ recover: false }))).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    expect(readFileSync(lockPath(), 'utf8')).toBe('abandoned-owner-31');
    expect(logged()).toHaveLength(0);
  });

  it('keeps the earlier writer\'s record after a refused or unrelated failure', async () => {
    plantRecord({ hostId: 'elsewhere/other-boot' });
    plantLock();
    await expect(inLock(() => write())).rejects.toBeDefined();
    expect(JSON.parse(readFileSync(recordPath(), 'utf8')).hostId).toBe('elsewhere/other-boot');
  });

  it('unlinks nothing when the lock was replaced after it was judged', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    await expect(inLock(() => write({
      beforeUnlink: () => { unlinkSync(lockPath()); writeFileSync(lockPath(), 'new-owner-31'); },
    }))).rejects.toMatchObject({ code: 'GIT_COMMAND_FAILED' });
    expect(readFileSync(lockPath(), 'utf8')).toBe('new-owner-31');
  });

  it('leaves a clean record trail and no residue on success', async () => {
    await inLock(() => write());
    expect(origin()).toBe(CHANGED);
    expect(existsSync(recordPath())).toBe(false);
  });

  it('records the git child while it runs', async () => {
    let seen: { gitChildPid: number | null; serverPid: number } | null = null;
    await inLock(async () => {
      const running = execGitConfigWrite(['-c', 'alias.hold=!sleep 1 && git config x.y z', 'hold'], { cwd: repo });
      await new Promise((r) => setTimeout(r, 400));
      seen = JSON.parse(readFileSync(recordPath(), 'utf8'));
      await running;
    });
    expect(seen!.serverPid).toBe(process.pid);
    expect(seen!.gitChildPid).toBeGreaterThan(0);
    expect(existsSync(recordPath())).toBe(false);
  });

  it('logs fixed metadata only', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    await inLock(() => write());
    const text = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(text).not.toContain(repo);
    expect(text).not.toContain(CHANGED);
    expect(text).not.toMatch(/\b\d{3,}\b/);
  });
});

describe('a lost checkout-lock connection', () => {
  async function terminateHolder(memoryId: string): Promise<void> {
    const admin = new Client({ connectionString: process.env.DATABASE_URL });
    await admin.connect();
    try {
      const key = mirrorCheckoutLockKey(memoryId);
      await admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted
           AND ((classid::bigint << 32) | objid::bigint) = $1::bigint`, [key]);
    } finally { await admin.end(); }
  }
  // A read of a FIFO with no writer blocks inside git itself: one child, no grandchildren.
  const blockingArgs = () => {
    const fifo = join(root, 'blocked.fifo');
    execFileSync('mkfifo', [fifo]);
    return ['config', '--file', fifo, '--get', 'x.y'];
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  it('kills and confirms the running git child, fails MIRROR_LOCK_LOST, and unlinks nothing', async () => {
    const memoryId = generateId();
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    let child = 0;
    let afterLoss: unknown = null;
    let aliveAtSettle = true;
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      try {
        await execGit(blockingArgs(), { cwd: repo, onSpawn: (pid) => { child = pid; } });
      } catch { /* killed by the fence */ }
      afterLoss = await write().catch((error) => error);
    });
    outcome.catch(() => {});
    await vi.waitFor(() => expect(child).toBeGreaterThan(0));
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    aliveAtSettle = alive(child);
    expect(aliveAtSettle).toBe(false);
    await vi.waitFor(() => expect(afterLoss).toBeInstanceOf(MirrorLockLostError));
    expect(readFileSync(lockPath(), 'utf8')).toBe('abandoned-owner-31');
    expect(origin()).toBe(ORIGINAL);
  });

  it('starts no further git child once the scope is aborted', async () => {
    const memoryId = generateId();
    let spawned = false;
    let attempt: unknown = null;
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      try { await execGit(blockingArgs(), { cwd: repo }); } catch { /* killed */ }
      attempt = await execGit(['--version'], { onSpawn: () => { spawned = true; } }).catch((error) => error);
    });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    await vi.waitFor(() => expect(attempt).toBeInstanceOf(MirrorLockLostError));
    expect(spawned).toBe(false);
  });

  it('does not alter a normal hold', async () => {
    await expect(inLock(async () => 'done')).resolves.toBe('done');
  });
});
