/**
 * #5906: publish only a live, exactly-tested merge batch. The operator owns/trusts the checkout, receipts and git
 * configuration, including origin pointing at batch.repo. This is not a cryptographic attestation of ignored files.
 * No credential/ruleset management. Dry-run preserves delivery evidence; --verify-only recovers it without pushing.
 */
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readBuildState, verifyBuiltHead, writeTestState, TEST_STATE_FILE, PUSH_STATE_FILE, PUSH_ATTEMPT_FILE } from './merge-train-test.mjs';
export { PUSH_STATE_FILE, PUSH_ATTEMPT_FILE };
import { spawnRunner, list, inBlockedWindow, assertOriginIsRepo } from './merge-train.mjs';

// PUSH_STATE_FILE and PUSH_ATTEMPT_FILE are defined once in merge-train-test.mjs (`test` reads them too) and re-exported above.
// #6206: the attempt marker is written just before the irreversible push and never removed by this code. The verified receipt
// is deleted at that same boundary, so after "PUSH SUCCEEDED but verification/receipt failed" or "PUSH OUTCOME UNCONFIRMED"
// there is no receipt; the marker is how `test` still knows the batch may be on main.
export const VERIFICATION_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000]);
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const fail = message => { throw new Error(message); };
class PendingVerification extends Error {}
/** #5976: a fresh, successful read of origin/main showed the tested head is not on it. Definitive, unlike a failed or lagging read. */
class NotPublished extends Error {}

