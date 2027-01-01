/**
 * amalit-server#8929 (S9, item 4) — pulling the registry's change feed from the cursor.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { applyChanges } from './applyChange.js';
import { ensureFeedCursor } from './feedCursor.js';
import { callRegistry } from './registryClient.js';
import { FEED_SILENCE_SECONDS, readRegistryState, registryStateAges, setFeedCursor, touchRegistryWord } from './registryState.js';

/** The registry's page: an answer of this many changes may be followed by more. */
export const FEED_PAGE = 1000;

/**
 * From the cursor: applies **every change in the answer, in order, whatever numbers are missing between them** (`seqStep` is for pushed
 * changes only: after a registry restore the feed's number is raised, so `last` can be higher than the newest change, and a missing number was
 * never issued or was lost). A full page is followed by another request. Otherwise, only after every change in the answer has been applied, the
 * cursor is set to that answer's `last` if it is higher, and the pull stops. If applying a change fails the cursor stays at the last one
 * applied; the cursor never moves down. Throws when the registry cannot be reached.
 *
 * With `signal` (amalit-server#10020: the pull after a suspend, under a time limit), aborting it ends the request on the wire, an answer
 * that still arrives is not applied, and no further page is asked for; a change already applied stays applied, and the rest is the next pull's or the push's.
 * An `applyChanges` already running when the signal aborts is not stopped: it finishes the answer in hand, which is harmless, since each change
 * is applied under the state-row lock and a change at or below the cursor writes nothing.
 */
export async function pullFeed(db: PrismaClient, opts: { signal?: AbortSignal } = {}): Promise<void> {
  await ensureFeedCursor(db);
  for (;;) {
    opts.signal?.throwIfAborted();
    const cursor = Number((await readRegistryState(db))?.feedCursor ?? 0);
    const answer = await callRegistry((c) => c.changes(cursor), { signal: opts.signal });
    // An answer that arrives after the abort is not applied: the caller has given up on this pull.
    opts.signal?.throwIfAborted();
    const changes = answer.changes ?? [];
    await applyChanges(db, changes);
    // The word counts as heard only once the answer is applied: a pull whose apply fails must leave the feed silent, so the next check pulls again.
    await touchRegistryWord(db);
    if (changes.length >= FEED_PAGE) {
      const moved = Number((await readRegistryState(db))?.feedCursor ?? 0);
      if (moved <= cursor) throw new Error('the feed answered a full page that did not move the cursor');
      continue;
    }
    await setFeedCursor(db, BigInt(answer.last));
    return;
  }
}

/** Pulls when the registry has been silent for 15 minutes, or never heard from. Answers whether it pulled. */
export async function pullFeedIfSilent(db: PrismaClient, silenceSeconds: number = FEED_SILENCE_SECONDS): Promise<boolean> {
  const { wordAgeSeconds } = await registryStateAges(db);
  if (wordAgeSeconds !== null && wordAgeSeconds <= silenceSeconds) return false;
  await pullFeed(db);
  return true;
}
