/**
 * #5976 slice C: what the train prints of a failed command. Used by `push` (git and gh diagnostics) and `test` (the preparation
 * steps), so one definition decides what may leave the host in a message, a result file or a PR comment.
 */

/** The longest diagnostic printed, in characters. */
export const DIAGNOSTIC_LIMIT = 1000;

/** Terminal control sequences: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL` or `ESC \`) and two-character escapes. */
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
/** Control characters except tab and newline. */
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

/**
 * Keep actionable git/gh/pnpm diagnostics, scrub credential-bearing URL, header and token forms, and bound the output.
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
    // A header's whole value, whatever its scheme (`token`, `Basic`, `Bearer`, none), and cookies in either direction. `\b` also
    // matches after a hyphen, so `Proxy-Authorization:` and `Set-Cookie:` are these two rules.
    .replace(/\b(Authorization:)[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\b(Cookie:)[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(https?|ssh):\/\/[^\s/]*@/gi, '$1://[REDACTED]@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)/g, '[REDACTED]')
    // The name may carry a prefix (`NPM_TOKEN`, `GITHUB_TOKEN`, `DB_PASSWORD`): `_` is a word character, so `\btoken` alone misses them.
    .replace(/\b((?:[A-Za-z0-9]+[_-])*(?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)[^\s&'"<>]+/gi, '$1[REDACTED]')
    .trim();
  return tail ? text.slice(-DIAGNOSTIC_LIMIT).trim() : text.slice(0, DIAGNOSTIC_LIMIT).trim();
}
