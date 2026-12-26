/**
 * Server-version check (#7711, reworked by #8581), advisory.
 *
 * HADRON_SERVER_VERSION is derived from the note files in src/composition/mcp/version-notes (`0.<142 + notes>.0`;
 * src/composition/mcp/versionNotes.ts), so nobody claims a number any more: the open-PR claim search of #7711 is retired.
 * What is checked, between the base and the head of a PR (or of a merge group), by `git` alone (no network, no token):
 *
 *   1. NEVER LOWER: the number the head derives is not below the base's.
 *   2. A NOTE MOVES THE NUMBER: a head that adds a note derives a number above the base's. (Holds by construction: the number is
 *      the file count, so an added note with no other note gone always raises it; a note gone is rule 3, and rule 1 words it.)
 *   3. NEVER DELETE OR RENAME: every note at the base is still at the head under the same name.
 *   4. THE DIRECTORY IS CLEAN: only `<pr number>.md` notes and the README; a stray file would make the runtime count and the
 *      mapping (scripts/server-version-map.mjs) disagree, and the server refuses to start on one.
 *   5. NOBODY SETS THE NUMBER: the version file declares HADRON_SERVER_VERSION once, as exactly the derived line at the head.
 *   6. A NOTE NEVER STATES ITS OWN NUMBER: an added note names no version above 0.142.0 (it is unknown before the merge). The
 *      pattern is any `0.<n>.0` with n above 142, so a note that quotes some other 0.<n>.0 (a dependency, say) is flagged too:
 *      reword it. Other shapes (0.n.m) are not read.
 *
 * A PR adds only its own note, `<pull_request.number>.md` (a merge group keeps the other rules). A base that still holds a
 * hand-set number must stay below the derived one. A base's version file that cannot be read (anything but "no such file")
 * fails the check; it is never read as "no hand-set number".
 *
 * By design, NOT enforced (a reviewer's call, not a script's): a change a caller can detect with no note passes; a note already
 * on main that is edited is not scanned again for a version string (only an ADDED note is).
 *
 * A PR is compared with the merge base of its head and the base branch, so notes that main gained meanwhile are not its concern.
 *
 * Usage, from the workflow: node scripts/check-server-version-claim.mjs  (reads GITHUB_EVENT_PATH; needs the base and head
 * commits, so the checkout is full-depth). Exit: 0 pass, 1 a finding or an unreadable repository: never a pass it did not earn.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const VERSION_FILE = 'src/composition/mcp/deploymentInfo.ts';
export const NOTES_DIR = 'src/composition/mcp/version-notes';
// Pinned to versionNotes.ts by scripts/check-server-version-claim7711.test.ts.
export const LAST_HAND_SET_MINOR = 142;
export const NOTE_FILE = /^[0-9]+\.md$/;
export const NOTES_README = 'README.md';
// The one allowed declaration, whole line. Anything else that declares or exports the name is a way to set it by hand.
const DERIVED_DECLARATION = /^export const HADRON_SERVER_VERSION = loadServerVersion\(\);$/m;
const IMPORT_LOADER = /^import\s*\{[^}]*\bloadServerVersion\b[^}]*\}\s*from\s*'\.\/versionNotes\.js';?$/m;
const RE_EXPORT = /^\s*export\s*(?:\*|\{[^}]*HADRON_SERVER_VERSION)/m;
const HAND_SET = /^export const HADRON_SERVER_VERSION\s*(?::[^=]+)?=\s*['"`](\d+)\.(\d+)\.\d+['"`]/m;
const OTHER_DECLARATION = /^\s*(?:export\s+)?(?:const|let|var)\s+HADRON_SERVER_VERSION\b|^\s*export\s*\{[^}]*\bas\s+HADRON_SERVER_VERSION\b/m;
// A version named in a note: `0.139.0`, `v0.139.0`; not a longer dotted number (`10.139.0`, `0.139.0.1`).
// Exported: the notes test reads the real notes with this pattern, not a copy of it.
export const VERSION_IN_TEXT = /(?<![\d.])v?0\.(\d+)\.0(?!\.?\d)/g;

/**
 * The text with its comments removed, in ONE pass, so what opens a comment is read in order: a `//` line holding `/*` (a path
 * like `src/*\/x`) cannot start a block comment that swallows the declaration after it, and a quote inside a comment opens no
 * string. Strings ('...', "...", `...`) are skipped whole, so `//` inside one stays. Line breaks are kept (the declaration
 * rules are line-anchored); a comment after code on a line goes, and so does the blank it leaves. Not a JavaScript parser: a
 * regular-expression literal or a nested template is not understood, which the version file does not hold.
 */
