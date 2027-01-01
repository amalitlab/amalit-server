/**
 * amalit-server#9262 (QAAI = A, cor:acl:140:02): the checked-in record of every action's meaning,
 * src/modules/platform/lib/grants/platformActionMeanings.json, is APPEND-ONLY across commits. Its own test
 * (actionMeaningSnapshot9262.test.ts) holds the code list to the record inside one commit, so a change of meaning that edits
 * actions.ts AND the record together passes it; this check closes that by comparing the record at the head with the record at
 * the base, by `git` alone (no network, no token):
 *
 *   every entry the base records is still at the head, byte-for-byte the same meaning (deep-equal JSON), under the same name.
 *
 * A new name is a new entry and passes. A base with no record yet (before #9262) passes: there is nothing to keep. A record that
 * does not parse, or a commit that cannot be read, fails: never a pass it did not earn.
 *
 * The commits come from the event as for the server version claim (scripts/check-server-version-claim.mjs): a merge group's base
 * and head, or a PR's head and the MERGE BASE of it with the base branch.
 *
 * Usage, from the workflow: node scripts/check-action-meanings.mjs  (reads GITHUB_EVENT_PATH; needs the base and head commits).
 */
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { commitsOf, fileAt, gitIn } from './check-server-version-claim.mjs';

export const RECORD = 'src/modules/platform/lib/grants/platformActionMeanings.json';

/** The entries of a record's text, by name; throws on a record that is not an array of objects with a string name. */
function entries(text, label) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed) || !parsed.every((e) => e && typeof e === 'object' && typeof e.name === 'string')) {
    throw new Error(`the ${label} record is not a list of named entries`);
  }
  const byName = new Map();
  for (const e of parsed) {
    // A duplicate already in the BASE record makes this throw while the base is parsed, for every later PR, until a change on main removes it:
    // the check does not pass over a base it cannot read as one entry per name.
    // amalit-server#9392: `new Map(...)` would collapse two entries of one name into the last, hiding the first from the comparison.
    if (byName.has(e.name)) throw new Error(`the ${label} record names ${e.name} twice`);
    byName.set(e.name, e);
  }
  return byName;
}

/** The decision, with no I/O: the record's text at the base (null when it has none) and at the head (null when it has none). */
export function evaluate({ baseText, headText }) {
  if (baseText === null) return { ok: true, lines: ['action meanings: the base records none, so there is nothing to keep.'] };
  if (headText === null) return { ok: false, lines: [`${RECORD} is gone from the head: the record is append-only (cor:acl:140:02).`] };
  const base = entries(baseText, 'base');
  const head = entries(headText, 'head');
  const lines = [];
  for (const [name, meaning] of base) {
    if (!head.has(name)) lines.push(`action ${name} is gone from ${RECORD}: an action's meaning never changes under its name, and the record is append-only (cor:acl:140:02).`);
    else if (!isDeepStrictEqual(head.get(name), meaning)) lines.push(`action ${name} changed meaning in ${RECORD}: a change of meaning is a new action with a new name; the old entry stays as it is (cor:acl:140:02).`);
  }
  if (lines.length) return { ok: false, lines };
  const added = [...head.keys()].filter((n) => !base.has(n));
  return { ok: true, lines: [`action meanings: ${base.size} recorded at the base, all unchanged at the head; ${added.length} added${added.length ? `: ${added.join(', ')}` : ''}.`] };
}

/** The whole check between two commits. */
export function checkBetween(git, baseSha, headSha) {
  git(['cat-file', '-e', `${baseSha}^{commit}`]);
  git(['cat-file', '-e', `${headSha}^{commit}`]);
  return evaluate({ baseText: fileAt(git, baseSha, RECORD), headText: fileAt(git, headSha, RECORD) });
}

export function run({ env, payload, git }) {
  try {
    const { baseSha, headSha } = commitsOf(env.GITHUB_EVENT_NAME, payload, git);
    return checkBetween(git, baseSha, headSha);
  } catch (e) {
    const detail = e instanceof Error ? [e.message, String(e.stderr ?? '')].flatMap((t) => t.split('\n')).map((t) => t.trim()).filter(Boolean).slice(0, 2).join(' / ') : String(e);
    return { ok: false, lines: [`cannot read the record, so this check cannot pass: ${detail}`] };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { GITHUB_EVENT_PATH: eventPath } = process.env;
  const result = !eventPath
    ? { ok: false, lines: ['cannot read the record, so this check cannot pass: GITHUB_EVENT_PATH is missing'] }
    : run({ env: process.env, payload: JSON.parse(readFileSync(eventPath, 'utf8')), git: gitIn(process.cwd()) });
  for (const l of result.lines) console.log(result.ok ? l : `::error::${l}`);
  process.exit(result.ok ? 0 : 1);
}
