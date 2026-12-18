/**
 * Own-host gate (#7110).
 *
 * The server names no host of its own in code: whoever runs it has their own domain, so every address it emits comes from
 * configuration (`BASE_URL`, `FRONTEND_URL`, `EMAIL_FROM`, ...; `docs/engineering/environment-variables.md`). A fixed
 * host sends another operator's users, mail and links to us, and it breaks for everyone when the domain changes.
 *
 * ## What counts
 *
 * One of OWN_DOMAINS used as a HOST: after `//`, after `@`, as the parent of a subdomain (`${sub}.` too), as a quoted
 * string that is the domain or starts with it (a leading dot, a `:<port>`, a `/path` or a `${...}` may follow), or
 * escaped in a regular expression. Comments count too: an example is what the next author copies.
 *
 * An organization's root inside a URN (`hrn:node:<domain>:...`) is an identifier, not a host, and does not count; a URN in
 * the path of a link is read the same way, so only the link's own host decides.
 *
 * ## Scope
 *
 * `src/`, without the generated client and without tests: a test may use any host as sample data, it emits nothing.
 * The count is zero, so there is no baseline file and no exemption: a new hit is configuration that is missing.
 *
 * Run: node scripts/check-own-hosts.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The old product domains and the company's own (the contact form's removed default was at the latter). */
export const OWN_DOMAINS = ['hadronmemory.com', 'hadrongraph.io', 'baragaun.com'];

const domains = (dot) => `(?:${OWN_DOMAINS.map((d) => d.replaceAll('.', dot)).join('|')})`;
const DOMAIN = domains('\\.');
// `own\.com` in a regex literal, `own\\.com` in a string: a URN never escapes its dots.
const ESCAPED = domains('\\\\+\\.');
const HOST = new RegExp(
  [
    `(?://|@|[a-z0-9}-]\\.)${DOMAIN}(?![a-z0-9-]|\\.[a-z0-9])`,
    // Group 1 is the quote: the one shape a comment may hold, where a quoted domain is an organization's name.
    `(['"\`])\\.?${DOMAIN}(?=\\1|:\\d|/|\\$\\{)`,
    `${ESCAPED}(?![a-z0-9-])`,
  ].join('|'),
  'gi',
);
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/;

/** The 1-based lines of `source` that name one of our domains as a host. */
export function scanSource(source) {
  return source.split('\n').flatMap((text, i) => {
    // In prose a quoted bare domain is an organization's name; in code it is a host or a cookie domain. Every match
    // on the line is weighed, so an exempt one cannot hide a real host after it (Joran F4, #7153).
    const comment = COMMENT_LINE.test(text);
    const flagged = [...text.matchAll(HOST)].some((hit) => !(hit[1] && comment));
    return flagged ? [{ line: i + 1, text: text.trim() }] : [];
  });
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (path.split(sep).join('/') !== 'src/generated' && !['test', '__fixtures__'].includes(entry)) yield* sourceFiles(path);
    } else if (/\.[cm]?[jt]sx?$/.test(entry) && !/\.test\.[cm]?[jt]sx?$/.test(entry)) yield path;
  }
}

/** Every hit in the tree, as `path:line: text`. Run from the repository root. */
export function scanTree(root = 'src') {
  return [...sourceFiles(root)].flatMap((path) => scanSource(readFileSync(path, 'utf8')).map((h) => `${path}:${h.line}: ${h.text}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hits = scanTree();
  if (hits.length) {
    console.error(`${hits.length} place(s) in src/ name a host of our own. Read it from configuration instead (#7110):\n${hits.join('\n')}`);
    process.exit(1);
  }
  console.log('No host of our own is named in src/.');
}