/** Keep actionable git/gh diagnostics, scrub credential-bearing URL/header/token forms, and bound printed output. */
export function safeDiagnostic(value) {
  return String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\b(https?|ssh):\/\/[^\s/]*@/gi, '$1://[REDACTED]@')
    .replace(/\bAuthorization:\s*(?:Basic|Bearer)\s+\S+/gi, 'Authorization: [REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|hdr_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)/g, '[REDACTED]')
    .replace(/\b((?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)[^\s&'"<>]+/gi, '$1[REDACTED]')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(0, 1000);
}
const diagnostic = r => { const s = safeDiagnostic(r.stderr); return s ? `: ${s}` : ''; };
function readJson(run, command, args) {
  const r = run(command, args);
  if (r.code !== 0) fail(`${command} verification/read failed (exit ${r.code})${diagnostic(r)}`);
  try { return JSON.parse(r.stdout); } catch { fail(`${command} verification/read returned invalid JSON${diagnostic(r)}`); }
}
function gitValue(run, worktree, args, label) {
  const r = run('git', ['-C', worktree, ...args]);
  if (r.code !== 0) fail(`${label} failed (exit ${r.code})${diagnostic(r)}`);
  return r.stdout.trim();
}
/** Caller inputs never become options/refspecs: publish only a validated immutable object, without force. */
export function guardedPushArgs(head) {
  if (!sha(head)) fail('invalid immutable push head');
  return ['push', 'origin', `${head}:refs/heads/main`];
}
function assertGreenResult(batch, r) {
  const expected = batch.merged.map(({ number, head }) => ({ number, head }));
  if (r?.version !== 1 || r.repo !== batch.repo || r.baseMain !== batch.base || r.batchHead !== batch.head ||
      r.suite !== 'PASS' || r.historical !== false || r.diagnostic !== false ||
      r.maxWorkers !== 12 || r.testSlot !== false || !Number.isFinite(r.wallSeconds) || r.wallSeconds < 0 ||
      !Array.isArray(r.failures) || r.failures.length || r.reason !== null ||
      JSON.stringify(r.prs) !== JSON.stringify(expected)) fail('test result is not a full green result for this exact live batch; rebuild and retest');
}
function closingIssues(run, batch) {
  const [owner, name] = batch.repo.split('/');
  return new Map(batch.merged.map(p => {
    const refs = readJson(run, 'gh', ['api', 'graphql', '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:100){nodes{url} pageInfo{hasNextPage}}}}}', '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${p.number}`]);
    const connection = refs?.data?.repository?.pullRequest?.closingIssuesReferences;
    if (refs.errors || !Array.isArray(connection?.nodes) || connection.pageInfo?.hasNextPage !== false) fail('closing issue verification data unreadable or truncated');
    return [p.number, connection.nodes.map(issue => {
      const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/([1-9]\d*)$/.exec(issue.url ?? '');
      if (!m || m[1].split('/').some(s => s === '.' || s === '..')) fail('closing issue verification URL unreadable');
      return { url: issue.url, endpoint: `repos/${m[1]}/issues/${m[2]}` };
    })];
  }));
}
function remoteHead(run, batch, label) {
  gitValue(run, batch.worktree, ['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], `${label} main fetch`);
  return gitValue(run, batch.worktree, ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'], `${label} main read`);
}
const pendingRead = fn => { try { return fn(); } catch (e) { throw new PendingVerification(e.message); } };

/** Retry only read/verification operations. A pending GitHub merge/issue update never repeats git push. */
async function verifyPublished(run, batch, closures, wait, { nothingPushed = false } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const remote = pendingRead(() => remoteHead(run, batch, 'post-push'));
      const ancestry = pendingRead(() => run('git', ['-C', batch.worktree, 'merge-base', '--is-ancestor', batch.head, remote]));
      // #5976: exit 1 is git's answer "not an ancestor", read from a fetch that just succeeded. With nothing pushed by this run there
      // is no lagging write to wait for, so say so at once; after our own push a lagging remote still gets the bounded retries.
      // Any other nonzero exit is a failed read and is always waited for, never taken for "unpublished".
      if (ancestry.code === 1 && nothingPushed) throw new NotPublished(`the batch head is not on origin/main (${remote}): this batch was never published, so there is nothing to verify; if a push of it was just attempted, read origin/main again later`);
      if (ancestry.code !== 0) throw new PendingVerification(`verifying pushed batch on remote main failed (exit ${ancestry.code})${diagnostic(ancestry)}`);
      const prs = [];
      for (const p of batch.merged) {
        const pr = pendingRead(() => readJson(run, 'gh', ['api', `repos/${batch.repo}/pulls/${p.number}`]));
        if (pr.head?.sha !== p.head) fail(`verification wrong: #${p.number} merged head differs from its recorded head`);
        if (pr.merged !== true || pr.merge_commit_sha == null) throw new PendingVerification(`#${p.number} is not yet reported merged`);
        if (!sha(pr.merge_commit_sha)) fail(`verification wrong: #${p.number} has an invalid merge commit SHA`);
        gitValue(run, batch.worktree, ['merge-base', '--is-ancestor', pr.merge_commit_sha, batch.head], `verifying #${p.number} merge commit in batch`);
        const closedIssues = [];
        for (const issue of closures.get(p.number)) {
          if (pendingRead(() => readJson(run, 'gh', ['api', issue.endpoint])).state !== 'closed') throw new PendingVerification(`closing issue is not yet closed: ${issue.url}`);
          closedIssues.push(issue.url);
        }
        prs.push({ number: p.number, head: p.head, mergeCommit: pr.merge_commit_sha, closedIssues, mergedAt: pr.merged_at });
      }
      return prs;
    } catch (e) {
      if (!(e instanceof PendingVerification)) throw e;
      if (attempt === VERIFICATION_DELAYS_MS.length) fail(`verification pending after ${attempt + 1} reads: ${e.message}`);
      await wait(VERIFICATION_DELAYS_MS[attempt]);
    }
  }
}
/** JSON to an exclusive temporary file in its own directory, then an atomic rename onto `name` (Slice 3's writer is schema-agnostic). */
function writeAtomicRecord(gitDir, name, record) {
  const staging = mkdtempSync(join(gitDir, 'merge-train-push-'));
  try {
    writeTestState(staging, record);
    renameSync(join(staging, TEST_STATE_FILE), join(gitDir, name));
  } finally { rmSync(staging, { recursive: true, force: true }); }
}
/**
 * The receipt already on disk when it is a verified one for exactly this batch and exactly these verified PRs; otherwise null.
 * The PR lists are compared by value (same order, same keys and values), not by their JSON text, so the order of a PR object's
 * keys does not decide it (#8001).
 */
function readKeptReceipt(gitDir, record) {
  let r;
  try { r = JSON.parse(readFileSync(join(gitDir, PUSH_STATE_FILE), 'utf8')); } catch { return null; }
  const same = r && r.version === 1 && r.verified === true && r.status === 'PUSHED' && r.repo === record.repo && r.baseMain === record.baseMain &&
    r.batchHead === record.batchHead && typeof r.pushedAt === 'string' && Number.isFinite(Date.parse(r.pushedAt)) &&
    isDeepStrictEqual(r.prs, record.prs);
  return same ? r : null;
}
const writePushReceipt = (gitDir, record) => writeAtomicRecord(gitDir, PUSH_STATE_FILE, record);
const writePushAttempt = (gitDir, record) => writeAtomicRecord(gitDir, PUSH_ATTEMPT_FILE, record);

export async function pushTrain({ worktree, operator, push = false, verifyOnly = false, run = spawnRunner, now = () => new Date(),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  checkReady = (r, repo, number, who, at) => list(r, { repo, prs: [number], operator: who, now: at })[0] }) {
  if (!operator) fail('push requires --operator');
  if (push && verifyOnly) fail('--push and --verify-only are mutually exclusive');
  const { state: batch, gitDir } = readBuildState(worktree, run);
  if (!/^[\w.-]+\/[\w.-]+$/.test(batch.repo) || batch.repo.split('/').some(s => s === '.' || s === '..')) fail('invalid batch repository');
  const lock = join(gitDir, 'merge-train-test.lock');
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (e) {
    if (e.code === 'EEXIST') fail('test/push already running or lock needs operator inspection');
    fail(`cannot acquire test/push lock: ${safeDiagnostic(e.message)}`);
  }
  let published = false, attempted = false;
  try {
    if (batch.historical || batch.diagnostic) fail('historical/diagnostic batches cannot be pushed');
    let result;
    try { result = JSON.parse(readFileSync(join(gitDir, TEST_STATE_FILE), 'utf8')); } catch { fail('test result missing or unreadable'); }
    assertGreenResult(batch, result);
    if (!await verifyBuiltHead(batch, run)) fail('worktree differs from the clean tested checkout');
    const clock = () => {
      const at = now();
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) fail('unreadable clock');
      return at;
    };
    const assertPushable = async () => {
      assertOriginIsRepo(run, worktree, batch.repo); // #6208: before the main fetch and again before the push
      const at = clock();
      if (inBlockedWindow(at)) fail('blocked push window: UTC :15 through :27; wait until :28');
      for (const p of batch.merged) {
        const row = await checkReady(run, batch.repo, p.number, operator, at.getTime());
        if (row?.status !== 'ELIGIBLE' || row.head !== p.head) fail(`#${p.number} is not ready at its tested head: ${safeDiagnostic(JSON.stringify(row?.reasons ?? []))}`);
        if (row.migration && !row.receipt) fail(`#${p.number} migration preflight receipt is missing`);
      }
      const current = remoteHead(run, batch, 'fresh');
      if (current !== batch.base) fail('main moved since the tested base; rebuild and retest, or use --verify-only if the batch was already published');
      gitValue(run, worktree, ['merge-base', '--is-ancestor', current, batch.head], 'tested head must descend from current main');
      if (!await verifyBuiltHead(batch, run)) fail('worktree differs from clean tested checkout before push');
      const checkedAt = clock();
      if (inBlockedWindow(checkedAt)) fail('blocked push window: UTC :15 through :27; wait until :28');
      return checkedAt;
    };
    if (!verifyOnly) await assertPushable();
    const closures = closingIssues(run, batch);
    const record = { version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, pushedAt: null, verified: false, recovered: verifyOnly, prs: [], status: 'DRY_RUN' };
    if (!verifyOnly) {
      // Final guard samples time/main after the slow closing-reference and eligibility reads.
      const checkedAt = await assertPushable();
      if (!push) return record; // Read-only attempts must not destroy a receipt the recorder has yet to consume.
      record.pushedAt = checkedAt.toISOString();
      // Invalidate only at the irreversible boundary. A failed actual push never leaves an older success in its place.
      writePushAttempt(gitDir, { version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, pushedAt: record.pushedAt });
      rmSync(join(gitDir, PUSH_STATE_FILE), { force: true });
      attempted = true;
      const outcome = run('git', ['-C', worktree, ...guardedPushArgs(batch.head)]);
      record.pushExitCode = outcome.code;
      if (outcome.code === 0) published = true;
      else {
        const detail = `git push exited ${outcome.code}${diagnostic(outcome)}`;
        try {
          const remote = remoteHead(run, batch, 'ambiguous push');
          const ancestry = run('git', ['-C', worktree, 'merge-base', '--is-ancestor', batch.head, remote]);
          if (ancestry.code === 1) throw new NotPublished(`a fresh read of origin main (${remote}) does not contain the tested head`);
          if (ancestry.code !== 0) fail(`remote does not confirm the pushed head (ancestry exit ${ancestry.code})${diagnostic(ancestry)}`);
          published = true; record.pushWarning = detail;
        } catch (e) {
          if (e instanceof NotPublished) throw new NotPublished(`${detail}; ${e.message}`);
          fail(`${detail}; ${e.message}`);
        }
      }
    }
    const verified = await verifyPublished(run, batch, closures, wait, { nothingPushed: verifyOnly });
    if (verifyOnly) {
      // GitHub's last merge timestamp is the recoverable publication evidence; never invent a fresh push time.
      const times = verified.map(p => Date.parse(p.mergedAt ?? ''));
      if (times.some(t => !Number.isFinite(t))) fail('verification requires readable GitHub merged_at timestamps to recover pushedAt');
      record.pushedAt = new Date(Math.max(...times)).toISOString();
      record.pushedAtSource = 'github-merged-at';
    }
    record.prs = verified.map(({ mergedAt, ...pr }) => pr);
    // #5976: a valid receipt of this very batch (same repo, base, head, verified PRs) is the better evidence, because it keeps the real
    // pushedAt and the push's exit code and warning; --verify-only returns it unchanged instead of rebuilding it from GitHub.
    if (verifyOnly) {
      const kept = readKeptReceipt(gitDir, record);
      if (kept) return { ...kept, receiptFile: join(gitDir, PUSH_STATE_FILE) };
    }
    record.verified = true; record.verifiedAt = clock().toISOString(); record.status = 'PUSHED';
    writePushReceipt(gitDir, record);
    return { ...record, receiptFile: join(gitDir, PUSH_STATE_FILE) };
  } catch (e) {
    if (e instanceof NotPublished && attempted) throw new Error(`PUSH NOT PUBLISHED; no receipt was written and the attempt marker stays: ${e.message}`);
    if (published) throw new Error(`PUSH SUCCEEDED but verification/receipt failed; use --verify-only to recover without pushing: ${e.message}`);
    if (attempted) throw new Error(`PUSH OUTCOME UNCONFIRMED; inspect remote main, use --verify-only to recover, do not blindly retry: ${e.message}`);
    throw e;
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export async function cli(argv, { execute = pushTrain, out = console.log, err = console.error } = {}) {
  let worktree, operator, mode = null;
  for (let i = 0; i < argv.length; i++) {
    if (['--worktree', '--operator'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      if (argv[i++] === '--worktree') worktree = argv[i]; else operator = argv[i];
    } else if (['--push', '--no-push', '--verify-only'].includes(argv[i])) {
      if (mode && mode !== argv[i]) { err('push modes are mutually exclusive'); return 2; }
      mode = argv[i];
    } else { err(`unknown or incomplete argument: ${argv[i]}`); return 2; }
  }
  if (!worktree || !isAbsolute(worktree)) { err('push requires an absolute --worktree'); return 2; }
  try { out(JSON.stringify(await execute({ worktree, operator, push: mode === '--push', verifyOnly: mode === '--verify-only' }), null, 2)); return 0; }
  catch (e) { err(e.message); return 1; }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await cli(process.argv.slice(2));