export function stripComments(text) {
  const t = String(text ?? '');
  let out = '';
  for (let i = 0; i < t.length;) {
    const c = t[i];
    const two = t.slice(i, i + 2);
    if (two === '//') {
      while (i < t.length && t[i] !== '\n') i += 1;
    } else if (two === '/*') {
      const end = t.indexOf('*/', i + 2);
      const stop = end === -1 ? t.length : end + 2;
      out += t.slice(i, stop).replace(/[^\n]/g, '');
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < t.length && t[j] !== c && (c === '`' || t[j] !== '\n')) j += t[j] === '\\' ? 2 : 1;
      out += t.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out.replace(/[ \t]+$/gm, '');
}

export const versionForCount = (n) => `0.${LAST_HAND_SET_MINOR + n}.0`;

/**
 * The decision, with no I/O. `base` and `head` are the file names in the notes directory; `headVersionFile` is the version
 * file's text at the head; `addedNoteTexts` maps each added note's name to its text.
 */
export function evaluate({ base, head, headVersionFile, baseVersionFile = null, addedNoteTexts = {}, prNumber = null }) {
  const lines = [];
  const notes = (names) => names.filter((n) => NOTE_FILE.test(n));
  const baseNotes = notes(base);
  const headNotes = notes(head);
  const headSet = new Set(head);
  for (const n of baseNotes) if (!headSet.has(n)) lines.push(`Note ${n} is gone from the head: a note is never deleted or renamed (a revert adds a new note).`);
  for (const n of head) if (n !== NOTES_README && !NOTE_FILE.test(n)) lines.push(`${NOTES_DIR}/${n} is not a note (<pr number>.md) nor the README.`);
  const added = headNotes.filter((n) => !base.includes(n));
  if (headNotes.length < baseNotes.length) lines.push(`The head derives ${versionForCount(headNotes.length)}, below the base's ${versionForCount(baseNotes.length)}: the number never goes down.`);
  // Comments are stripped first: a quoted declaration inside one is not the declaration.
  const vf = stripComments(headVersionFile);
  const declOk = DERIVED_DECLARATION.test(vf) && [...vf.matchAll(new RegExp(OTHER_DECLARATION.source, 'gm'))].length === 1 && IMPORT_LOADER.test(vf) && !RE_EXPORT.test(vf);
  if (!declOk) lines.push(`${VERSION_FILE} must import loadServerVersion from ./versionNotes.js and declare HADRON_SERVER_VERSION once, as exactly \`export const HADRON_SERVER_VERSION = loadServerVersion();\`, with no other export of it: it is derived from the notes (#8581) and nobody sets it.`);
  // A base that still holds a hand-set number: the derived one must be above it, whatever the notes count says.
  const baseHand = HAND_SET.exec(stripComments(baseVersionFile));
  if (baseHand && Number(baseHand[2]) >= LAST_HAND_SET_MINOR + headNotes.length) lines.push(`The base sets 0.${baseHand[2]}.0 by hand; the head derives ${versionForCount(headNotes.length)}, which is not above it. Add notes or take the base's number into account.`);
  // On a PR the note is its own: exactly <PR number>.md, so two PRs cannot pick one name and the mapping's PR column is true.
  if (prNumber !== null && added.some((n) => n !== `${prNumber}.md`)) lines.push(`A PR adds only its own note, ${prNumber}.md; this one adds ${added.join(', ')}.`);
  for (const [name, text] of Object.entries(addedNoteTexts)) {
    const bad = [...String(text).matchAll(VERSION_IN_TEXT)].filter((m) => Number(m[1]) > LAST_HAND_SET_MINOR).map((m) => m[0]);
    if (bad.length) lines.push(`Note ${name} names ${[...new Set(bad)].join(', ')}: a note never states a version above 0.${LAST_HAND_SET_MINOR}.0 (its own is unknown before the merge). Name a PR instead.`);
  }
  if (lines.length) return { ok: false, lines };
  const moved = added.length ? `adds ${added.length} note${added.length > 1 ? 's' : ''}: ${versionForCount(baseNotes.length)} to ${versionForCount(headNotes.length)}` : `adds no note: stays ${versionForCount(headNotes.length)}`;
  return { ok: true, lines: [`The version notes are in order: this change ${moved}.`] };
}

/** `git` in `cwd`, as text. Throws (never returns a partial answer) if it fails. */
export const gitIn = (cwd) => (args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The names in the notes directory at a commit; an absent directory is an empty list, a missing commit throws. */
export function notesAt(git, sha) {
  git(['cat-file', '-e', `${sha}^{commit}`]);
  const out = git(['ls-tree', '--name-only', `${sha}:${NOTES_DIR.slice(0, NOTES_DIR.lastIndexOf('/'))}`]).split('\n').filter(Boolean);
  if (!out.includes('version-notes')) return [];
  // `<mode> <type> <sha>\t<name>`: only a regular file (100644, 100755) is a note; a directory or a symlink named like one is not.
  return git(['ls-tree', `${sha}:${NOTES_DIR}`]).split('\n').filter(Boolean).map((l) => {
    const [meta, name] = l.split('\t');
    return /^100(?:644|755) blob /.test(meta) ? name : `${name} (not a regular file: ${meta.split(' ')[0]})`;
  });
}

/**
 * A file's text at a commit; null only when the commit has no such path. Any other git failure throws, so an unreadable base is
 * never read as "no hand-set number" (the check then says it cannot read the repository and fails).
 */
export function fileAt(git, sha, path) {
  if (!git(['ls-tree', '--name-only', sha, '--', path]).trim()) return null;
  return git(['show', `${sha}:${path}`]);
}

/** The whole check between two commits. */
export function checkBetween(git, baseSha, headSha, { prNumber = null } = {}) {
  const base = notesAt(git, baseSha);
  const head = notesAt(git, headSha);
  const added = head.filter((n) => NOTE_FILE.test(n) && !base.includes(n));
  const addedNoteTexts = Object.fromEntries(added.map((n) => [n, git(['show', `${headSha}:${NOTES_DIR}/${n}`])]));
  return evaluate({
    base, head, addedNoteTexts, prNumber,
    headVersionFile: git(['show', `${headSha}:${VERSION_FILE}`]),
    baseVersionFile: fileAt(git, baseSha, VERSION_FILE),
  });
}

/**
 * The two commits from the event: a merge group's base and head, or a PR's head and the MERGE BASE of it with the base branch
 * (not the base branch's tip: a note that main gained after the PR branched is not the PR's to keep or to count).
 */
export function commitsOf(event, payload, git) {
  if (event === 'merge_group') return { baseSha: payload.merge_group.base_sha, headSha: payload.merge_group.head_sha };
  const headSha = payload.pull_request.head.sha;
  return { baseSha: git(['merge-base', payload.pull_request.base.sha, headSha]).trim(), headSha };
}

export function run({ env, payload, git }) {
  try {
    const { baseSha, headSha } = commitsOf(env.GITHUB_EVENT_NAME, payload, git);
    return checkBetween(git, baseSha, headSha, { prNumber: env.GITHUB_EVENT_NAME === 'merge_group' ? null : payload.pull_request.number });
  } catch (e) {
    const detail = e instanceof Error ? [e.message, String(e.stderr ?? '')].flatMap((t) => t.split('\n')).map((t) => t.trim()).filter(Boolean).slice(0, 2).join(' / ') : String(e);
    return { ok: false, lines: [`cannot read the repository, so this check cannot pass: ${detail}`] };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { GITHUB_EVENT_PATH: eventPath } = process.env;
  const result = !eventPath
    ? { ok: false, lines: ['cannot read the repository, so this check cannot pass: GITHUB_EVENT_PATH is missing'] }
    : run({ env: process.env, payload: JSON.parse(readFileSync(eventPath, 'utf8')), git: gitIn(process.cwd()) });
  for (const l of result.lines) console.log(result.ok ? l : `::error::${l}`);
  process.exit(result.ok ? 0 : 1);
}
