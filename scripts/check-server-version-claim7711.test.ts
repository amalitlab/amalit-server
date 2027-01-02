/**
 * #7711, reworked by #8581 — the server-version checks, now that HADRON_SERVER_VERSION is derived from note files.
 *
 * The decision (`evaluate`), the git read (`checkBetween` / `run`), the mapping script and the runtime count are run here on
 * REAL throwaway git repositories (no GitHub, no network): two PRs adding notes merge in either order without a conflict,
 * the mapping's last number equals the runtime count, and each rule fails for what it names.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LAST_HAND_SET_MINOR as TS_LAST, NOTES_README_NAME_FOR_TEST } from './serverVersionTestSupport.js';
import { evaluate, checkBetween, commitsOf, run, gitIn, stripComments, fileAt, VERSION_IN_TEXT, NOTES_DIR, VERSION_FILE, LAST_HAND_SET_MINOR, NOTE_FILE, versionForCount } from './check-server-version-claim.mjs';
import { mapFromLog, mappingAt, NOTES_DIR as MAP_DIR, LAST_HAND_SET_MINOR as MAP_LAST } from './server-version-map.mjs';

const scratch: string[] = [];
afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });

const DERIVED = "import { loadServerVersion } from './versionNotes.js';\nexport const HADRON_SERVER_VERSION = loadServerVersion();\n";
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'vclaim8581-'));
  scratch.push(dir);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const put = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  const commit = (msg: string) => { git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };
  put(VERSION_FILE, DERIVED);
  put(`${NOTES_DIR}/README.md`, 'r');
  put(`${NOTES_DIR}/100.md`, 'the first note');
  commit('base');
  return { dir, git, put, commit, gitFn: gitIn(dir) };
}

describe('the constants agree across the runtime module, the check and the mapping', () => {
  it('142 and the note-file shape are the same everywhere', () => {
    expect(TS_LAST).toBe(142);
    expect(LAST_HAND_SET_MINOR).toBe(142);
    expect(MAP_LAST).toBe(142);
    expect(MAP_DIR).toBe(NOTES_DIR);
    expect(NOTES_DIR).toBe('src/composition/mcp/version-notes');
    expect(NOTES_README_NAME_FOR_TEST).toBe('README.md');
    expect(NOTE_FILE.test('8586.md')).toBe(true);
    expect(NOTE_FILE.test('feature.md')).toBe(false);
    expect(versionForCount(1)).toBe('0.143.0');
  });
});

describe('evaluate (the rules, with no I/O)', () => {
  const ok = (r: { ok: boolean; lines: string[] }) => { expect(r.lines.join('\n')).toMatch(/in order/); expect(r.ok).toBe(true); };
  it('no change to the notes passes and stays', () => ok(evaluate({ base: ['1.md', 'README.md'], head: ['1.md', 'README.md'], headVersionFile: DERIVED })));
  it('an added note passes and moves the number', () => {
    const r = evaluate({ base: ['1.md'], head: ['1.md', '2.md'], headVersionFile: DERIVED, addedNoteTexts: { '2.md': 'text' } });
    ok(r);
    expect(r.lines[0]).toMatch(/0\.143\.0 to 0\.144\.0/);
  });
  it('a deleted note fails', () => {
    const r = evaluate({ base: ['1.md', '2.md'], head: ['1.md'], headVersionFile: DERIVED });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/2\.md is gone.*never deleted or renamed/);
    expect(r.lines.join('\n')).toMatch(/never goes down/);
  });
  it('a renamed note fails (the old name is gone) even though the count is unchanged', () => {
    const r = evaluate({ base: ['1.md', '2.md'], head: ['1.md', '3.md'], headVersionFile: DERIVED });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/2\.md is gone/);
  });
  it('a stray file in the directory fails', () => {
    const r = evaluate({ base: ['1.md'], head: ['1.md', 'notes.txt'], headVersionFile: DERIVED });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/notes\.txt is not a note/);
  });
  it('a hand-set literal fails', () => {
    for (const lit of ["export const HADRON_SERVER_VERSION = '0.150.0';", 'export const HADRON_SERVER_VERSION="0.150.0";']) {
      const r = evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: `// x\n${lit}\n` });
      expect(r.ok, lit).toBe(false);
      expect(r.lines.join('\n')).toMatch(/derived from the notes/);
    }
  });
  it('every other way to declare or export the name fails (typed, as const, a second declaration, export-as)', () => {
    for (const bad of [
      "export const HADRON_SERVER_VERSION: string = '0.150.0';",
      "export const HADRON_SERVER_VERSION = '0.150.0' as const;",
      "const HADRON_SERVER_VERSION = loadServerVersion();\nexport { HADRON_SERVER_VERSION as HADRON_SERVER_VERSION };",
      `${DERIVED}export const HADRON_SERVER_VERSION = '0.150.0';`,
      'export const SOMETHING_ELSE = 1;', // the derived declaration is gone altogether
    ]) expect(evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: bad }).ok, bad).toBe(false);
  });
  it('a block comment holding the loader line, or a re-export, does not satisfy the rule (#8586 F3)', () => {
    for (const bad of [
      "/* export const HADRON_SERVER_VERSION = loadServerVersion(); */\nexport const HADRON_SERVER_VERSION = '0.150.0';",
      "import { loadServerVersion } from './versionNotes.js';\nexport const HADRON_SERVER_VERSION = loadServerVersion();\nexport { HADRON_SERVER_VERSION } from './elsewhere.js';",
      "import { loadServerVersion } from './elsewhere.js';\nexport const HADRON_SERVER_VERSION = loadServerVersion();",
      "export * from './elsewhere.js';\n" + DERIVED,
    ]) expect(evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: bad }).ok, bad).toBe(false);
  });
  it('comments are stripped from the head file: a block comment holding the loader line and no real declaration is refused (LOCAL F1)', () => {
    const onlyInComment = "import { loadServerVersion } from './versionNotes.js';\n/*\nexport const HADRON_SERVER_VERSION = loadServerVersion();\n*/\n";
    const r = evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: onlyInComment });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/must import loadServerVersion/);
  });
  it('comments are stripped from the base file too: a hand-set line inside a block comment is not a base number (LOCAL F1)', () => {
    const commented = "/*\nexport const HADRON_SERVER_VERSION = '0.150.0';\n*/\n";
    expect(evaluate({ base: [], head: ['1.md'], headVersionFile: DERIVED, baseVersionFile: commented }).ok).toBe(true);
    expect(evaluate({ base: [], head: ['1.md'], headVersionFile: DERIVED, baseVersionFile: commented.replace('/*\n', '').replace('*/\n', '') }).ok).toBe(false);
  });
  it('a v-prefixed version in an added note is read too (#8586 F2); a longer dotted number is not a version', () => {
    const run1 = (text: string) => evaluate({ base: ['1.md'], head: ['1.md', '2.md'], headVersionFile: DERIVED, addedNoteTexts: { '2.md': text } });
    expect(run1('ships in v0.143.0').ok).toBe(false);
    expect(run1('pinned 10.143.0 and 0.143.0.1').ok).toBe(true);
  });
  it('a base that still holds a hand-set number: the derived one must be above it (#8586 F4)', () => {
    const hand = "export const HADRON_SERVER_VERSION = '0.145.0';\n";
    expect(evaluate({ base: [], head: ['1.md'], headVersionFile: DERIVED, baseVersionFile: hand }).ok).toBe(false);
    expect(evaluate({ base: [], head: ['1.md'], headVersionFile: DERIVED, baseVersionFile: "export const HADRON_SERVER_VERSION = '0.137.0';\n" }).ok).toBe(true);
  });
  it('on a PR the added note is exactly <pr number>.md (#8586 F5)', () => {
    const ev = (head: string[], prNumber: number | null) => evaluate({ base: ['1.md'], head: ['1.md', ...head], headVersionFile: DERIVED, prNumber });
    expect(ev(['44.md'], 44).ok).toBe(true);
    expect(ev([], 44).ok).toBe(true);
    expect(ev(['999.md'], 44).ok).toBe(false);
    expect(ev(['44.md', '45.md', '46.md'], 44).ok).toBe(false);
    expect(ev(['999.md'], null).ok).toBe(true); // a merge group keeps the other rules only
  });
  it('a `//` line holding `/*` does not open a block comment that swallows the declaration (#8593)', () => {
    const file = "// the notes live in src/*/version-notes\n" + DERIVED + "/** a later block comment */\nexport const OTHER = 1;\n";
    expect(evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: file }).ok).toBe(true);
    // The same file under the old two-pass strip (block comments first) loses the declaration: the test is red on that order.
    const twoPass = file.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(twoPass).not.toContain('loadServerVersion();');
  });
  it('stripComments reads once, in order: a quote in a comment opens no string, `//` in a string stays, a trailing comment goes (#8593)', () => {
    expect(stripComments("// it's\nconst a = 1;\n")).toBe('\nconst a = 1;\n');
    expect(stripComments("const u = 'http://x//y'; // c\n")).toBe("const u = 'http://x//y';\n");
    expect(stripComments('const t = `a /* b */ c`;\n')).toBe('const t = `a /* b */ c`;\n');
    expect(stripComments('a /* x\ny */ b\nc')).toBe('a\n b\nc');
    expect(stripComments('x /* never closed\nexport const H = 1;')).toBe('x\n');
    expect(stripComments(null)).toBe('');
    expect(evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: DERIVED.replace('loadServerVersion();', 'loadServerVersion(); // the one line') }).ok).toBe(true);
  });
  it('the version pattern the notes test reads with is the check\'s own (#8593)', () => {
    expect([...'0.143.0 v0.144.0 10.145.0 0.146.0.1'.matchAll(VERSION_IN_TEXT)].map((m) => m[0])).toEqual(['0.143.0', 'v0.144.0']);
  });
  it('a quoted declaration in a comment is not a literal', () => ok(evaluate({ base: ['1.md'], head: ['1.md'], headVersionFile: `// export const HADRON_SERVER_VERSION = '0.1.0'\n${DERIVED}` })));
  it('an added note that states a version above 0.142.0 fails; an old one may be cited', () => {
    const bad = evaluate({ base: ['1.md'], head: ['1.md', '2.md'], headVersionFile: DERIVED, addedNoteTexts: { '2.md': 'This is 0.143.0.' } });
    expect(bad.ok).toBe(false);
    expect(bad.lines.join('\n')).toMatch(/2\.md names 0\.143\.0/);
    ok(evaluate({ base: ['1.md'], head: ['1.md', '2.md'], headVersionFile: DERIVED, addedNoteTexts: { '2.md': 'Since 0.122.0 and 0.137.0.' } }));
  });
});

