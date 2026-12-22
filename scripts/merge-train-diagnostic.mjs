/**
 * #5976 slice C: what the train prints of a failed command. Used by `push` (git and gh diagnostics) and `test` (the preparation
 * steps), so one definition decides what may leave the host in a message, a result file or a PR comment.
 *
 * THE LIST OF FORMS IS CLOSED. A credential in a shape this file does not name is NOT redacted; the only limit that holds for
 * any text is the bound. Every shape found in a review is pinned in scripts/merge-train5976c.test.ts: add the next one there.
 */

/** The longest diagnostic printed, in characters. */
export const DIAGNOSTIC_LIMIT = 1000;

/** Terminal control sequences: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL` or `ESC \`) and two-character escapes. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** Control characters except tab and newline (C0, DEL and C1), and the invisible ones: zero-width and bidi marks, line and paragraph separators. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu;

/** A token shape's prefix may follow `_` or `-` (`NPM_ghp_...`), but not a letter or digit (`pnpm_` is not `npm_`). */
const AFTER = '(?<![A-Za-z0-9])';
const TOKENS = new RegExp(`${AFTER}(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|npm_[A-Za-z0-9]+|glpat-[A-Za-z0-9_-]+|xox[abposr]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16})`, 'g');
/** A name that holds a secret, with any prefix (`NPM_TOKEN`, `DB_PASSWORD`) and an optional quote on either side (`"token":`). */
const SECRET_NAME = '(?:[A-Za-z0-9]+[_-])*(?:password|passwd|token|secret|api[_-]?key)';

/**
 * Keep actionable git/gh/pnpm diagnostics, scrub credential-bearing URL, header, key=value and token forms, and bound the output.
 *
 * The order matters. Terminal escapes and control characters are removed FIRST, so a token a terminal or a tool broke
 * with one (`ghp_ab<SOH>cdEFGH`) is whole again before it is matched and no tail of it survives. Redaction comes next, and
 * the bound last, so a secret is never cut in half by the bound and a cut never leaves a secret in front of it.
 *
 * `tail: true` keeps the LAST characters instead of the first: a failed install or build says why at its end.
 */
export function safeDiagnostic(value, { tail = false } = {}) {
  const text = String(value ?? '')
    .replace(ANSI, '')
    .replace(CONTROL, '')
    // A header's whole value, whatever its scheme (`token`, `Basic`, `Bearer`, none), as a header, an assignment or a JSON key.
    // `\b` also matches after a hyphen, so `Proxy-Authorization:` and `Set-Cookie:` are these two rules.
    .replace(/\b(Authorization["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\b(Cookie["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    // The userinfo of any URL scheme (https, ssh, postgresql, redis, mongodb+srv, ...), up to the LAST `@` of the word, so a
    // password with an unencoded `/` or `@` is covered too.
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/\S*@/gi, '$1://[REDACTED]@')
    .replace(TOKENS, '[REDACTED]')
    // `--password X`: a flag and its value after a space (`--token=X` is the key=value rule below).
    .replace(/(--?(?:[A-Za-z0-9]+-)*(?:password|passwd|token|secret|api-?key)\s+)\S+/gi, '$1[REDACTED]')
    .replace(new RegExp(`\\b((?:["']?)${SECRET_NAME}["']?\\s*[=:]\\s*)["']?[^\\s&'"<>,}]+`, 'gi'), '$1[REDACTED]')
    .trim();
  return tail ? text.slice(-DIAGNOSTIC_LIMIT).trim() : text.slice(0, DIAGNOSTIC_LIMIT).trim();
}
