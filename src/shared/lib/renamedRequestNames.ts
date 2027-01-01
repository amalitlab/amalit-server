/**
 * #4534 step 3: the server's own request headers are named `x-amalit-*` and its cookies `amalit_*` (`_amalit_csrf`). The
 * `x-hadron-*` and `hadron_*` name each one had before is still accepted, so existing clients and browsers keep working.
 *
 * ONE rule, at every door and for headers and cookies alike: the current name, when the request carries it, decides, even
 * when its value is empty or wrong; the former name is read only when the current one is absent. So a request that carries
 * both is treated exactly as if it carried the current name alone, and the pair reaches nothing a single name does not.
 * This is stricter than `readRenamedEnv`, where a blank value counts as unset: a credential that was sent and is bad must be
 * refused, never replaced by another one.
 *
 * Writing: the server sets only the current cookie, and every set or clear also expires the former one with the same
 * flags. A former cookie left beside a new one would answer again as soon as the new one ended (an earlier account, say).
 *
 * Counting (#7679): a read that falls back to a former name adds one to an in-process tally, kept here beside the rule so one
 * counter sees every read. It counts the surface and the name, from the closed lists below, and nothing else: never a value, a
 * user, a session, an address or a path, and a name outside the lists is no label, so a client cannot make one. A read of the
 * current name counts nothing, and a request that sends both counts as the current name. The tally is flushed as one log line
 * per name per interval (`telemetry/formerNameLine.ts`), never one per request. A failure in the counter is swallowed.
 *
 * This file is the only place that spells a former name; `renamedRequestNames4534.test.ts` holds that.
 */
import type { CookieOptions, Request, Response } from 'express';

/** The renamed headers, by the part after `x-amalit-` (the closed list the counter labels are taken from). */
export const RENAMED_HEADERS = ['session', 'client-id', 'memory-keys', 'operation-key'] as const;
export type RenamedHeader = (typeof RENAMED_HEADERS)[number];

/** The renamed cookies, by their current name (the closed list the counter labels are taken from). */
export const RENAMED_COOKIES = [
  'amalit_token', 'amalit_ceremony', 'amalit_pending_signin', 'amalit_act_confirmation', 'amalit_sign_in_account',
  'amalit_ceremony_browser', 'amalit_ceremony_browser_prev', 'amalit_ceremony_leg', 'amalit_ceremony_next',
  'amalit_grant_selection_signing', 'amalit_grant_signing', 'amalit_secret_reveal', 'amalit_secret_change', 'amalit_connect_bind', 'amalit_signing',
  '_amalit_csrf',
] as const;

/** Where a former name was read: a request header or a cookie. */
export type FormerNameSurface = 'header' | 'cookie';

/** The in-process tally: the former name (`x-hadron-session`, `hadron_token`) with its surface, to the reads that fell back to it. */
const tally = new Map<string, { surface: FormerNameSurface; name: string; count: number }>();
const KNOWN_FORMER: ReadonlySet<string> = new Set([
  ...RENAMED_HEADERS.map((h) => `header:${formerHeader(h)}`),
  ...RENAMED_COOKIES.map((c) => `cookie:${formerCookie(c)}`),
]);

/** One read fell back to the former `name`. Nothing is added for a name outside the closed lists, and a failure here is lost. */
function countFormerUse(surface: FormerNameSurface, name: string): void {
  try {
    const key = `${surface}:${name}`;
    if (!KNOWN_FORMER.has(key)) return;
    const entry = tally.get(key);
    if (entry) entry.count += 1;
    else tally.set(key, { surface, name, count: 1 });
  } catch {
    // The counter never fails a request.
  }
}

/** Take the tally and start it again from zero: one entry per former name that was read since the last take. */
export function takeFormerNameUse(): Array<{ surface: FormerNameSurface; name: string; count: number }> {
  const taken = [...tally.values()];
  tally.clear();
  return taken;
}

/** The name `x-amalit-<name>` had before. */
function formerHeader(name: RenamedHeader): string {
  return `x-hadron-${name}`;
}

/** The value of `x-amalit-<name>` when the request carries it, else of `x-hadron-<name>`, else undefined. */
export function readRenamedHeader(req: Pick<Request, 'headers'>, name: RenamedHeader): string | string[] | undefined {
  const current = req.headers[`x-amalit-${name}`];
  if (current !== undefined) return current;
  const former = req.headers[formerHeader(name)];
  if (former !== undefined) countFormerUse('header', formerHeader(name));
  return former;
}

/** A cookie's current name, one of {@link RENAMED_COOKIES}: a cookie missing from the list does not compile, so it cannot go uncounted. */
export type RenamedCookie = (typeof RENAMED_COOKIES)[number];

/** The name `cookie` had before: `hadron_token` for `amalit_token`. */
function formerCookie(cookie: RenamedCookie): string {
  return cookie.replace('amalit', 'hadron');
}

/** The first value of `name` in a raw `Cookie` header; `''` when it is sent empty, undefined when it is not sent. */
function rawCookie(header: string, name: string): string | undefined {
  for (const part of header.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

/** A cookie from the raw `Cookie` header, for a route that must not depend on the global parser. Empty reads as null. */
export function readRenamedCookie(req: Pick<Request, 'headers'>, cookie: RenamedCookie): string | null {
  const header = req.headers.cookie ?? '';
  const current = rawCookie(header, cookie);
  if (current !== undefined) return current || null;
  const former = rawCookie(header, formerCookie(cookie));
  if (former !== undefined) countFormerUse('cookie', formerCookie(cookie));
  return former || null;
}

/** A cookie from `req.cookies` (cookie-parser), for the routes mounted behind it. */
export function readRenamedParsedCookie(req: Pick<Request, 'cookies'>, cookie: RenamedCookie): unknown {
  const cookies = (req.cookies ?? {}) as Record<string, unknown>;
  if (cookie in cookies) return cookies[cookie];
  const former = formerCookie(cookie);
  if (former in cookies) countFormerUse('cookie', former);
  return cookies[former];
}

/** Clear one name. The options' lifetime is dropped: Express would otherwise use it in place of the past expiry. */
function expire(res: Response, name: string, options: CookieOptions): void {
  const { maxAge: _maxAge, expires: _expires, ...flags } = options;
  res.clearCookie(name, flags);
}

/** Expire the former name of `cookie`, with the flags the current one is set with. */
export function expireFormerCookie(res: Response, cookie: RenamedCookie, options: CookieOptions): void {
  expire(res, formerCookie(cookie), options);
}

/** Set the current cookie, then expire the former one. */
export function setRenamedCookie(res: Response, cookie: RenamedCookie, value: string, options: CookieOptions): void {
  res.cookie(cookie, value, options);
  expireFormerCookie(res, cookie, options);
}

/** Clear both names. */
export function clearRenamedCookie(res: Response, cookie: RenamedCookie, options: CookieOptions): void {
  expire(res, cookie, options);
  expireFormerCookie(res, cookie, options);
}