// amalit-server#10097: every test here builds a throwaway git repository and runs git subprocesses (up to ~15), so its time is the
// runner's process-spawn time, not a hang. On CI the first one took 332 ms on a green run (53205779618) and 5771 ms on a loaded runner
// (53231146631), past vitest's 5 s default; 30 s keeps a margin of about five times the worst seen, for every test of the block.
describe('the check on real git history', { timeout: 30_000 }, () => {
  it('a branch adding one note passes; deleting it, renaming it or adding a stray fails', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-b', 'pr');
    r.put(`${NOTES_DIR}/101.md`, 'a change');
    const added = r.commit('add');
    expect(checkBetween(r.gitFn, base, added).ok).toBe(true);
    r.git('rm', '-q', `${NOTES_DIR}/100.md`);
    expect(checkBetween(r.gitFn, base, r.commit('delete')).ok).toBe(false);
    r.git('checkout', '-q', 'main');
    r.git('checkout', '-q', '-b', 'ren');
    r.git('mv', `${NOTES_DIR}/100.md`, `${NOTES_DIR}/999.md`);
    expect(checkBetween(r.gitFn, base, r.commit('rename')).ok).toBe(false);
    r.git('checkout', '-q', 'main');
    r.git('checkout', '-q', '-b', 'stray');
    r.put(`${NOTES_DIR}/oops.txt`, 'x');
    expect(checkBetween(r.gitFn, base, r.commit('stray')).ok).toBe(false);
  });
  it('main gaining a note after the PR branched is not the PR\'s doing: it passes against the merge base (#8586 F1)', () => {
    const r = repo();
    const fork = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-b', 'pr');
    r.put(`${NOTES_DIR}/201.md`, 'the PR');
    const prHead = r.commit('pr');
    r.git('checkout', '-q', 'main');
    r.put(`${NOTES_DIR}/202.md`, 'main moved on');
    const mainTip = r.commit('another PR merged first');
    const payload = { pull_request: { base: { sha: mainTip }, head: { sha: prHead } } };
    expect(commitsOf('pull_request', payload, r.gitFn).baseSha).toBe(fork);
    expect(run({ env: { GITHUB_EVENT_NAME: 'pull_request' }, payload, git: r.gitFn }).ok).toBe(true);
    // The tip-to-head comparison it replaces would have called 202.md deleted by the PR.
    expect(checkBetween(r.gitFn, mainTip, prHead).ok).toBe(false);
  });
  it('a directory or a symlink named like a note is not a note (#8586 F1)', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', '-b', 'dir');
    r.put(`${NOTES_DIR}/5.md/inner.txt`, 'x');
    const asDir = r.commit('dir');
    const d = checkBetween(r.gitFn, base, asDir);
    expect(d.ok).toBe(false);
    expect(d.lines.join('\n')).toMatch(/5\.md \(not a regular file/);
    r.git('checkout', '-q', 'main');
    r.git('checkout', '-q', '-b', 'link');
    symlinkSync('100.md', join(r.dir, NOTES_DIR, '6.md'));
    const asLink = r.commit('link');
    const l = checkBetween(r.gitFn, base, asLink);
    expect(l.ok).toBe(false);
    expect(l.lines.join('\n')).toMatch(/6\.md \(not a regular file: 120000/);
  });
  it('merge_group: a group that deletes a note fails (the group head is not compared with itself)', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.git('rm', '-q', `${NOTES_DIR}/100.md`);
    const head = r.commit('delete');
    const res = run({ env: { GITHUB_EVENT_NAME: 'merge_group' }, payload: { merge_group: { base_sha: base, head_sha: head } }, git: r.gitFn });
    expect(res.ok).toBe(false);
    expect(res.lines.join('\n')).toMatch(/100\.md is gone/);
  });
  it('a PR that adds a note not named after itself fails, through run()', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.put(`${NOTES_DIR}/101.md`, 'x');
    const head = r.commit('n');
    const ev = (n: number) => run({ env: { GITHUB_EVENT_NAME: 'pull_request' }, payload: { pull_request: { number: n, base: { sha: base }, head: { sha: head } } }, git: r.gitFn });
    expect(ev(101).ok).toBe(true);
    expect(ev(7).ok).toBe(false);
  });
  it('a base whose version file holds a hand-set number above the derived one fails, through real git (#8593)', () => {
    const r = repo();
    r.put(VERSION_FILE, "export const HADRON_SERVER_VERSION = '0.150.0';\n");
    const base = r.commit('hand-set base');
    r.put(VERSION_FILE, DERIVED);
    r.put(`${NOTES_DIR}/101.md`, 'x');
    const head = r.commit('derived head');
    const res = checkBetween(r.gitFn, base, head);
    expect(res.ok).toBe(false);
    expect(res.lines.join('\n')).toMatch(/sets 0\.150\.0 by hand/);
  });
  it('fileAt: an absent path is null, a present one is its text, any other git failure throws (#8593)', () => {
    const r = repo();
    const sha = r.git('rev-parse', 'HEAD');
    expect(fileAt(r.gitFn, sha, 'no/such/file.ts')).toBeNull();
    expect(fileAt(r.gitFn, sha, VERSION_FILE)).toBe(DERIVED);
    expect(() => fileAt(r.gitFn, 'deadbeef', VERSION_FILE)).toThrow();
  });
  it('a base version file git cannot read is not "no hand-set number": the check fails and says it cannot read (#8593)', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.put(`${NOTES_DIR}/101.md`, 'x');
    const head = r.commit('n');
    const flaky = (args: string[]) => {
      if (args[0] === 'ls-tree' && args.includes('--') && args.includes(VERSION_FILE) && args.includes(base)) throw new Error('fatal: unable to read tree');
      return r.gitFn(args);
    };
    const res = run({ env: { GITHUB_EVENT_NAME: 'merge_group' }, payload: { merge_group: { base_sha: base, head_sha: head } }, git: flaky });
    expect(res.ok).toBe(false);
    expect(res.lines.join('\n')).toMatch(/cannot read the repository/);
  });
  it('an unreadable commit does not pass (never a pass it did not earn)', () => {
    const r = repo();
    const res = run({ env: { GITHUB_EVENT_NAME: 'pull_request' }, payload: { pull_request: { base: { sha: 'deadbeef' }, head: { sha: 'cafef00d' } } }, git: r.gitFn });
    expect(res.ok).toBe(false);
    expect(res.lines.join('\n')).toMatch(/cannot read the repository/);
  });
  it('merge_group: reads the group base and head', () => {
    const r = repo();
    const base = r.git('rev-parse', 'HEAD');
    r.put(`${NOTES_DIR}/101.md`, 'x');
    const head = r.commit('n');
    expect(run({ env: { GITHUB_EVENT_NAME: 'merge_group' }, payload: { merge_group: { base_sha: base, head_sha: head } }, git: r.gitFn }).ok).toBe(true);
  });
  it('a base from before the notes directory existed counts as zero notes', () => {
    const r = repo();
    r.git('checkout', '-q', '--orphan', 'old');
    r.git('rm', '-rfq', '.');
    r.put(VERSION_FILE, "export const HADRON_SERVER_VERSION = '0.137.0';\n");
    const old = r.commit('before');
    r.put(VERSION_FILE, DERIVED);
    r.put(`${NOTES_DIR}/1.md`, 'first');
    const next = r.commit('derive');
    expect(checkBetween(r.gitFn, old, next).ok).toBe(true);
  });
});

