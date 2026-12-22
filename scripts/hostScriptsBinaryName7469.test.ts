/**
 * #7469 (QSG = A, Holger 2026-12-20): the host scripts run the CLI as `amalit`, not the retired `had` + `ron`. Each
 * script's executed name is pinned here by the forms a call takes (the injectable runner `run('<bin>', [...])` and
 * `runJson(run, '<bin>', ...)`, `execFileSync('<bin>', ...)`, a config default `?? '<bin>'`, a spawned stub) and not only
 * by quoted text, and the text that tells an agent what to run is pinned too. The tests next to each script pin the
 * calls they see; this one reads every tracked text file under scripts/, so it also holds the files that no test drives. It leaves alone what the server produces or ruled:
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
const BINARY = /\.(png|jpe?g|gif|ico|webp|pdf|woff2?|ttf|zip|t?gz|db)$/i;
/** Every tracked text file under scripts/, tests included: a new script is covered from its first commit (#7550). */
const SCRIPTS = execFileSync('git', ['ls-files', '-z', 'scripts'], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 })
  .toString('utf8').split('\0').filter((f) => f && !BINARY.test(f));
/** The files with a line that must keep the old name, how many such lines, and why. A line more or less fails. */
const DATABASE = 'the name of a database, not of the CLI';
const ALLOWED: Record<string, { lines: number; why: string }> = {
  'scripts/db/keep-organizations.test.ts': { lines: 2, why: DATABASE },
  'scripts/dev-from-prod-snapshot.sh': { lines: 1, why: DATABASE },
  'scripts/dev-setup.sh': { lines: 1, why: DATABASE },
  'scripts/download-remote-db.sh': { lines: 1, why: DATABASE },
  'scripts/ops/restore-with-rebase.test.ts': { lines: 4, why: DATABASE },
  'scripts/restore-db-from-remote.sh': { lines: 1, why: DATABASE },
  'scripts/orca-attention-router/testdata/screen-verdicts.json': { lines: 2, why: 'a verbatim terminal capture used as a test input, never edited' },
  'scripts/rename/rename-to-amalit.mjs': { lines: 1, why: 'explains which names the rename keeps' },
  'scripts/sdl-spec-citations-snapshot.txt': { lines: 2, why: 'a generated header; the script writes the new name, so remove this entry with the next refresh' },
};
const COMMANDS = 'team|node|coding|spec|auth|agent|secret|api|memory|session|skill|task|chat|agentic-usage|--server';
/** The old name as an executed binary: a quoted name as an argument, a value, a default or an alternative, or a path ending in it. */
const EXECUTED = new RegExp(`(?:[(,[=:?]|\\|\\||\\breturn\\b)\\s*['"\`]${OLD}['"\`]|/bin/${OLD}(?![\\w-])`);
/** The old name as a command in text: `<old> team task mine`, `<old> --server <url> auth whoami`, `<old> api`. */
const TEXT = new RegExp(`(?<![/\\w\\[.-])${OLD}(?=\\s+(?:${COMMANDS})\\b)|\`${OLD}\`|(?<![/\\w\\[.-])${OLD} CLI`);

const read = (f: string) => readFileSync(join(ROOT, f), 'utf8').split('\n');
/** The 1-based numbers of the lines of `text` that run or quote the old binary name. */
const hitLines = (text: string): number[] => text.split('\n').flatMap((line, i) => (EXECUTED.test(line) || TEXT.test(line) ? [i + 1] : []));

