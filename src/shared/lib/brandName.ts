/**
 * amalit-server#8950 (slice d of #7110, QAIG = a): the product's brand name is the deployment's own setting, not a
 * constant. `AMALIT_BRAND_NAME` (the former `HADRON_BRAND_NAME` is read second, #4534), default `Amalit`.
 *
 * This file is the ONLY reader of the variable. Boot-time only: the value is read once per process and kept; there is
 * no per-request or per-tenant name, and nothing in the database holds it. A deployment sets its own value.
 *
 * The value is operator input, not trusted markup. `brandName()` returns it trimmed, with control, format and
 * line-separator characters removed, white space collapsed and the length bounded to {@link BRAND_NAME_MAX_LENGTH}
 * code points; a blank or empty value is the default, never a blank brand. The text surfaces are separate functions so
 * a caller picks the form its context needs:
 * - {@link brandName}: plain text (a mail subject, a Slack line, a WebAuthn `rp.name`);
 * - {@link brandNameHtml}: HTML-escaped (a mail body, a page);
 * - {@link brandNameJs}: the characters that go between the quotes of a JavaScript string literal.
 *
 * Not the brand, and not read from here: URN roots, host names, identifiers and MCP tool names, `hadron://` addresses,
 * package and repository names, `hrn:` and spec citations, the `X-Hadron-*` and `X-Amalit-*` headers, the passkey
 * `rp.id` (`PASSKEY_RP_ID`, the registrable domain, cor:aut:040:06) and the grant sentence the platform's act templates
 * write (cor:acl:140:02, a database row written at deploy).
 */

import { readRenamedEnv } from './renamedEnv.js';

export const DEFAULT_BRAND_NAME = 'Amalit';
export const BRAND_NAME_MAX_LENGTH = 64;

/** The value `raw` stands for: bounded, plain text, or the default when nothing printable is left. */
export function sanitizeBrandName(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const bounded = Array.from(cleaned).slice(0, BRAND_NAME_MAX_LENGTH).join('').trim();
  return bounded === '' ? DEFAULT_BRAND_NAME : bounded;
}

let cached: string | undefined;

/** The brand name as plain text. Read once per process. */
export function brandName(): string {
  cached ??= sanitizeBrandName(readRenamedEnv('BRAND_NAME'));
  return cached;
}

/** True when the deployment keeps the default, so the Amalit artwork (wordmarks, logo) still fits its pages. */
export function isDefaultBrandName(): boolean {
  return brandName() === DEFAULT_BRAND_NAME;
}

/** HTML-escape plain text for element content and double- or single-quoted attributes. */
export function escapeBrandHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The brand name for HTML text or an attribute. */
export function brandNameHtml(): string {
  return escapeBrandHtml(brandName());
}

/**
 * The brand name for the inside of a JavaScript string literal, either quote style, in a script file or an inline
 * script: backslash, both quotes, `<`, `>`, `&` and the line separators are written as `\uXXXX`.
 */
export function brandNameJs(): string {
  return brandName().replace(/[\\'"<>&\u2028\u2029]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** Test hook: forget the value read from the environment, so the next call reads it again. */
export function resetBrandNameForTests(): void {
  cached = undefined;
}
