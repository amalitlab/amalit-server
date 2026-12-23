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
const TOKENS = new RegExp(`${AFTER}(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|npm_[A-Za-z0-9]+|glpat-[A-Za-z0-9_-]+|xox[abposr]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16}|dckr_pat_[A-Za-z0-9_-]+|sk_(?:live|test)_[A-Za-z0-9]+|shp[a-z]{2}_[A-Za-z0-9]+|sq0[a-z]{3}-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]{20,}|SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}|ya29\\.[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*)`, 'g');
/**
 * A name that holds a secret: any identifier that CONTAINS one of these words, whatever sits before or after it (`PGPASSWORD`,
 * `accessToken`, `secretKey`, `aws_secret_access_key`, `NPM_TOKEN`, `token_value`).
 */
const SECRET_WORD = '(?:password|passwd|passphrase|token|secret|api[_-]?key|private[_-]?key|access[_-]?key|credential)';
/**
 * What a value may be: a quoted string (with spaces and escaped quotes, or unterminated to the end of the line) or one bare word.
 * A backslash takes the next character with it, so `"a\"b c"` is one value.
 */
const QUOTED = String.raw`"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'`;
const VALUE = `(?:${QUOTED}|["'][^\\n]*|[^\\s&'"<>,}]+)`;
/** A flag's value: a quoted string, or one that never closes (to the end of the line), so a quote does not hide the words after its first space; or one word. */
const FLAG_VALUE = `(?:${QUOTED}|["'][^\\n]*|\\S+)`;
/**
 * Whether a name (one identifier run, taken whole) is a secret's: it contains a secret word anywhere, or it ENDS in `pass`, `pwd` or
 * `_auth` at its start or after a separator (`db_pass`, `--pass`, `-pass`, `_auth`, `npm_config__auth`; not `passed`, `bypass`,
 * `compass`, `cwd` or `--pass-through`).
 */
const SECRET_WORD_TEST = new RegExp(SECRET_WORD, 'i');
const SHORT_NAME_TEST = /(?:^|[_-])(?:pass|pwd|_auth)$/i;
const isSecretName = (name) => SECRET_WORD_TEST.test(name) || SHORT_NAME_TEST.test(name);
/** A flag, and a name before `=` or `:` (a JSON key, `env[name]=`); each takes its identifier run whole, and a lookbehind keeps a match from starting inside a run. */
const FLAG_HEAD = '(?<![A-Za-z0-9-])(--?[A-Za-z0-9_-]+)\\s+';
const NAME_HEAD = '["\']?(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)["\']?\\]?\\s*[=:]\\s*';

/**
 * Redact the value after each secret name or flag. The name is tested in a function on the whole identifier run, so a long run of
 * separators or secret words costs its length once, where a pattern that looked for the word inside the run rescanned it from every
 * word (quadratic, on a tool's whole output). A name that is not a secret's does not consume its value, so a secret inside is found.
 */
function redactByName(text, head, value) {
  const find = new RegExp(head, 'g');
  const take = new RegExp(value, 'y');
  let out = '';
  let last = 0;
  let match;
  while ((match = find.exec(text))) {
    const end = match.index + match[0].length;
    find.lastIndex = end;
    if (!isSecretName(match[1])) continue;
    take.lastIndex = end;
    const found = take.exec(text);
    if (!found) continue;
    out += `${text.slice(last, end)}[REDACTED]`;
    last = end + found[0].length;
    find.lastIndex = last;
  }
  return out + text.slice(last);
}

/**
 * Keep actionable git/gh/pnpm diagnostics, scrub credential-bearing URL, header, key=value and token forms, and bound the output.
 *
 * The order matters. Terminal escapes and control characters are removed FIRST, so a token a terminal or a tool broke
 * with one (`ghp_ab<SOH>cdEFGH`) is whole again before it is matched and no tail of it survives. Redaction comes next, and
 * the bound last, so a secret is never cut in half by the bound and a cut never leaves a secret in front of it.
 *
 * `tail: true` keeps the LAST characters instead of the first: a failed install or build says why at its end.
 */