describe('#7469 the host scripts run and quote the CLI as amalit', () => {
  it('no file under scripts/ has an executed or quoted old binary name, apart from the allowed lines', () => {
    const problems = SCRIPTS.flatMap((file) => {
      const lines = read(file);
      const hits = hitLines(lines.join('\n')).map((n) => `${file}:${n}: ${lines[n - 1].trim().slice(0, 90)}`);
      const allowed = ALLOWED[file]?.lines ?? 0;
      return hits.length === allowed ? [] : [`${file}: ${hits.length} lines, allowed ${allowed}`, ...hits];
    });
    expect(problems).toEqual([]);
    expect(Object.keys(ALLOWED).filter((f) => !SCRIPTS.includes(f))).toEqual([]);
  });

  it('the router defaults the CLI to amalit and keeps the config key hadronCli', () => {
    const router = read('scripts/orca-attention-router/router.ts').join('\n');
    expect(router).toContain("hadronCli: (raw.hadronCli as string) ?? 'amalit'");
    expect(JSON.parse(readFileSync(join(ROOT, 'scripts/orca-attention-router/config.example.json'), 'utf8'))).toMatchObject({ hadronCli: '/usr/local/bin/amalit' });
  });

  it('covers scripts/ as a whole, so a new script is covered when it is added (#7550 item 7)', () => {
    expect(SCRIPTS.length).toBeGreaterThan(300);
    for (const f of ['scripts/merge-train.mjs', 'scripts/worker-shed-reminder/worker-shed-reminder.mjs', 'scripts/e2e/stack.sh', 'scripts/skilldoc-fixtures/genfix.go']) expect(SCRIPTS, f).toContain(f);
  });

  it('every call that runs a command of the CLI names amalit, not only the first one in a file (#7550 item 8)', () => {
    // Any runner or wrapper with a literal binary name: run('x', ['verb', ...]), tryJson('x', ['verb', ...]), runJson(run, 'x', args).
    const CALL = /\b\w+\((?:run, )?'([\w./-]+)', (?:\['([^']+)'|(?<=\(run, '[^']+', )args\b)/g;
    for (const file of ['scripts/merge-train.mjs', 'scripts/merge-train-operator-close-out-train.mjs', 'scripts/merge-train-operator-reject-invalid-tasks.mjs', 'scripts/refresh-sdl-spec-citation-snapshot.mjs']) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      const calls = [...text.matchAll(CALL)];
      expect(calls.filter(([, bin]) => !['amalit', 'gh', 'git'].includes(bin)).map((m) => m[0]), file).toEqual([]);
      expect(calls.filter(([, bin, verb]) => ['team', 'spec'].includes(verb) && bin !== 'amalit').map((m) => m[0]), file).toEqual([]);
      // The pattern sees every call: as many as the name stands as an argument with another one after it.
      const seen = calls.filter(([, bin]) => bin === 'amalit').length;
      expect(seen, file).toBeGreaterThan(0);
      expect(seen, file).toBe(text.match(/[(,]\s*'amalit',/g)?.length);
    }
  });

  it('the guard finds the forms it is meant to (positive controls)', () => {
    for (const s of [`run('${OLD}', ['team'])`, `runJson(run, '${OLD}', args)`, `execFileSync('${OLD}', [])`, `x ?? '${OLD}'`, `cmd === '${OLD}'`, `"hadronCli": "/Users/h/bin/${OLD}"`,
      // #7550 item 6: an assignment, an option, a fallback and a conditional
      `const BIN = '${OLD}'`, `{ cli: '${OLD}' }`, `x || '${OLD}'`, `c ? '${OLD}' : y`, `c ? y : '${OLD}'`, `return '${OLD}'`, `BIN="${OLD}"`, `BIN=/usr/local/bin/${OLD}`]) {
      expect(EXECUTED.test(s), s).toBe(true);
    }
    for (const s of [`${OLD} team task mine`, `${OLD} --server http://x auth whoami`, `the \`${OLD}\` CLI`, `${OLD} api reply`]) expect(TEXT.test(s), s).toBe(true);
  });

  it('the scan finds a call whose binary name stands on a line of its own (#7844 F4)', () => {
    expect(hitLines(`run(\n  '${OLD}',\n  ['team', 'task', 'mine'],\n)`)).toEqual([2]);
    expect(hitLines(`execFileSync(\n  "${OLD}", args)`)).toEqual([2]);
    expect(hitLines(`const cli =\n  '${OLD}';`)).toEqual([2]);
    expect(hitLines(`a sentence that ends\n  '${OLD}' in quotes`)).toEqual([]); // no opener in front of it: a quoted name alone is not a call
  });

  it('the guard leaves what must stay (negative controls)', () => {
    for (const s of [`[${OLD} chat] 1 for Kit`, `${OLD}_start_session`, `hrn:app:${OLD}memory.com:x`, `hadronCli: cfg`, `x-${OLD}-memory-keys`, `Hadron team task`, `the ${OLD}-cli repository`]) {
      expect(EXECUTED.test(s) || TEXT.test(s), s).toBe(false);
    }
  });
});
