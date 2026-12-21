/**
 * #7469 (QSG = A, Holger 2026-12-20): the host scripts run the CLI as `amalit`, not the retired `had` + `ron`. Each
 * script's executed name is pinned here by the forms a call takes (the injectable runner `run('<bin>', [...])` and
 * `runJson(run, '<bin>', ...)`, `execFileSync('<bin>', ...)`, a config default `?? '<bin>'`, a spawned stub) and not only
 * by quoted text, and the text that tells an agent what to run is pinned too. The tests next to each script pin the
 * calls they see; this one pins the files that no test drives. It leaves alone what the server produces or ruled:
 * `[had` + `ron chat]`, the `had` + `ron_*` tools, `hrn:` URNs, the domain, `x-had` + `ron-memory-keys`, the `HAD` +
 * `RON_*` variables the server and the tests read, and the config key `hadronCli` (a stored contract with every host's
 * file, Victor's FIT item 2).
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const OLD = 'had' + 'ron';
const SCRIPTS = [
  'scripts/merge-train.mjs',
  'scripts/merge-train-operator-close-out-train.mjs',
  'scripts/merge-train-operator-reject-invalid-tasks.mjs',
  'scripts/refresh-sdl-spec-citation-snapshot.mjs',
  'scripts/check-sdl-spec-citations.mjs',
  'scripts/lib/openTaskLine.ts',
  'scripts/ticker-wake/ticker-wake.ts',
  'scripts/orca-attention-router/router.ts',
  'scripts/orca-attention-router/config.example.json',
  'scripts/orca-attention-router/README.md',
  'scripts/ticker-wake/README.md',
  'scripts/merge-train.md',
  'scripts/e2e/README.md',
];
const COMMANDS = 'team|node|coding|spec|auth|agent|secret|api|memory|session|skill|task|chat|agentic-usage|--server';
/** The old name as an executed binary: a quoted name argument, a config default, or a path ending in it. */
const EXECUTED = new RegExp(`(?:\\(\\s*|,\\s*|\\?\\?\\s*|===\\s*|\\[\\s*)['"\`]${OLD}['"\`]|/bin/${OLD}['"]`);
/** The old name as a command in text: `<old> team task mine`, `<old> --server <url> auth whoami`, `<old> api`. */
const TEXT = new RegExp(`(?<![/\\w\\[.-])${OLD}(?=\\s+(?:${COMMANDS})\\b)|\`${OLD}\`|(?<![/\\w\\[.-])${OLD} CLI`);

const read = (f: string) => readFileSync(join(ROOT, f), 'utf8').split('\n');

describe('#7469 the host scripts run and quote the CLI as amalit', () => {
  for (const file of SCRIPTS) {
    it(`${file} has no executed or quoted old binary name`, () => {
      const hits = read(file).flatMap((line, i) => (EXECUTED.test(line) || TEXT.test(line) ? [`${file}:${i + 1}: ${line.trim().slice(0, 90)}`] : []));
      expect(hits).toEqual([]);
    });
  }

  it('the router defaults the CLI to amalit and keeps the config key hadronCli', () => {
    const router = read('scripts/orca-attention-router/router.ts').join('\n');
    expect(router).toContain("hadronCli: (raw.hadronCli as string) ?? 'amalit'");
    expect(JSON.parse(readFileSync(join(ROOT, 'scripts/orca-attention-router/config.example.json'), 'utf8'))).toMatchObject({ hadronCli: expect.stringMatching(/amalit$/) });
  });

  it('covers every tracked file under scripts/, so a new script is covered when it is added (#7550 item 7)', () => {
    const files = execFileSync('git', ['ls-files', '-z', 'scripts'], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 }).toString('utf8').split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    expect(files.filter((f) => !SCRIPTS.includes(f))).toEqual([]);
  });

  it('every script runs the amalit binary: its call sites name it', () => {
    expect(read('scripts/merge-train.mjs').join('\n')).toMatch(/runJson\(run, 'amalit', \['team', 'task', 'list'/);
    expect(read('scripts/merge-train-operator-close-out-train.mjs').join('\n')).toMatch(/run\('amalit', \['team', 'task', 'mine'/);
    expect(read('scripts/merge-train-operator-reject-invalid-tasks.mjs').join('\n')).toMatch(/run\('amalit', \['team', 'task', 'hand-back'/);
    expect(read('scripts/refresh-sdl-spec-citation-snapshot.mjs').join('\n')).toMatch(/execFileSync\('amalit', \['spec'/);
  });

  it('the guard finds the forms it is meant to (positive controls)', () => {
    for (const s of [`run('${OLD}', ['team'])`, `runJson(run, '${OLD}', args)`, `execFileSync('${OLD}', [])`, `x ?? '${OLD}'`, `cmd === '${OLD}'`, `"hadronCli": "/Users/h/bin/${OLD}"`,
      // #7550 item 6: an assignment, an option, a fallback and a conditional
      `const BIN = '${OLD}'`, `{ cli: '${OLD}' }`, `x || '${OLD}'`, `c ? '${OLD}' : y`, `c ? y : '${OLD}'`, `return '${OLD}'`, `BIN="${OLD}"`, `BIN=/usr/local/bin/${OLD}`]) {
      expect(EXECUTED.test(s), s).toBe(true);
    }
    for (const s of [`${OLD} team task mine`, `${OLD} --server http://x auth whoami`, `the \`${OLD}\` CLI`, `${OLD} api reply`]) expect(TEXT.test(s), s).toBe(true);
  });

  it('the guard leaves what must stay (negative controls)', () => {
    for (const s of [`[${OLD} chat] 1 for Kit`, `${OLD}_start_session`, `hrn:app:${OLD}memory.com:x`, `hadronCli: cfg`, `x-${OLD}-memory-keys`, `Hadron team task`, `the ${OLD}-cli repository`]) {
      expect(EXECUTED.test(s) || TEXT.test(s), s).toBe(false);
    }
  });
});
