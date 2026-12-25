import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * #8581: HADRON_SERVER_VERSION is derived from per-change note files, so two PRs that change the contract never edit the
 * same line (it used to be one constant that every such PR bumped, and every merge made every other such PR conflict).
 *
 *   version = `0.<LAST_HAND_SET_MINOR + number of note files>.0`
 *
 * Each contract change adds exactly one file `version-notes/<pr number>.md` next to `deploymentInfo.ts`. A note is NEVER
 * deleted or renamed (CI checks it; scripts/check-server-version-claim.mjs), so the count only rises, the number moves in
 * the commit that adds the note, and a revert adds a new note: the number never goes back and is never reused. 138 is the
 * last number set by hand: the log in deploymentInfo.ts is the history up to 0.138.0, and `scripts/server-version-map.mjs`
 * prints which note got which number from there on. A PR's own text never states its number (unknown before it merges).
 *
 * Where the notes are read from: the image copies `src/` and runs `node dist/composition/index.js`, and `tsc` emits no `.md`,
 * so the directory is found next to this file (tests and tsx run from `src/`) and, from `dist/`, at the same path under
 * `src/`. If neither holds a note, this THROWS: a missing or empty directory must never fall back to a stale number.
 */
export const LAST_HAND_SET_MINOR = 138;
export const VERSION_NOTES_DIR = 'version-notes';
/** A note's file name: its PR number. The README in the directory is the only other file allowed (a dotfile is ignored at runtime, not in CI). */
export const VERSION_NOTE_FILE = /^[0-9]+\.md$/;
export const VERSION_NOTES_README = 'README.md';

export const serverVersionForNoteCount = (count: number): string => `0.${LAST_HAND_SET_MINOR + count}.0`;

/** The directories a notes directory may be at, in order: next to this file, then under `src/` from the repo root (dist). */
export function versionNotesCandidates(here: string = dirname(fileURLToPath(import.meta.url))): string[] {
  return [join(here, VERSION_NOTES_DIR), join(here, '..', '..', '..', 'src', 'composition', 'mcp', VERSION_NOTES_DIR)];
}

/** The note files in `dir`, sorted by PR number. Throws on a file that is neither a note nor the README. */
export function listVersionNotes(dir: string): string[] {
  // A dotfile (.DS_Store, an editor's swap file) is never a note and never stops the server; CI is strict about every file.
  const entries: Dirent[] = readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith('.'));
  // Only a regular file is a note: a directory or a symlink named `5.md` would be counted by a name test and not by the mapping.
  const names = entries.filter((e) => e.isFile()).map((e) => e.name);
  const stray = entries.filter((e) => !e.isFile() || (e.name !== VERSION_NOTES_README && !VERSION_NOTE_FILE.test(e.name))).map((e) => e.name);
  if (stray.length) throw new Error(`version notes: ${dir} holds ${stray.join(', ')}, which is not a note (<pr number>.md); a stray file would make the version and the mapping disagree`);
  return names.filter((n) => VERSION_NOTE_FILE.test(n)).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}

/** The server version from the notes. Throws, and never falls back, if no candidate directory holds a note. */
export function loadServerVersion(candidates: string[] = versionNotesCandidates()): string {
  for (const dir of candidates) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    const notes = listVersionNotes(dir);
    if (notes.length > 0) return serverVersionForNoteCount(notes.length);
  }
  throw new Error(
    `version notes: no note file found in ${candidates.join(' or ')}. The server version is derived from them (#8581) and there is no fallback: ` +
      'the image must carry src/composition/mcp/version-notes.',
  );
}