/** The userinfo of a URL in one whitespace-free word, up to the last `@` of the word. One scan per word, so a long run cannot cost more than its length. */
function redactUserinfo(word) {
  const scheme = /(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\//i.exec(word);
  if (!scheme) return word;
  const after = scheme.index + scheme[0].length;
  const at = word.lastIndexOf('@');
  if (at < after) return word;
  return `${word.slice(0, after)}[REDACTED]@${word.slice(at + 1)}`;
}

export function safeDiagnostic(value, { tail = false } = {}) {
  let text = String(value ?? '')
    .replace(ANSI, '')
    .replace(CONTROL, '')
    // A private key's body (PEM, OpenSSH, PGP), to its end line or to the end of the text. It runs FIRST: a key given as the value of a name or a flag (`password=-----BEGIN ...`) would otherwise keep its body, because the name's rule reads one word.
    .replace(/-----BEGIN\s+[A-Z\s]*?PRIVATE\s+KEY(?:\s+BLOCK)?-----[\s\S]*?(?:-----END\s+[A-Z\s]*?PRIVATE\s+KEY(?:\s+BLOCK)?-----|$)/g, '[REDACTED]')
    // A header's whole value, whatever its scheme (`token`, `Basic`, `Bearer`, none), as a header, an assignment or a JSON key.
    // `\b` also matches after a hyphen, so `Proxy-Authorization:` and `Set-Cookie:` are these two rules.
    .replace(/\b(Authorization["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\b(Cookie["']?\s*[:=])[^\n]*/gi, '$1 [REDACTED]')
    .replace(/\b(Authorization\s+(?:Basic|Digest|Token|Negotiate))\s+\S+/gi, '$1 [REDACTED]')
    .replace(/\bBearer(?:\s*[:=]\s*|\s+)\S+/gi, 'Bearer [REDACTED]')
    // A bare `Basic <base64>`: eight or more base64 characters with a digit, `+`, `/` or `=` in them, so prose (`Basic installation`)
    // stays; and a digit-less one of sixteen or more letters with at least three capitals, which prose does not have.
    .replace(/\bBasic\s+(?=[A-Za-z0-9+/]*[0-9+/=])[A-Za-z0-9+/]{8,}={0,2}/g, 'Basic [REDACTED]')
    .replace(/\bBasic\s+(?=(?:[a-z]*[A-Z]){3})[A-Za-z]{16,}={0,2}/g, 'Basic [REDACTED]')
    // The userinfo of any URL scheme (https, ssh, postgresql, redis, mongodb+srv, ...), up to the LAST `@` of the word, so a
    // password with an unencoded `/` or `@` is covered too.
    .replace(/\S+/g, redactUserinfo)
    .replace(TOKENS, '[REDACTED]');
  // A flag and its value after a space: `--password X`, `--password "two words"`, `--pass X`, `--db_pass X` (a quote does not hide its tail).
  text = redactByName(text, FLAG_HEAD, FLAG_VALUE);
  // `-u user:pass`, `--user=u:p`, `-p X` (but `-p 2222`, a port, and `-p --other-flag` stay).
  text = text
    .replace(new RegExp(`(^|\\s)(-u\\s+|--user(?:\\s+|=)|--proxy-user(?:\\s+|=))${FLAG_VALUE}`, 'g'), '$1$2[REDACTED]')
    .replace(new RegExp(`(^|\\s)(-p\\s+)(?!\\d+(?:\\s|$))(?!-)${FLAG_VALUE}`, 'g'), '$1$2[REDACTED]');
  // `name=value`, `name: value`, `"name": "value"`, `env[name]=value`: the value of a secret name.
  text = redactByName(text, NAME_HEAD, VALUE);
  // A signed URL's parameter, in a query string or not (`X-Amz-Signature` ends in `signature`; `X-Amz-Credential` and `X-Amz-Security-Token` are names with a secret word, the rule above).
  text = text.replace(/((?<![A-Za-z0-9])(?:sig|signature)=)[^\s&]+/gi, '$1[REDACTED]').trim();
  return tail ? text.slice(-DIAGNOSTIC_LIMIT).trim() : text.slice(0, DIAGNOSTIC_LIMIT).trim();
}
