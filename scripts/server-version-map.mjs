#!/usr/bin/env node
/**
 * The mapping of server versions to version notes (#8581): number -> note -> commit -> PR, from 0.143.0 up.
 *
 * Number N belongs to the note whose add commit is the (N - 142)th on the first-parent history of the given ref (default
 * HEAD). A merge commit is read against its first parent, so a note brought in by a PR's merge counts at that merge, once;
 * several notes in one commit are numbered in PR-number order. This is the one place docs and findings read a number from.
 * The server's runtime count (the number of note files) must equal the last number here; a deleted or renamed note, which
 * CI forbids, is reported and makes the mapping exit 1.
 *
 * Usage: node scripts/server-version-map.mjs [ref] [--json]
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const NOTES_DIR = 'src/composition/mcp/version-notes';
export const LAST_HAND_SET_MINOR = 142;
const NOTE_FILE = /^[0-9]+\.md$/;

/** Parse `git log --first-parent -m --reverse --name-status --format=...` of the notes directory. */
export function mapFromLog(logText) {
  const rows = [];
  const problems = [];
  let commit = null;
  for (const line of String(logText).split('\n')) {
    if (line.startsWith('\u0001')) {
      const [sha, ...subject] = line.slice(1).split('\t');
      commit = { sha, subject: subject.join('\t') };
      continue;
    }
    if (!line.trim() || !commit) continue;
    const [status, ...paths] = line.split('\t');
    const file = (paths[paths.length - 1] ?? '').slice(NOTES_DIR.length + 1);
    if (!NOTE_FILE.test(file)) continue; // the README, or a path outside the directory
    if (status.startsWith('A')) rows.push({ note: file, sha: commit.sha, subject: commit.subject });
    else if (status.startsWith('D') || status.startsWith('R')) problems.push(`${commit.sha.slice(0, 10)} ${status} ${paths.join(' -> ')}: a note is never deleted or renamed`);
  }
  // Several notes in one commit: PR-number order (the log lists them by path, but not numerically).
  const bySha = new Map();
  for (const r of rows) (bySha.get(r.sha) ?? bySha.set(r.sha, []).get(r.sha)).push(r);
  const ordered = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.sha)) continue;
    seen.add(r.sha);
    ordered.push(...bySha.get(r.sha).sort((a, b) => parseInt(a.note, 10) - parseInt(b.note, 10)));
  }
  return {
    entries: ordered.map((r, i) => ({ version: `0.${LAST_HAND_SET_MINOR + 1 + i}.0`, note: r.note, commit: r.sha, pr: Number(r.note.replace('.md', '')) })),
    problems,
  };
}

export function mappingAt(ref, cwd = process.cwd()) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  // A shallow clone would show older notes as added by its boundary commit, in the wrong order: refuse it.
  if (git(['rev-parse', '--is-shallow-repository']).trim() === 'true') throw new Error('the repository is shallow: the mapping needs the full first-parent history (git fetch --unshallow)');
  // `:(top)` makes the path the repository's, whatever directory this runs from; no renames, so a rename shows as D plus A.
  const log = git(['log', '--first-parent', '-m', '--no-renames', '--reverse', '--name-status', '--format=%x01%H%x09%s', ref, '--', `:(top)${NOTES_DIR}`]);
  const result = mapFromLog(log);
  // The mapping must account for every note at the ref; if not, it is wrong and says so rather than print a partial table.
  let files = [];
  try { files = git(['ls-tree', '--name-only', `${ref}:${NOTES_DIR}`]).split('\n').filter((n) => NOTE_FILE.test(n)); } catch { /* no notes directory at the ref */ }
  if (result.entries.length !== files.length) result.problems.push(`the mapping has ${result.entries.length} notes but ${ref} holds ${files.length}`);
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const ref = args.find((a) => !a.startsWith('--')) ?? 'HEAD';
  const { entries, problems } = mappingAt(ref);
  if (json) console.log(JSON.stringify({ entries, problems }, null, 2));
  else for (const e of entries) console.log(`${e.version}\t${e.note}\t#${e.pr}\t${e.commit}`);
  for (const p of problems) console.error(`PROBLEM: ${p}`);
  process.exit(problems.length ? 1 : 0);
}
