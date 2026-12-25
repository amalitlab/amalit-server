/**
 * #6127: a test file that waits on the team-event horizon by hand is outside the #6101 gate.
 *
 * `resolvers.taskIntake4084.test.ts` kept its own `settle()`: the `pg_snapshot_xmin(pg_current_snapshot())` wait of
 * `settleTeamEventHorizon`, with a 10 s budget, no holder report and no gate. The horizon was instance-wide then
 * (cor:agt:050:11), so a long transaction in another worker database could run that budget out (#8569 made it per
 * database). The eight
 * `agentTaskExternalIdChanges` tests failed together in train-20261204-1's batch run; the train kept no failure
 * message, so that cause is inferred. Later reproductions on the shared host at the same main failed this group with
 * `settle: an older transaction stayed open for 10s`. The #6101 static guard finds a horizon file by the two shared
 * helpers' names, so it never saw that file, nor three more copies of the same `settle()`.
 *
 * The rule here: a test file that writes the horizon wait itself either uses the shared helper instead or is named
 * below with its reason, and every file that waits on the horizon, by hand or through the helper, holds the gate.
 * Like the #6101 guard it reads source text: a guard rail, not a proof.
 *
 * Polling a forward feed until a row shows up is the same wait without the horizon's name in it:
 * `resolvers.agentTaskReject6054.test.ts` did that for 30 s, held no gate, and ran out in two merge trains. So a file
 * that reads a forward feed and calls `vi.waitFor` holds the gate too.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (name.endsWith('.test.ts')) files.push(path);
  }
};
walk(root);
const read = (path: string) => readFileSync(path, 'utf8');
/**
 * The horizon wait written out: the horizon compared with a transaction id taken before it. #8569: the horizon is the
 * shared `thisDatabaseEventHorizon()` fragment; the old instance-wide `pg_snapshot_xmin(pg_current_snapshot())` form
 * is matched too, so a wait written the old way is still found.
 */
const handWritten = (text: string) =>
  /pg_snapshot_xmin\s*\(\s*pg_current_snapshot\s*\(\s*\)\s*\)\s*>/.test(text) || /\$\{\s*thisDatabaseEventHorizon\s*\(\s*\)\s*\}\s*>/.test(text);
/** A forward feed read in a file that also polls; source text can't tell whether the poll is of the feed. */
const pollsFeed = (text: string) => /\b(agentTaskExternalIdChanges|agentTeamEvents(Page)?)\b/.test(text) && /\bwaitFor\s*\(/.test(text);
const holdsGate = (text: string) => /\buseTeamEventHorizon(Timeout|Gate)\(\)/.test(text);

/**
 * The files allowed their own wait, each with the reason the shared helper does not fit. Each must still hold the gate.
 * - eventTaskAppMatch4202: its wait takes an injected visibility predicate and a bounded attempt count, and #4315
 *   item 7 pins that a miss throws its own descriptive error; the shared helper has neither seam.
 * - teamEventHorizonPerDatabase8569: compares the horizon with a holder's xid once, under a role, and does not wait.
 */
const OWN_WAIT = new Set([
  'modules/proj/lib/agentTasks/eventTaskAppMatch4202.test.ts',
  // #8569: one comparison in its serve-role pin (does the horizon pass another database's holder, as a role with the
  // serve grants only), not a wait; the shared helper waits, it does not answer that.
  'modules/proj/api/graphql/schema/resolvers.teamEventHorizonPerDatabase8569.test.ts',
]);

describe('#6127 a test file that waits on the horizon by hand', () => {
  const byHand = files.filter((f) => handWritten(read(f))).map((f) => relative(root, f)).sort();

  it('uses settleTeamEventHorizon instead, unless it is named with its reason', () => {
    expect(byHand.filter((f) => !OWN_WAIT.has(f))).toEqual([]);
  });

  it('holds the horizon gate when it is named', () => {
    expect(byHand.filter((f) => !holdsGate(read(join(root, f))))).toEqual([]);
  });

  it('names only files that still wait by hand (a stale entry is removed, not kept)', () => {
    expect([...OWN_WAIT].filter((f) => !byHand.includes(f))).toEqual([]);
  });

  it('holds the horizon gate when it reads a forward feed and polls', () => {
    const self = relative(root, import.meta.filename);
    expect(files.filter((f) => pollsFeed(read(f)) && !holdsGate(read(f))).map((f) => relative(root, f)).filter((f) => f !== self)).toEqual([]);
  });
});
