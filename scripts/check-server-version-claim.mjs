/**
 * Server-version check (#7711, reworked by #8581), advisory.
 *
 * HADRON_SERVER_VERSION is derived from the note files in src/composition/mcp/version-notes (`0.<137 + notes>.0`;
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
 *   6. A NOTE NEVER STATES ITS OWN NUMBER: an added note names no version above 0.137.0 (it is unknown before the merge). The
 *      pattern is any `0.<n>.0` with n above 137, so a note that quotes some other 0.<n>.0 (a dependency, say) is flagged too:
 *      reword it. Other shapes (0.n.m) are not read.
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
export const LAST_HAND_SET_MINOR = 137;
export const NOTE_FILE = /^[0-9]+\.md$/;
export const NOTES_README = 'README.md';
// The one allowed declaration, whole line. Anything else that declares or exports the name is a way to set it by hand.
const DERIVED_DECLARATION = /^export const HADRON_SERVER_VERSION = loadServerVersion\(\);$/m;
const OTHER_DECLARATION = /^\s*(?:export\s+)?(?:const|let|var)\s+HADRON_SERVER_VERSION\b|^\s*export\s*\{[^}]*\bas\s+HADRON_SERVER_VERSION\b/m;
const VERSION_IN_TEXT = /\b0\.(\d+)\.0\b/g;

export const versionForCount = (n) => `0.${LAST_HAND_SET_MINOR + n}.0`;

/**
 * The decision, with no I/O. `base` and `head` are the file names in the notes directory; `headVersionFile` is the version
 * file's text at the head; `addedNoteTexts` maps each added note's name to its text.
 */
export function evaluate({ base, head, headVersionFile, addedNoteTexts = {} }) {
  const lines = [];
  const notes = (names) => names.filter((n) => NOTE_FILE.test(n));
  const baseNotes = notes(base);
  const headNotes = notes(head);
  const headSet = new Set(head);
  for (const n of baseNotes) if (!headSet.has(n)) lines.push(`Note ${n} is gone from the head: a note is never deleted or renamed (a revert adds a new note).`);
  for (const n of head) if (n !== NOTES_README && !NOTE_FILE.test(n)) lines.push(`${NOTES_DIR}/${n} is not a note (<pr number>.md) nor the README.`);
  const added = headNotes.filter((n) => !base.includes(n));
  if (headNotes.length < baseNotes.length) lines.push(`The head derives ${versionForCount(headNotes.length)}, below the base's ${versionForCount(baseNotes.length)}: the number never goes down.`);
  const vf = headVersionFile ?? '';
  if (!DERIVED_DECLARATION.test(vf) || [...vf.matchAll(new RegExp(OTHER_DECLARATION.source, 'gm'))].length !== 1) lines.push(`${VERSION_FILE} must declare HADRON_SERVER_VERSION once, as exactly \`export const HADRON_SERVER_VERSION = loadServerVersion();\`: it is derived from the notes (#8581) and nobody sets it.`);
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
  return git(['ls-tree', '--name-only', `${sha}:${NOTES_DIR}`]).split('\n').filter(Boolean);
}

/** The whole check between two commits. */
export function checkBetween(git, baseSha, headSha) {
  const base = notesAt(git, baseSha);
  const head = notesAt(git, headSha);
  const added = head.filter((n) => NOTE_FILE.test(n) && !base.includes(n));
  const addedNoteTexts = Object.fromEntries(added.map((n) => [n, git(['show', `${headSha}:${NOTES_DIR}/${n}`])]));
  return evaluate({ base, head, headVersionFile: git(['show', `${headSha}:${VERSION_FILE}`]), addedNoteTexts });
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
    return checkBetween(git, baseSha, headSha);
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
