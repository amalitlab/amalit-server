/**
 * amalit-server#8929 (S9, item 5) — `POST /fed/push`: where the registry posts the changes of its feed, as signed tokens. No session and
 * no cookie: the tokens' signatures are the authentication. The path is the address this server's admin gives Amalit as its push address.
 *
 * The answer is the same whether this server holds an id or not, and it says nothing about an id.
 */
import type { Express, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { RegistryClientError, stepOf, verifyChange, type Directory, type VerifiedChange } from '@amalit/registry-client';
import { db } from '../../../shared/integrations/db/client.js';
import { log } from '../../../shared/lib/log/index.js';
import { activeRegistryConfig } from '../../../shared/lib/registryConfig.js';
import { applyChanges } from '../lib/applyChange.js';
import { CopiesStale, directoryCopy, refreshDirectory, refreshForUnknownKid } from '../lib/directoryCopy.js';
import { ensureFeedCursor } from '../lib/feedCursor.js';
import { pullFeed } from '../lib/pullFeed.js';
import { readRegistryState, touchRegistryWord } from '../lib/registryState.js';

/** A push applies only on a directory copy this young (seconds); an older one is fetched first (registry#1, R14). */
export const PUSH_MAX_COPY_AGE_SECONDS = 300;
/** Choice (not in the plan): the number; the plan says "limited per client address". */
export const PUSH_CALLS_PER_MINUTE = 120;
const MAX_TOKENS = 100;

class Unauthorized extends Error {}

const cursorOf = async (): Promise<number> => Number((await readRegistryState(db))?.feedCursor ?? 0);

function tokensOf(body: unknown): string[] | null {
  const changes = (body as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > MAX_TOKENS) return null;
  return changes.every((t) => typeof t === 'string' && t.length > 0) ? (changes as string[]) : null;
}

/** The copy of the directory the push is judged on: at most 5 minutes old, or fetched now. Throws when the fetch fails. */
async function currentDirectory(): Promise<Directory> {
  try {
    return await directoryCopy(db, PUSH_MAX_COPY_AGE_SECONDS);
  } catch (error) {
    if (!(error instanceof CopiesStale)) throw error;
    return refreshDirectory(db);
  }
}

async function handlePush(req: Request, res: Response): Promise<void> {
  const config = activeRegistryConfig();
  if (!config) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const tokens = tokensOf(req.body);
  if (!tokens) {
    res.status(400).json({ error: 'Body must be { "changes": [1 to 100 tokens] }.' });
    return;
  }
  try {
    let directory = await currentDirectory();
    // Every token is verified before any is applied: a push is all or nothing, so a bad last token moves no cursor.
    const verified: VerifiedChange[] = [];
    for (const token of tokens) {
      try {
        verified.push(await verifyChange(token, directory.registryKeys, { issuer: config.url }));
      } catch (error) {
        // Only a token that does not verify is the registry's to hear as 401. Anything else is this server's own fault (a network error, a bug)
        // and goes to the 503 below, so the registry keeps retrying.
        if (!(error instanceof RegistryClientError) || error.code !== 'CHANGE_INVALID') throw error;
        if (!error.unknownKid) throw new Unauthorized();
        // The registry may have a key this copy lacks: fetch the directory (limited) and read the token again.
        const fresh = await refreshForUnknownKid(db);
        if (!fresh) throw new Unauthorized();
        directory = fresh;
        try {
          verified.push(await verifyChange(token, directory.registryKeys, { issuer: config.url }));
        } catch {
          throw new Unauthorized();
        }
      }
    }

    await ensureFeedCursor(db);
    let cursor = await cursorOf();
    // Whether this push made the server learn anything: a change applied, or a pull that answered. A push of tokens the server already has
    // (a retry, or a validly signed old token replayed by a peer: every joined server gets every token) is no word from the registry.
    let progressed = false;
    for (const change of verified) {
      const step = stepOf(change, cursor);
      if (step === 'skip') continue;
      progressed = true;
      // `stepOf` answers `apply` only for a real change; a no-op is `skip` or `gap`.
      if (step === 'apply' && change.change !== 'noop') {
        await applyChanges(db, [change]);
        cursor = change.seq;
        continue;
      }
      // A gap (or a no-op ahead of the cursor): the feed has what was missed, and the pull applies everything up to its `last`.
      await pullFeed(db);
      cursor = await cursorOf();
    }
    const newest = Math.max(...verified.map((c) => c.seq));
    if (cursor < newest) throw new Error('the cursor did not reach the push');
    if (progressed) await touchRegistryWord(db);
    res.status(204).end();
  } catch (error) {
    if (error instanceof Unauthorized) {
      res.status(401).json({ error: 'A change token is not valid.' });
      return;
    }
    // The code only: a log line here must never carry an identity id.
    const shape = error as { code?: unknown; extensions?: { code?: unknown } } | null;
    log.warn({ event: 'fed.push.failed', code: typeof shape?.code === 'string' ? shape.code : typeof shape?.extensions?.code === 'string' ? shape.extensions.code : 'UNKNOWN' });
    res.status(503).json({ error: 'Not applied. Try again.' });
  }
}

/** Mounts `POST /fed/push`. The limit is per client address (`req.ip`, which `applyTrustProxy` decides). */
export function mountPushRoutes(app: Express): void {
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: PUSH_CALLS_PER_MINUTE,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limit_exceeded' },
  });
  app.post('/fed/push', limiter, (req, res) => { void handlePush(req, res); });
}
