/**
 * amalit-server#8929 (S9) — the loops that keep this server's copy of the registry current: the directory (at boot and every 4
 * minutes, below the push route's 5-minute limit so a healthy server is never at its edge), the prefix length (at boot and daily), and
 * the feed (a pull at boot, and a check every minute that pulls after 15 minutes without word from the registry).
 *
 * Each start returns the function that ends the loop (the tests use it; the server never stops one). A pass that fails logs the code
 * only, and the next tick tries again. Each pass is safe if two servers run it together: it stores what the registry said.
 */
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { log } from '../../../shared/lib/log/index.js';
import { runJobPass } from '../../../shared/lib/telemetry/jobLine.js';
import { withSweepLock } from '../../../shared/lib/sweepLock.js';
import { refreshDirectory } from '../lib/directoryCopy.js';
import { pullFeed, pullFeedIfSilent } from '../lib/pullFeed.js';
import { runReissueUnderLock } from '../lib/reissue.js';
import { pollRehomes } from '../lib/rehome.js';
import { callRegistry } from '../lib/registryClient.js';
import { setPrefixLength } from '../lib/registryState.js';

/** #7100: the name of each loop's `job.pass` line and pass span (jobLine.ts). A pass that did nothing is counted in the metrics only. */
export const DIRECTORY_REFRESH_JOB = 'directory-refresh';
export const PREFIX_LENGTH_JOB = 'prefix-length';
export const FEED_PULL_JOB = 'feed-pull';
export const REISSUE_JOB = 'reissue-watch';
export const REHOME_JOB = 'rehome-poll';

export const DIRECTORY_REFRESH_INTERVAL_MS = 4 * 60 * 1000;
export const FEED_CHECK_INTERVAL_MS = 60 * 1000;
export const REISSUE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const REHOME_POLL_INTERVAL_MS = 10 * 60 * 1000;
export const PREFIX_LENGTH_INTERVAL_MS = 24 * 60 * 60 * 1000;

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
};

/** Runs `pass` at boot and every `everyMs`; a pass that is still running makes the next tick wait. */
function loop(event: string, everyMs: number, pass: () => Promise<void>): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await pass();
    } catch (error) {
      log.warn({ event: `fed.${event}.failed`, code: codeOf(error) }); // the code only: no identity id travels in a log line
    } finally {
      running = false;
    }
  };
  const boot = setTimeout(() => { void tick(); }, 0);
  const every = setInterval(() => { void tick(); }, everyMs);
  boot.unref?.();
  every.unref?.();
  return () => { clearTimeout(boot); clearInterval(every); };
}

export function startDirectoryLoop(db: PrismaClient): () => void {
  return loop('directory', DIRECTORY_REFRESH_INTERVAL_MS, async () => {
    await runJobPass(DIRECTORY_REFRESH_JOB, async () => { await refreshDirectory(db); }, { didWork: () => false });
  });
}

export function startPrefixLengthLoop(db: PrismaClient): () => void {
  return loop('prefix_length', PREFIX_LENGTH_INTERVAL_MS, async () => {
    await runJobPass(PREFIX_LENGTH_JOB, async () => {
      const info = await callRegistry((c) => c.info());
      await setPrefixLength(db, info.prefixLength);
    }, { didWork: () => false });
  });
}

/** Under a sweep lock: two servers of one deployment do not pull together. Both pulls are safe: `applyChanges` writes nothing for a change at or below the cursor, under a lock on the state row, so a change that arrives late cannot undo a newer one. */
export function startFeedLoop(db: PrismaClient): () => void {
  // The boot pull is repeated each minute until one has run: a failed boot pull must not leave the catch-up to the 15-minute silence rule.
  let booted = false;
  return loop('feed', FEED_CHECK_INTERVAL_MS, async () => {
    await runJobPass(FEED_PULL_JOB, () => withSweepLock('registry-feed', async () => {
      if (!booted) { await pullFeed(db); booted = true; return true; }
      return pullFeedIfSilent(db);
    }), {
      lockHeld: (result) => !result.ran,
      didWork: (result) => result.ran && result.value,
    });
  });
}

/** amalit-server#8938: one step of a reissue every five minutes, under a sweep lock so two hosts do not send the same lists together. */
export function startReissueLoop(db: PrismaClient): () => void {
  return loop('reissue', REISSUE_CHECK_INTERVAL_MS, async () => {
    await runJobPass(REISSUE_JOB, () => runReissueUnderLock(db), {
      lockHeld: (result) => !result.ran,
      didWork: (result) => result.ran && result.value.step !== 'idle' && result.value.step !== 'skipped',
    });
  });
}

/** amalit-server#8938: asks the registry again, every ten minutes, for the rehomes people asked for. */
export function startRehomeLoop(db: PrismaClient): () => void {
  return loop('rehome', REHOME_POLL_INTERVAL_MS, async () => {
    await runJobPass(REHOME_JOB, () => withSweepLock('registry-rehome', () => pollRehomes(db)), {
      lockHeld: (result) => !result.ran,
      didWork: (result) => result.ran && result.value.asked > 0,
    });
  });
}
