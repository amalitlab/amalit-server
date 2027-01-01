/**
 * #7745 (F1, F2): a `Set-Cookie` header read as data, so a test compares what the cookie says and not the order it says it in.
 * `name`, `value`, then the attributes: a flag (`HttpOnly`, `Secure`) is `true`, a pair (`Path`, `SameSite`, `Max-Age`) its text.
 * Attribute names are compared case-insensitively, as a browser does.
 */
export interface ParsedSetCookie {
  name: string;
  value: string;
  attributes: Record<string, string | true>;
}

export function parseSetCookie(header: string): ParsedSetCookie {
  const [pair, ...rest] = header.split(';').map((part) => part.trim());
  const cut = pair!.indexOf('=');
  const attributes: Record<string, string | true> = {};
  for (const part of rest) {
    const eq = part.indexOf('=');
    if (eq === -1) attributes[part.toLowerCase()] = true;
    else attributes[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
  }
  return { name: pair!.slice(0, cut), value: pair!.slice(cut + 1), attributes };
}

/** Every `Set-Cookie` of a response, parsed, keyed by cookie name (a name set twice keeps the last). */
export function setCookiesByName(response: Response): Record<string, ParsedSetCookie> {
  return Object.fromEntries(response.headers.getSetCookie().map(parseSetCookie).map((cookie) => [cookie.name, cookie]));
}

/** What a cookie that is being expired says: an empty value and a date in 1970. */
export const EXPIRED_AT = 'Thu, 01 Jan 1970 00:00:00 GMT';
