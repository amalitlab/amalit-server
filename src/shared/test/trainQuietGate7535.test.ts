/**
 * #7535: the train-quiet gate's follow-ups to #7502 (`trainQuietGate.ts`, called from `globalSetup.ts`):
 * 1. the refusal is one line on screen, not vitest's "No test files found" framing and a stack;
 * 2. `globalSetup.ts` calls the gate, after the host test hold and before anything is provisioned;
 * 3. the ancestor walk reaches an owner two or more steps up (the train's vitest is the grandchild of the hold owner:
 *    `run-suite.sh` -> `pnpm` -> `vitest`).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANCESTOR_STEPS, ancestorPids, exitIfTrainQuietHold, liveTrainQuietHold } from './trainQuietGate.js';

let dir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tq7535-'));
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const REFUSAL = 'train-quiet: merge train train7535 holds orca1 quiet; vitest not run. Re-run after its RESULT post.';
const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

/** A live process that is not an ancestor of this one. */
function liveStranger(): number {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

describe('#7535 the refusal is one line on screen', () => {
  /**
   * #8491: this used to spawn a nested `vitest run`, whose cold start (config, globalSetup, worker pool) overran its
   * 120 s timeout under a loaded run. The gate is now run as a real child process through the same entry point
   * `globalSetup` calls, `exitIfTrainQuietHold()`, with nothing from vitest around it. That is the part that decides
   * what is printed and the exit code; vitest's own "No test files found" framing only ever came from a throw, which
   * the next test pins by reading `globalSetup.ts` (the call, not a throw).
   */
  const runGate = (gateModule: string) => {
    const script = join(dir, 'gate.mts');
    writeFileSync(script, `import { exitIfTrainQuietHold } from ${JSON.stringify(gateModule)};\nexitIfTrainQuietHold();\nprocess.stdout.write('GATE-PASSED\\n');\n`);
    return spawnSync(process.execPath, ['--import', 'tsx', script], {
      encoding: 'utf8',
      timeout: 60_000,
      cwd: process.cwd(),
      env: { ...process.env, TRAIN_QUIET_DIR: dir, TRAIN_QUIET_OVERRIDE: undefined, FORCE_COLOR: '0' },
    });
  };
  const gatePath = fileURLToPath(new URL('./trainQuietGate.ts', import.meta.url));

  it('a run under a live hold prints the refusal once, with no missing-file framing and no stack, and exits 1', () => {
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 'train7535', pid: liveStranger(), since: '2026-12-20T17:00:00Z' }));
    const run = runGate(gatePath);
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    const output = strip(`${run.stdout}${run.stderr}`);
    expect(output.split(REFUSAL)).toHaveLength(2); // exactly once
    expect(output).not.toMatch(/GATE-PASSED/); // the process stopped at the gate
    expect(output).not.toMatch(/No test files found/);
    expect(output).not.toMatch(/Unhandled Error/);
    expect(output).not.toMatch(/^\s*(at |❯)/m); // no stack
    expect(output).not.toMatch(/filter:|include:|exclude:/);
  }, 90_000);

  it('with no hold the same child runs past the gate (the refusal above is the hold, not the harness)', () => {
    const run = runGate(gatePath);
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(0);
    expect(strip(run.stdout)).toContain('GATE-PASSED');
    expect(strip(run.stderr)).not.toContain('train-quiet:');
  }, 90_000);
});

describe('#7535 globalSetup calls the gate', () => {
  const source = readFileSync(new URL('./globalSetup.ts', import.meta.url), 'utf8');
  const at = (needle: RegExp) => {
    const m = needle.exec(source);
    expect(m, `globalSetup.ts must contain ${needle}`).not.toBeNull();
    return m!.index;
  };

  it('calls the gate after the host test hold and before anything is provisioned', () => {
    const hold = at(/await waitForTestHold\(\);/);
    const gate = at(/^\s*exitIfTrainQuietHold\(\);/m);
    const firstWork = at(/^\s*assertGeneratedPrismaClient\(\);/m);
    expect(hold).toBeLessThan(gate);
    expect(gate).toBeLessThan(firstWork);
  });
});

describe('#7535 the ancestor walk is deeper than one parent', () => {
  /**
   * A chain of three shells: the owner (the pid `spawn` returns) runs the middle one, which runs the inner one, which
   * records its pid and becomes a `sleep`. The `; :` after each child keeps the shell from exec-ing it away.
   */
  async function chain(): Promise<{ owner: number; deepest: number }> {
    const pidFile = join(dir, 'deepest.pid');
    writeFileSync(join(dir, 'inner.sh'), 'echo $$ > "$1"\nexec sleep 60\n');
    writeFileSync(join(dir, 'middle.sh'), `sh "${dir}/inner.sh" "$1"; :\n`);
    writeFileSync(join(dir, 'outer.sh'), `sh "${dir}/middle.sh" "$1"; :\n`);
    const child = spawn('sh', [join(dir, 'outer.sh'), pidFile], { stdio: 'ignore' });
    children.push(child);
    for (let i = 0; i < 200 && !existsSync(pidFile); i += 1) await new Promise(resolve => setTimeout(resolve, 25));
    expect(existsSync(pidFile), 'the inner shell must record its pid').toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    return { owner: child.pid!, deepest: Number(readFileSync(pidFile, 'utf8').trim()) };
  }

  it('reaches an owner two steps up, and a hold of that owner does not gate the grandchild', async () => {
    const { owner, deepest } = await chain();
    const parent = Number(readFileSync(`/proc/${deepest}/stat`, 'utf8').split(')').pop()!.trim().split(/\s+/)[1]);
    expect(parent).not.toBe(owner); // CONTROL: the owner is not the direct parent, so one step cannot reach it
    expect(ancestorPids(deepest).has(owner)).toBe(true);
    const nowS = Math.floor(Date.now() / 1000);
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 'train7535', pid: owner, since: '2026-12-20T17:00:00Z', expires: nowS + 600 }));
    const env = { TRAIN_QUIET_DIR: dir };
    expect(liveTrainQuietHold({ env, pid: deepest })).toBeNull();
    // The same hold seen from a process that is not under the owner refuses, so it is the ancestry that exempts.
    expect(liveTrainQuietHold({ env, pid: process.pid })).toEqual({ train: 'train7535' });
  });

  it('follows more than one parent link by default', () => {
    expect(ANCESTOR_STEPS).toBeGreaterThanOrEqual(3);
  });
});

describe('#7535 exitIfTrainQuietHold', () => {
  const run = (env: Record<string, string | undefined> = {}) => {
    const written: string[] = [];
    const codes: number[] = [];
    const exit = ((code: number) => { codes.push(code); }) as (code: number) => never;
    exitIfTrainQuietHold({ env: { TRAIN_QUIET_DIR: dir, ...env }, warn: () => {}, write: t => written.push(t), exit });
    return { written, codes };
  };

  it('a live hold writes the one-line refusal and exits 1', () => {
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 'train7535', pid: liveStranger(), since: '2026-12-20T17:00:00Z' }));
    expect(run()).toEqual({ written: [`${REFUSAL}\n`], codes: [1] });
  });

  it('no hold, an exempt run or a malformed file writes nothing and does not exit', () => {
    expect(run()).toEqual({ written: [], codes: [] });
    writeFileSync(join(dir, 'hold.json'), JSON.stringify({ train: 'train7535', pid: liveStranger() }));
    expect(run({ TRAIN_QUIET_OVERRIDE: '1' })).toEqual({ written: [], codes: [] });
    writeFileSync(join(dir, 'hold.json'), '{"train": ');
    expect(run()).toEqual({ written: [], codes: [] });
  });
});