describe('two PRs, either order: no conflict, the number moves in each merge, runtime count = mapping', () => {
  const merged = (order: ['a' | 'b', 'a' | 'b']) => {
    const r = repo();
    for (const [name, pr] of [['a', '201'], ['b', '202']] as const) {
      r.git('checkout', '-q', '-b', name, 'main');
      r.put(`${NOTES_DIR}/${pr}.md`, `change ${name}`);
      r.put(`src/surface-${name}.txt`, name); // each PR also changes the surface somewhere else
      r.commit(`pr ${name}`);
    }
    r.git('checkout', '-q', 'main');
    const counts: number[] = [];
    for (const name of order) {
      r.git('merge', '-q', '--no-ff', '-m', `Merge pull request #${name === 'a' ? 201 : 202} from x/${name}`, name); // no conflict, or this throws
      counts.push(r.gitFn(['ls-tree', '--name-only', `HEAD:${NOTES_DIR}`]).split('\n').filter((n) => NOTE_FILE.test(n)).length);
    }
    return { r, counts };
  };
  for (const order of [['a', 'b'], ['b', 'a']] as const) {
    it(`merge ${order.join(' then ')}`, () => {
      const { r, counts } = merged([...order]);
      expect(counts).toEqual([2, 3]); // the served number is above what it was before the first merge, and above the first's
      const { entries, problems } = mappingAt('HEAD', r.dir);
      expect(problems).toEqual([]);
      expect(entries.map((e) => e.version)).toEqual(['0.143.0', '0.144.0', '0.145.0']);
      expect(entries.map((e) => e.note)).toEqual(['100.md', `${order[0] === 'a' ? 201 : 202}.md`, `${order[1] === 'a' ? 201 : 202}.md`]);
      // The runtime count (the number of note files at HEAD) equals the mapping's last number.
      const files = r.gitFn(['ls-tree', '--name-only', `HEAD:${NOTES_DIR}`]).split('\n').filter((n) => NOTE_FILE.test(n));
      expect(entries[entries.length - 1].version).toBe(versionForCount(files.length));
    });
  }
  it('a note added on a branch with several commits counts once, at its merge; two notes in one commit are numbered by PR', () => {
    const r = repo();
    r.git('checkout', '-q', '-b', 'multi');
    r.put(`${NOTES_DIR}/10.md`, 'x');
    r.commit('c1');
    r.put(`${NOTES_DIR}/9.md`, 'y');
    r.put('src/other.txt', 'z');
    r.commit('c2');
    r.git('checkout', '-q', 'main');
    r.git('merge', '-q', '--no-ff', '-m', 'Merge pull request #10', 'multi');
    const { entries } = mappingAt('HEAD', r.dir);
    expect(entries.map((e) => `${e.version} ${e.note}`)).toEqual(['0.143.0 100.md', '0.144.0 9.md', '0.145.0 10.md']);
    expect(entries[1].commit).toBe(entries[2].commit);
  });
  it('the mapping reports a deleted note and exits with a problem', () => {
    const r = repo();
    r.git('rm', '-q', `${NOTES_DIR}/100.md`);
    r.commit('gone');
    const { problems } = mappingAt('HEAD', r.dir);
    expect(problems.join('\n')).toMatch(/never deleted or renamed/);
  });
  it('the mapping script exits 1 and names the problem when a note was deleted (#8586 F8)', () => {
    const r = repo();
    r.git('rm', '-q', `${NOTES_DIR}/100.md`);
    r.commit('gone');
    let status = 0; let err = '';
    try { execFileSync('node', [join(dirname(fileURLToPath(import.meta.url)), 'server-version-map.mjs')], { cwd: r.dir, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { status = (e as { status: number }).status; err = String((e as { stderr: string }).stderr); }
    expect(status).toBe(1);
    expect(err).toMatch(/PROBLEM/);
  });
  it('the mapping works from a subdirectory and refuses a shallow clone (#8586 F6)', () => {
    const r = repo();
    mkdirSync(join(r.dir, 'deep', 'er'), { recursive: true });
    expect(mappingAt('HEAD', join(r.dir, 'deep', 'er')).entries.map((e) => e.note)).toEqual(['100.md']);
    r.put(`${NOTES_DIR}/101.md`, 'x');
    r.commit('second');
    const shallow = join(r.dir, '..', `shallow-${Date.now()}`);
    scratch.push(shallow);
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${r.dir}`, shallow]);
    expect(() => mappingAt('HEAD', shallow)).toThrow(/shallow/);
  });
  it('mapFromLog reads a log with no notes as an empty mapping', () => {
    expect(mapFromLog('')).toEqual({ entries: [], problems: [] });
  });
});

describe('the repository itself', () => {
  it('the real notes directory passes the rules against an empty base, and the version file is the one derived line', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const names = readdirSync(join(root, NOTES_DIR));
    const texts = Object.fromEntries(names.filter((n) => NOTE_FILE.test(n)).map((n) => [n, readFileSync(join(root, NOTES_DIR, n), 'utf8')]));
    const r = evaluate({ base: [], head: names, headVersionFile: readFileSync(join(root, VERSION_FILE), 'utf8'), addedNoteTexts: texts });
    expect(r.lines.join('\n')).toMatch(/in order/);
    expect(r.ok).toBe(true);
  });
});
