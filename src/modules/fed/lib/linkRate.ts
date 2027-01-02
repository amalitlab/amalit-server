/**
 * amalit-server#8931 (S7): at most 10 links an hour per account. A choice the plan does not make (the number is the issue's).
 *
 * In memory, per host: `buildAuthRateAdmission` is an Express step before a route, and `issueAccountLink` is a GraphQL field, so
 * it does not fit; the shared limiter's classes are a closed table (#9611) that this slice does not extend. A server with several
 * hosts allows up to ten links an hour on each, which is still a hard bound on what one account can mint, and every link needs a
 * fresh sign-in first. A slot is taken before the link is built and given back when none was issued, so a refused call costs nothing
 * and two simultaneous calls cannot both take the last slot.
 */
import { GraphQLError } from 'graphql';

export const LINKS_PER_HOUR = 10;
export const LINK_RATE_WINDOW_MS = 60 * 60_000;

const taken = new Map<string, number[]>();
/** Accounts that never come back would stay until restart: past this many, a call drops every expired entry. */
const SWEEP_ABOVE = 1000;

function live(taken: Map<string, number[]>, userId: string, now: number): number[] {
  const kept = (taken.get(userId) ?? []).filter((at) => now - at < LINK_RATE_WINDOW_MS);
  if (kept.length === 0) taken.delete(userId);
  else taken.set(userId, kept);
  return kept;
}

/** Takes one of the account's slots, or refuses `RATE_LIMITED` with the seconds until the oldest one frees. Returns the release. */
export function takeLinkSlot(userId: string, now: number = Date.now()): () => void {
  return take(taken, LINKS_PER_HOUR, userId, now);
}

/** amalit-server#8938: at most 5 rehome requests an hour per account, held the same way. */
export const REHOMES_PER_HOUR = 5;
const rehomes = new Map<string, number[]>();

export function takeRehomeSlot(userId: string, now: number = Date.now()): () => void {
  return take(rehomes, REHOMES_PER_HOUR, userId, now);
}

function take(taken: Map<string, number[]>, perHour: number, userId: string, now: number): () => void {
  if (taken.size > SWEEP_ABOVE) for (const id of [...taken.keys()]) live(taken, id, now);
  const kept = live(taken, userId, now);
  if (kept.length >= perHour) {
    const retryAfterSeconds = Math.max(1, Math.ceil((kept[0]! + LINK_RATE_WINDOW_MS - now) / 1000));
    throw new GraphQLError('Too many requests.', { extensions: { code: 'RATE_LIMITED', retryAfterSeconds } });
  }
  taken.set(userId, [...kept, now]);
  return () => {
    const list = taken.get(userId);
    const at = list?.indexOf(now);
    if (list && at !== undefined && at >= 0) list.splice(at, 1);
    if (list && list.length === 0) taken.delete(userId);
  };
}

export function resetLinkRateForTests(): void {
  taken.clear();
  rehomes.clear();
}
