/**
 * #31: recorded config writers, recovery of an abandoned config lock, and the
 * fence on a lost checkout-lock connection. Real git against temporary
 * checkouts and the real PostgreSQL advisory lock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { generateId } from '../../../../shared/lib/id.js';
import { execGit } from './execGit.js';
import { currentHostId, execGitConfigWrite, processStartTime, runConfigWrite, type ConfigWriteHooks } from './gitConfigWrite.js';
import { MirrorLockLostError, mirrorCheckoutLockKey, withMirrorCheckoutLock } from './mirrorCheckoutLock.js';
import { currentMirrorLockScope, registerLockScopeChild } from './mirrorLockScope.js';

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
const write = (over: Partial<Parameters<typeof execGitConfigWrite>[1]> = {}, hooks: ConfigWriteHooks = {}) =>
  runConfigWrite(['remote', 'set-url', 'origin', CHANGED], { cwd: repo, recover: true, ...over }, hooks);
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
    await expect(inLock(() => write({}, {
      // A hard link keeps the judged lock's inode allocated, so the replacement cannot reuse it.
      beforeUnlink: () => { linkSync(lockPath(), `${lockPath()}.judged`); unlinkSync(lockPath()); writeFileSync(lockPath(), 'new-owner-31'); },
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

describe('recovery judgement and writer coverage', () => {
  it('refuses when the hold lost its lock between the failure and the judgement, leaving a dead writer\'s lock alone', async () => {
    plantRecord({ serverPid: await deadProcess(), gitChildPid: await deadProcess() });
    plantLock();
    await expect(inLock(() => write({}, { beforeJudge: () => { currentMirrorLockScope()!.aborted = true; } })))
      .rejects.toBeDefined();
    expect(readFileSync(lockPath(), 'utf8')).toBe('abandoned-owner-31');
    expect(logged()[0][1]).toMatchObject({ outcome: 'refused_foreign' });
  });

  it('every git push that sets upstream goes through the recorder', () => {
    for (const file of ['gitMirrorCheckout.ts', 'pushMemoryToGit.ts']) {
      const source = readFileSync(join(__dirname, file), 'utf8');
      expect(source).not.toMatch(/execGit\(\s*\[\s*'push',\s*'-u'/);
      expect(source).toMatch(/execGitConfigWrite\(\s*\[\s*'push',\s*'-u'/);
    }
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

  it('does not wait for a helper that keeps the output pipes open after git is killed', async () => {
    const memoryId = generateId();
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      // git runs a shell that sleeps: killing git leaves the shell holding git's pipes for the whole sleep.
      try { await execGit(['-c', 'alias.hold=!sleep 6', 'hold'], { cwd: repo }); } catch { /* killed */ }
    });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    const started = Date.now();
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('kills the helpers git started, not only git itself, when the lock is lost', async () => {
    const memoryId = generateId();
    const pidFile = join(root, 'helper.pid');
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      await execGit(['-c', `alias.hold=!echo $$ > ${pidFile}; exec sleep 20`, 'hold'], { cwd: repo });
    });
    outcome.catch(() => {});
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim()).toBeTruthy());
    const helper = Number(readFileSync(pidFile, 'utf8').trim());
    expect(alive(helper)).toBe(true);
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    await vi.waitFor(() => expect(alive(helper)).toBe(false), { timeout: 3000 });
  });

  it('a killed config writer keeps its record, so the next holder recovers its lock', async () => {
    const memoryId = generateId();
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      await execGitConfigWrite(blockingArgs(), { cwd: repo, recover: true }).catch(() => {});
    });
    outcome.catch(() => {});
    await vi.waitFor(() => expect(existsSync(recordPath()) && JSON.parse(readFileSync(recordPath(), 'utf8')).gitChildPid).toBeTruthy());
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    expect(existsSync(recordPath())).toBe(true);
    // The test process stands in for the server; the next holder runs after the server is gone.
    const kept = JSON.parse(readFileSync(recordPath(), 'utf8'));
    expect(kept.gitChildPid).toBeGreaterThan(0);
    writeFileSync(recordPath(), JSON.stringify({ ...kept, serverPid: await deadProcess() }));
    plantLock();
    await inLock(() => write());
    expect(origin()).toBe(CHANGED);
    expect(existsSync(lockPath())).toBe(false);
  });

  it('a hold whose git child was killed by the fence settles MIRROR_LOCK_LOST, not the child\'s failure', async () => {
    const memoryId = generateId();
    const outcome = withMirrorCheckoutLock(memoryId, async () => { await execGit(blockingArgs(), { cwd: repo }); });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
  });

  it('a hold that lost its lock neither drops nor rewrites the checkout\'s record', async () => {
    const memoryId = generateId();
    plantRecord({ hostId: 'elsewhere/other-boot' });
    plantLock();
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      await execGit(blockingArgs(), { cwd: repo }).catch(() => {});
      // The lock is gone and the scope aborted: a late write would replace another holder's evidence.
      await write().catch(() => {});
    });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    const before = readFileSync(recordPath(), 'utf8');
    await terminateHolder(memoryId);
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
    expect(readFileSync(recordPath(), 'utf8')).toBe(before);
  });

  it('a writer killed by its deadline with no config.lock left keeps no record', async () => {
    await inLock(() => execGitConfigWrite(['-c', 'alias.hang=!exec sleep 5', 'hang'], { cwd: repo, timeout: 600 })
      .then(() => { throw new Error('expected the deadline'); }, () => {}));
    expect(existsSync(recordPath())).toBe(false);
  });

  it('a git failure that is not a signal kill keeps no record', async () => {
    await inLock(() => execGitConfigWrite(['config', '--no-such-option'], { cwd: repo }).then(() => { throw new Error('expected a failure'); }, () => {}));
    expect(existsSync(recordPath())).toBe(false);
  });

  it('a held git is stopped when the server process exits: a process that leaves while its git runs leaves no git behind', async () => {
    // git runs in its own process group under a hold, so the signal that ends a server's group no longer reaches it: only the
    // exit handler does. A real process that starts a blocked git under a lock scope and then exits is the whole scenario.
    const fifo = join(root, 'exit.fifo');
    execFileSync('mkfifo', [fifo]);
    const dir = fileURLToPath(new URL('.', import.meta.url));
    const script = join(root, 'leave-while-held.ts');
    writeFileSync(script, [
      `import { execGit } from ${JSON.stringify(join(dir, 'execGit.ts'))};`,
      `import { newMirrorLockScope, runInMirrorLockScope } from ${JSON.stringify(join(dir, 'mirrorLockScope.ts'))};`,
      `void runInMirrorLockScope(newMirrorLockScope(), () => execGit(['config', '--file', ${JSON.stringify(fifo)}, '--get', 'x.y'], {`,
      `  cwd: ${JSON.stringify(repo)}, onSpawn: (pid) => { console.log(pid); setTimeout(() => process.exit(0), 100); },`,
      `})).catch(() => {});`,
    ].join('\n'));
    const out = execFileSync(process.execPath, ['--import', 'tsx', script], { encoding: 'utf8', timeout: 60_000 });
    const pid = Number(out.trim().split('\n').at(-1));
    expect(pid).toBeGreaterThan(1);
    try {
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 });
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* gone, as it should be */ }
    }
  });

  it('a hold whose work swallows the fence kill and returns at once still settles MIRROR_LOCK_LOST, never with the work\'s result', async () => {
    // The fence waits for every registered child to exit. A child the test controls stays "running" while the work, which saw the
    // scope abort, has already returned its result: the hold must still not settle with it.
    const stubborn = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, signalCode: null, kill: () => true }) as unknown as ChildProcess;
    const memoryId = generateId();
    let returned = false;
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      registerLockScopeChild(stubborn);
      await new Promise<void>((resolve) => { const poll = (): void => { if (currentMirrorLockScope()!.aborted) resolve(); else setTimeout(poll, 5); }; poll(); });
      returned = true;
      return 'work-result';
    });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await terminateHolder(memoryId);
    await vi.waitFor(() => expect(returned).toBe(true));
    stubborn.emit('exit');
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
  });

  describe('the streaming path (a local output consumer)', () => {
    // A group leader has its own pid as its process group; read it from /proc while the child runs.
    const groupOf = (pid: number): number => {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    };

    it('reports its pid to the spawn callback, and leads its own group under a hold but not outside one', async () => {
      const held: Array<{ pid: number; group: number }> = [];
      const free: Array<{ pid: number; group: number }> = [];
      const note = (into: typeof held) => (pid: number) => { into.push({ pid, group: groupOf(pid) }); };
      await inLock(() => execGit(['--version'], { cwd: repo, onStdout: () => {}, onSpawn: note(held) }));
      await execGit(['--version'], { cwd: repo, onStdout: () => {}, onSpawn: note(free) });
      expect(held).toHaveLength(1);
      expect(held[0]!.group).toBe(held[0]!.pid);
      expect(free).toHaveLength(1);
      expect(free[0]!.group).not.toBe(free[0]!.pid);
    });

    it('is registered with the hold: a lost lock kills it, waits for it, and settles MIRROR_LOCK_LOST', async () => {
      const memoryId = generateId();
      let child = 0;
      const outcome = withMirrorCheckoutLock(memoryId, async () => {
        await execGit(blockingArgs(), { cwd: repo, onStdout: () => {}, onSpawn: (pid) => { child = pid; } });
      });
      outcome.catch(() => {});
      await vi.waitFor(() => expect(child).toBeGreaterThan(0));
      expect(alive(child)).toBe(true);
      await terminateHolder(memoryId);
      await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
      expect(alive(child)).toBe(false);
    });

    it('starts no further child once the hold is aborted', async () => {
      const memoryId = generateId();
      let attempt: unknown = null;
      let started = false;
      const outcome = withMirrorCheckoutLock(memoryId, async () => {
        await execGit(blockingArgs(), { cwd: repo }).catch(() => undefined);
        attempt = await execGit(['--version'], { onStdout: () => {}, onSpawn: () => { started = true; } }).catch((error) => error);
      });
      outcome.catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      await terminateHolder(memoryId);
      await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
      await vi.waitFor(() => expect(attempt).toBeInstanceOf(MirrorLockLostError));
      expect(started).toBe(false);
    });
  });

  it('a kept record refuses a config.lock that is not the one its writer left', async () => {
    await inLock(() => execGitConfigWrite(['-c', 'alias.hang=!touch .git/config.lock; exec sleep 5', 'hang'], { cwd: repo, recover: true, timeout: 800 })
      .then(() => { throw new Error('expected the deadline'); }, () => {}));
    const kept = JSON.parse(readFileSync(recordPath(), 'utf8'));
    expect(kept.lockIno).toBeGreaterThan(0);
    writeFileSync(recordPath(), JSON.stringify({ ...kept, serverPid: await deadProcess() }));
    // Keep the old lock's inode allocated (a hard link), so the replacement cannot reuse it.
    linkSync(lockPath(), `${lockPath()}.old`);
    rmSync(lockPath());
    writeFileSync(lockPath(), 'someone else');
    await expect(inLock(() => write())).rejects.toBeDefined();
    expect(existsSync(lockPath())).toBe(true);
  });

  it('a writer killed by its own deadline leaves its record, and the next holder recovers the lock it left', async () => {
    await inLock(() => execGitConfigWrite(['-c', 'alias.hang=!touch .git/config.lock; exec sleep 5', 'hang'], { cwd: repo, recover: true, timeout: 800 })
      .then(() => { throw new Error('expected the deadline'); }, () => {}));
    expect(existsSync(lockPath())).toBe(true);
    const kept = JSON.parse(readFileSync(recordPath(), 'utf8'));
    writeFileSync(recordPath(), JSON.stringify({ ...kept, serverPid: await deadProcess() }));
    await inLock(() => write());
    expect(origin()).toBe(CHANGED);
    expect(existsSync(lockPath())).toBe(false);
  });

  it('a hold that lost its lock never settles with the work\'s own result', async () => {
    const memoryId = generateId();
    let finish!: () => void;
    const outcome = withMirrorCheckoutLock(memoryId, async () => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return 'finished-after-loss';
    });
    outcome.catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    await terminateHolder(memoryId);
    await new Promise((r) => setTimeout(r, 300));
    finish();
    await expect(outcome).rejects.toBeInstanceOf(MirrorLockLostError);
  });

  it('does not alter a normal hold', async () => {
    await expect(inLock(async () => 'done')).resolves.toBe('done');
  });
});
