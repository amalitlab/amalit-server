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
 * This file is the only place that spells a former name; `renamedRequestNames4534.test.ts` holds that.
 */
import type { CookieOptions, Request, Response } from 'express';

export type RenamedHeader = 'session' | 'client-id' | 'memory-keys' | 'operation-key';

/** The value of `x-amalit-<name>` when the request carries it, else of `x-hadron-<name>`, else undefined. */
export function readRenamedHeader(req: Pick<Request, 'headers'>, name: RenamedHeader): string | string[] | undefined {
  const current = req.headers[`x-amalit-${name}`];
  return current !== undefined ? current : req.headers[`x-hadron-${name}`];
}

/** A cookie's current name: `amalit_token`, or `_amalit_csrf`. */
export type RenamedCookie = `amalit_${string}` | '_amalit_csrf';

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
  return (rawCookie(header, cookie) ?? rawCookie(header, formerCookie(cookie))) || null;
}

/** A cookie from `req.cookies` (cookie-parser), for the routes mounted behind it. */
export function readRenamedParsedCookie(req: Pick<Request, 'cookies'>, cookie: RenamedCookie): unknown {
  const cookies = (req.cookies ?? {}) as Record<string, unknown>;
  return cookie in cookies ? cookies[cookie] : cookies[formerCookie(cookie)];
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
