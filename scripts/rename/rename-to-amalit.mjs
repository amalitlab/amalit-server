#!/usr/bin/env node
// Step 1 of the Hadron → Amalit rename of this repo (hadron-server#4534, Holger's rulings of 2026-12-20 recorded in
// hrn:node:hadronmemory.com:hadron-dev-team-shared:coordination:authorizations): the simple name changes only.
//
// The script is the change: reviewers read this file and its PROTECT list, and the diff is whatever it produces on the
// main of the moment. Re-run it after merging main instead of resolving conflicts in the renamed files by hand:
//
//   node scripts/rename/rename-to-amalit.mjs            # rewrite the tracked files in place
//   node scripts/rename/rename-to-amalit.mjs --check    # exit 1 and list the files it would still change
//   node scripts/rename/rename-to-amalit.mjs --report   # print the "hadron" tokens it leaves, by kind
//
// After a write, regenerate the MCP tool-surface golden (the tool descriptions' hashes change with their text):
//
//   UPDATE_TOOL_GOLDEN=1 pnpm -s vitest run src/modules/platform/mcp/server.sharedToolShapes2260.test.ts
//
// What it changes (outside the protected spans below):
//   - the product name "Hadron" as a word, everywhere (prose, comments, SDL and tool descriptions, messages, templates);
//   - code names with Hadron or hadron in them (`HadronMcpServer`, `hadronSession`, `hadronCreateNode`, …), in code
//     and in the strings that name them, so a rename and the strings that quote it stay in step;
//   - the lowercase words "hadron" and "hadron-server" inside comments and Markdown prose (strings keep them: a string
//     can be a contract, such as the JWT issuer, so later steps judge each one; data files are skipped for that reason);
//   - the tracked paths that carry one of those names (`hadronMcpServer.ts`, …).
//
// What it leaves, each for its own later step (PROTECT below): URNs and hadronmemory.com (the `ama:` scheme and the
// us.amalit.ai org root), `hadron_*` names (MCP tools and database objects), `HADRON_*` environment variables,
// `X-Hadron-*` headers and the `_hadron_csrf` cookie, signature and grant domain tags, every URL, package scopes,
// other repositories' names, the `.hadron/` sync folder, the Prisma model `HadronServer` and its `hadronServerId`
// fields (a schema change), prisma/migrations/ (applied migrations are never edited) and
// the other prisma/*.sql files (their function bodies must equal the migrations': a new migration changes both).

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const mode = process.argv.includes('--check') ? 'check' : process.argv.includes('--report') ? 'report' : 'write';

/** Paths never touched: applied migrations, lock files, the sync folder of another tool, IDE files, this script. */
const SKIP_PATH = [
  /^prisma\/migrations\//,
  /^prisma\/.*\.sql$/, // function bodies must equal the applied migrations' (the Migration Replay check); the database step's
  /(^|\/)pnpm-lock\.yaml$/,
  /^\.hadron\//,
  /^\.hadron-controller\.yaml$/,
  /^\.idea\//,
  /\.(json|tsv|csv)$/, // data: stored contracts, recorded output, fixtures whose copies in other repos match byte for byte
  /^scripts\/rename\//,
];

/** Files read as text; anything else (images, fonts, archives) is left alone. */
const TEXT_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|json|md|mdx|txt|ya?ml|sql|sh|graphql|gql|html|css|prisma|patch|toml|tsv|csv|env|example|conf|ini|dockerfile)$|(^|\/)(Dockerfile[^/]*|Makefile|README[^/]*|LICENSE[^/]*|\.[a-z]+rc)$/i;

/** Lines that are comments in code files (good enough: the result is type-checked and tested). */
const CODE_EXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|prisma|sh|patch|ya?ml|sql|graphql|gql|toml)$/i;
const PROSE_EXT = /\.(md|mdx|txt)$/i;

/**
 * Spans left exactly as they are. Order matters only for readability: every match of every pattern is protected.
 * Each line names the later step that owns it.
 */
