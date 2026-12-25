/**
 * Server-version claim check (#7711), advisory.
 *
 * Each contract PR takes the next HADRON_SERVER_VERSION after main's (src/composition/mcp/deploymentInfo.ts) when it is
 * written, and nothing reserves the number, so two open PRs can claim one (#7530 with #7457; #7629 with #7641). This
 * check reads GitHub and fails a PR that changes the constant when
 *
 *   - its number is not above the one on the PR's base branch (it names the next free number), or
 *   - another open PR claims the same number (it names that PR).
 *
 * A PR that does not change the constant is not affected. A claim is an ADDED `export const HADRON_SERVER_VERSION`
 * line in a PR's patch of the file: the same reading as the finding
 * hrn:node:hadronmemory.com:hadron-server:findings:two-prs-claim-one-server-version, done in one place and paged.
 *
 * On `merge_group` there is no PR number, so the other-PR search is skipped: the group's head is compared with the
 * group's base only (a lower number fails; an unchanged or higher one passes).
 *
 * If GitHub cannot be read (an API error, a file entry with no patch, an unreadable constant) it says so and exits 1:
 * never a pass it did not earn.
 *
 * Needs a read token (GITHUB_TOKEN with contents: read and pull-requests: read) and no other privilege. Usage, from the
 * workflow: node scripts/check-server-version-claim.mjs. Exit: 0 pass, 1 a finding or an unreadable GitHub.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const VERSION_FILE = 'src/composition/mcp/deploymentInfo.ts';
// Anchored to the start of a line (the `m` flag, for a whole file): a comment or string that quotes the declaration is not it.
const CONST = /^export const HADRON_SERVER_VERSION = '(\d+\.\d+\.\d+)'/m;
const PAGE = 100;
const MAX_PAGES = 30;

export const versionFromSource = (text) => CONST.exec(String(text ?? ''))?.[1] ?? null;

/** The version a patch ADDS (a `+` line), or null. Context and removed lines are not claims. */
export function claimFromPatch(patch) {
  for (const l of String(patch ?? '').split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) {
      const v = CONST.exec(l.slice(1))?.[1];
      if (v) return v;
    }
  }
  return null;
}

export function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/** One minor above the highest of main's number and the open claims. */
export function nextFreeVersion(mainVersion, claims) {
  const top = [mainVersion, ...claims].reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
  const [maj, min] = top.split('.').map(Number);
  return `${maj}.${min + 1}.0`;
}

/**
 * The decision, with no I/O. `claim` is this PR's added number (null: it does not change the constant); `others` are the
 * other open PRs' claims; `mainVersion` is the number on the base branch (or the merge group's base).
 */
export function evaluate({ event, self, claim, mainVersion, others }) {
  if (claim === null) {
    return { ok: true, lines: ['This change does not change HADRON_SERVER_VERSION: nothing to check.'] };
  }
  if (compareVersions(claim, mainVersion) < 0 || (event !== 'merge_group' && compareVersions(claim, mainVersion) === 0)) {
    const next = nextFreeVersion(mainVersion, event === 'merge_group' ? [] : others.map((o) => o.claim).filter(Boolean));
    return { ok: false, lines: [`HADRON_SERVER_VERSION ${claim} is not above main's ${mainVersion}. Next free number: ${next}.`] };
  }
  if (event === 'merge_group') {
    return { ok: true, lines: [`HADRON_SERVER_VERSION ${claim} is above main's ${mainVersion}. (Merge group: no other-PR search.)`] };
  }
  const clash = others.filter((o) => o.number !== self && o.claim === claim);
  if (clash.length) {
    const next = nextFreeVersion(mainVersion, [claim, ...others.map((o) => o.claim).filter(Boolean)]);
    return {
      ok: false,
      lines: [`HADRON_SERVER_VERSION ${claim} is also claimed by open ${clash.map((o) => `#${o.number}`).join(', ')}. Next free number: ${next}.`],
    };
  }
  return { ok: true, lines: [`HADRON_SERVER_VERSION ${claim} is above main's ${mainVersion} and no other open PR claims it.`] };
}

class Unreadable extends Error {}

/** A PR's claim: every page of its files, the patch of the version file. A missing patch is unreadable, not "no claim". */
async function claimOfPr(api, repo, number) {
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const files = await api(`/repos/${repo}/pulls/${number}/files?per_page=${PAGE}&page=${page}`);
    for (const f of files) {
      if (f.filename !== VERSION_FILE) continue;
      if (typeof f.patch !== 'string') throw new Unreadable(`PR #${number} lists ${VERSION_FILE} without its patch`);
      return claimFromPatch(f.patch);
    }
    if (files.length < PAGE) return null;
  }
  throw new Unreadable(`PR #${number} has more than ${MAX_PAGES * PAGE} files`);
}

async function mainVersionAt(api, repo, ref) {
  const text = await api(`/repos/${repo}/contents/${VERSION_FILE}?ref=${encodeURIComponent(ref)}`);
  const v = versionFromSource(text);
  if (!v) throw new Unreadable(`no HADRON_SERVER_VERSION in ${VERSION_FILE} at ${ref}`);
  return v;
}

/** The GitHub read and the decision. `api(path)` returns parsed JSON, or the raw file text for a contents path. */
export async function run({ env, payload, api }) {
  const repo = env.GITHUB_REPOSITORY;
  const event = env.GITHUB_EVENT_NAME;
  try {
    if (event === 'merge_group') {
      const { base_sha: baseSha, head_sha: headSha } = payload.merge_group;
      const mainVersion = await mainVersionAt(api, repo, baseSha);
      const headVersion = await mainVersionAt(api, repo, headSha);
      return evaluate({ event, self: null, claim: headVersion === mainVersion ? null : headVersion, mainVersion, others: [] });
    }
    const { number, base } = payload.pull_request;
    const claim = await claimOfPr(api, repo, number);
    if (claim === null) return evaluate({ event, self: number, claim, mainVersion: '0.0.0', others: [] });
    const mainVersion = await mainVersionAt(api, repo, base.ref);
    const others = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const open = await api(`/repos/${repo}/pulls?state=open&per_page=${PAGE}&page=${page}`);
      for (const p of open) if (p.number !== number) others.push({ number: p.number, claim: await claimOfPr(api, repo, p.number) });
      if (open.length < PAGE) break;
    }
    return evaluate({ event, self: number, claim, mainVersion, others });
  } catch (e) {
    return { ok: false, lines: [`cannot read GitHub, so this check cannot pass: ${e instanceof Error ? e.message : String(e)}`] };
  }
}

function githubApi(token) {
  return async (path) => {
    const raw = path.startsWith(`/repos/`) && path.includes('/contents/');
    const res = await fetch(`https://api.github.com${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path.split('?')[0]}`);
    return raw ? res.text() : res.json();
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { GITHUB_TOKEN: token, GITHUB_EVENT_PATH: eventPath } = process.env;
  const result = !token || !eventPath
    ? { ok: false, lines: ['cannot read GitHub, so this check cannot pass: GITHUB_TOKEN or GITHUB_EVENT_PATH is missing'] }
    : await run({ env: process.env, payload: JSON.parse(readFileSync(eventPath, 'utf8')), api: githubApi(token) });
  for (const l of result.lines) console.log(result.ok ? l : `::error::${l}`);
  process.exit(result.ok ? 0 : 1);
}