const PROTECT = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)\]>}]+/g, //              every URL and connection string (later steps)
  /[\w~.-]*\/hadron-server\b[\w./-]*/g, //                  file-system paths on hosts (worktrees, checkouts)
  /\b(?:hrn|urn):[^\s'"`)\]>},;]+/g, //                     URNs (the ama: scheme, corpus v33)
  /[\w.-]*hadronmemory\.com[\w./:-]*/gi, //                  the domain and the URN org root (us.amalit.ai)
  /[\w.-]*hadrongraph\.io[\w./-]*/gi, //                    an old domain in fixtures
  /[A-Za-z0-9_.]*hadron_[A-Za-z0-9_]*/g, //                 MCP tools and database objects (hadron_read_node, hadron_test, …)
  /\bHADRON_[A-Z0-9_]*/g, //                                environment variables (AMALIT_* with fallback: later step)
  /\b[Xx]-[Hh]adron[\w-]*/g, //                             headers
  // Case variants of kept names: tests use them to pin a case-insensitive rule, so they change only with the name itself.
  /\.Hadron\b/g, //                                         `.hadron`, the reserved folder name
  /'Hadron'(?=, '\.Hadron')/g, //                           the same, as a [loc, folder] test pair
  /\bHadron-[A-Z][\w-]*/g, //                               Hadron-Server, Hadron-CLI, … (a repository or a slug)
  /`Hadron team task`/g, //                                 #7469's counter-example: the product name is not the old CLI
  /\bhadronCli\b/g, //                                       a key in every host's stored router config (#7469)
  /_hadron_csrf\w*/g, //                                    the cookie
  /\bhadron-[\w-]*(?:signature|terms|selection)[\w-]*/g, // signature and grant domain tags (dual verify: later step)
  /\bhadron-grant[\w-]*/g, //                               grant tags
  /@hadron[\w-]*(?:\/[\w.-]+)?/g, //                        package scopes (@hadron/controller, @hadron-memory/…)
  /\bhadrontool-[\w-]*/g, //                                the capability tool repositories (Babaya's rename)
  /\bhadron-(?!server\b)[a-z][\w-]*/g, //                   other repositories and names (hadron-cli, hadron-portal, …)
  /(?:^|[\s'"`(/])\.hadron\b[\w/.-]*/g, //                  the sync folder
  /\b(?:current)?[Hh]adronServer(?:Id|s)?\b/g, //           the Prisma model HadronServer and its fields (schema step)
  /\bhadron\.(?:example|dev|local|test)[\w.]*/g, //         fixture host names
  /\b[\w.]+\.hadron\.(?:local|test|example)[\w.]*/g,
];

/** Replacements applied outside protected spans, everywhere. */
const ALWAYS = [
  [/\b([Aa]) (?=Hadron\b)/g, '$1n '], //     "a Hadron login" → "an Amalit login"
  [/\bHadron(?=[A-Z][a-z])/g, 'Amalit'], //   HadronMcpServer → AmalitMcpServer
  [/(?<=[a-z0-9])Hadron\b/g, 'Amalit'], //     withHadron → withAmalit
  [/(?<=[a-z0-9])Hadron(?=[A-Z0-9])/g, 'Amalit'], // noHadronCliHint7381 → noAmalitCliHint7381
  [/\bHadron\b/g, 'Amalit'], //                the product name
  [/\bhadron(?=[A-Z])/g, 'amalit'], //         hadronCreateNode → amalitCreateNode
  [/\bHADRON\b/g, 'AMALIT'], //                the name in capitals (banners, log tags)
];

/**
 * Lowercase names, changed only in comments and prose. A string that holds one can be a contract that only looks like
 * text: the JWT issuer, the `[hadron-server]` commit marker, the `Merge hadron-server#N` task titles the merge train
 * matches, the telemetry service name. Each of those is a later step's own decision.
 */
const PROSE_ONLY = [
  [/\bhadron-server\b/g, 'amalit-server'],
  [/(?<![`\w./:@-])hadron(?![\w`./-])/g, 'amalit'], // not inside `code`, paths or names
];

/** Apply `rules` to `text` outside the protected spans. */
function rewrite(text, rules) {
  const keep = [];
  for (const re of PROTECT) for (const m of text.matchAll(re)) keep.push([m.index, m.index + m[0].length]);
  keep.sort((a, b) => a[0] - b[0]);
  let out = '';
  let at = 0;
  const free = (s) => rules.reduce((acc, [re, to]) => acc.replace(re, to), s);
  for (const [s, e] of keep) {
    if (e <= at) continue;
    if (s > at) out += free(text.slice(at, s));
    out += text.slice(Math.max(s, at), e);
    at = e;
  }
  return out + free(text.slice(at));
}

/** The comment part of one code line: from `//`, `#` or a block-comment marker to the end, or the whole line inside a block. */
function splitComment(line, inBlock, path) {
  const hashComments = /\.(sh|patch|ya?ml|toml)$/i.test(path);
  const sqlComments = /\.sql$/i.test(path);
  if (inBlock.value) {
    const end = line.indexOf('*/');
    if (end < 0) return [ '', line ];
    inBlock.value = false;
    return [line.slice(end + 2), line.slice(0, end + 2), true];
  }
  const t = line.trimStart();
  if (t.startsWith('*') || t.startsWith('///')) return ['', line];
  const marks = [];
  if (hashComments) { const i = line.search(/(^|\s)#/); if (i >= 0) marks.push(i); }
  else if (sqlComments) { const i = line.indexOf('--'); if (i >= 0) marks.push(i); }
  else {
    const i = line.search(/(^|[^:'"`\\])\/\//); if (i >= 0) marks.push(i);
    const b = line.indexOf('/*');
    if (b >= 0) { marks.push(b); if (line.indexOf('*/', b + 2) < 0) inBlock.value = true; }
  }
  if (!marks.length) return [line, ''];
  const at = Math.min(...marks);
  return [line.slice(0, at), line.slice(at)];
}

function renameText(path, text) {
  if (PROSE_EXT.test(path)) return rewrite(text, [...ALWAYS, ...PROSE_ONLY]);
  if (!CODE_EXT.test(path)) return rewrite(text, ALWAYS);
  const inBlock = { value: false };
  return text
    .split('\n')
    .map((line) => {
      const [code, comment, closed] = splitComment(line, inBlock, path);
      if (closed) return rewrite(comment, [...ALWAYS, ...PROSE_ONLY]) + rewrite(code, ALWAYS);
      return rewrite(code, ALWAYS) + rewrite(comment, [...ALWAYS, ...PROSE_ONLY]);
    })
    .join('\n');
}

/** A tracked path's new name, or the same path. Directories keep their names unless a part is a renamed code name. */
function renamePath(path) {
  return path
    .split('/')
    .map((part) => rewrite(part, [[/\bhadron(?=[A-Z])/g, 'amalit'], [/(?<=[a-z0-9])Hadron/g, 'Amalit']]))
    .join('/');
}

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const changed = [];
const moves = [];
const leftovers = new Map();

for (const path of files) {
  if (SKIP_PATH.some((re) => re.test(path)) || !TEXT_EXT.test(path)) continue;
  const before = readFileSync(path, 'utf8');
  const after = /hadron/i.test(before) ? renameText(path, before) : before;
  const to = renamePath(path);
  if (mode === 'report') {
    for (const m of after.matchAll(/[\w.:@/-]*hadron[\w.-]*/gi)) leftovers.set(m[0], (leftovers.get(m[0]) ?? 0) + 1);
    continue;
  }
  if (after !== before) changed.push(path);
  if (to !== path) moves.push([path, to]);
  if (mode === 'write') {
    if (after !== before) writeFileSync(path, after);
    if (to !== path) {
      if (existsSync(to)) throw new Error(`refusing to move ${path}: ${to} exists`);
      mkdirSync(dirname(to), { recursive: true });
      execFileSync('git', ['mv', path, to]);
    }
  }
}

if (mode === 'report') {
  for (const [tok, n] of [...leftovers].sort((a, b) => b[1] - a[1])) console.log(`${String(n).padStart(6)}  ${tok}`);
} else {
  console.log(`${mode === 'check' ? 'would change' : 'changed'} ${changed.length} files, ${mode === 'check' ? 'would move' : 'moved'} ${moves.length}`);
  for (const [a, b] of moves) console.log(`  ${a} -> ${b}`);
  if (mode === 'check' && (changed.length || moves.length)) {
    for (const p of changed) console.log(`  ${p}`);
    process.exit(1);
  }
}
