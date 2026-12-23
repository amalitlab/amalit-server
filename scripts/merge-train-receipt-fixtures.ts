/**
 * #5976 slice B (item 6): the receipt and result shapes of the merge train, and a fake world for `push`, named once so the
 * readers that judge them (`readBuildState` for the build receipt, `assertGreenResult` for the test result, `recordInputs` for
 * the push receipt) are pinned against the same values and neither guard is weakened to share a fixture. Every command is
 * simulated; no remote, credential or real push is involved, and the strings are synthetic.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

export const BASE = 'a'.repeat(40);
export const HEAD = 'b'.repeat(40);
export const PR_HEAD = 'c'.repeat(40);
export const REPO = 'amalitlab/hadron-server';
export const NOW = '2026-12-03T08:28:00Z';

export type Json = Record<string, unknown>;

/** A valid build receipt (`merge-train-build.json`) for one merged PR; `over` replaces fields, `undefined` deletes one. */
export function buildReceipt(worktree: string, over: Json = {}): Json {
  return withOver({ repo: REPO, base: BASE, head: HEAD, worktree, historical: false, diagnostic: false,
    merged: [{ number: 42, head: PR_HEAD, ref: 'worker/feature', commit: HEAD }], dropped: [] }, over);
}
/** A valid green test result (`merge-train-test.json`). */
export function testResult(over: Json = {}): Json {
  return withOver({ version: 1, repo: REPO, baseMain: BASE, batchHead: HEAD, historical: false, diagnostic: false, suite: 'PASS',
    wallSeconds: 10, failures: [], flaky: [], reason: null, maxWorkers: 12, testSlot: false, prs: [{ number: 42, head: PR_HEAD }], dropped: [] }, over);
}
/** A valid verified push receipt (`merge-train-push.json`), the shape `pushTrain` writes and `recordInputs` reads. */
export function pushReceipt(over: Json = {}): Json {
  return withOver({ version: 1, repo: REPO, baseMain: BASE, batchHead: HEAD, pushedAt: NOW, verified: true, recovered: false,
    prs: [{ number: 42, head: PR_HEAD, mergeCommit: HEAD, closedIssues: [`https://github.com/${REPO}/issues/7`] }],
    status: 'PUSHED', verifiedAt: NOW }, over);
}
function withOver(base: Json, over: Json): Json {
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

export interface World {
  dir: string; state: Json; result: Json; run: ReturnType<typeof vi.fn>; options: Json & { checkReady: ReturnType<typeof vi.fn>; wait: ReturnType<typeof vi.fn> };
  save: () => void; pushes: () => unknown[][]; cleanup: () => void;
  /** Where origin/main stands now; a `git push` moves it to HEAD unless `pushLands` is false. */
  set: (k: 'main' | 'pushExit' | 'pushLands' | 'ancestryExit' | 'fetchFails' | 'merged', v: unknown) => void;
}
const roots: string[] = [];
export const cleanWorlds = () => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); };

/** The worktree of one batch with fake git and gh: main at BASE, one PR (42) whose merge, closing issue and head all verify. */
export function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), 'mt5976b-')); roots.push(dir);
  const state = buildReceipt(dir), result = testResult();
  const save = () => { writeFileSync(join(dir, 'merge-train-build.json'), JSON.stringify(state)); writeFileSync(join(dir, 'merge-train-test.json'), JSON.stringify(result)); };
  save();
  const k = { main: BASE, pushExit: 0, pushLands: true, ancestryExit: null as number | null, fetchFails: false, merged: true };
  const run = vi.fn((cmd: string, args: string[]) => {
    const ok = (s = '') => ({ code: 0, stdout: s, stderr: '' });
    if (cmd === 'git') {
      const a = args.slice(2);
      if (a[0] === 'rev-parse' && a[1] === '--absolute-git-dir') return ok(dir);
      if (a[0] === 'rev-parse' && a[1] === 'HEAD') return ok(HEAD);
      if (a[0] === 'rev-parse') return ok(k.main);
      if (a[0] === 'status' || a[0] === 'ls-tree') return ok();
      if (a[0] === 'remote' && a[1] === 'get-url') return ok(`https://github.com/${REPO}.git\n`);
      if (a[0] === 'fetch') return k.fetchFails ? { code: 128, stdout: '', stderr: 'could not read from remote' } : ok();
      if (a[0] === 'merge-base') { // `--is-ancestor <a[2]> <a[3]>`: only the question "is the tested head on the remote?" can fail
        if (a[2] !== HEAD) return ok();
        if (k.ancestryExit !== null) return { code: k.ancestryExit, stdout: '', stderr: k.ancestryExit === 1 ? '' : 'fatal: read error' };
        return a[3] === HEAD ? ok() : { code: 1, stdout: '', stderr: '' };
      }
      if (a[0] === 'push') { if (k.pushLands) k.main = HEAD; return { code: k.pushExit, stdout: '', stderr: k.pushExit ? 'non-fast-forward' : '' }; }
    }
    if (cmd === 'gh') {
      if (args[1] === 'graphql') return ok(JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ url: `https://github.com/${REPO}/issues/7` }], pageInfo: { hasNextPage: false } } } } } }));
      if (args[1]?.includes('/pulls/')) return ok(JSON.stringify({ number: 42, merged: k.merged, head: { sha: PR_HEAD }, merge_commit_sha: k.merged ? HEAD : null, merged_at: NOW }));
      if (args[1]?.includes('/issues/')) return ok(JSON.stringify({ state: 'closed' }));
    }
    throw new Error(`unexpected command ${cmd} ${args.join(' ')}`);
  });
  const row = { number: 42, status: 'ELIGIBLE', head: PR_HEAD, migration: false, receipt: null, reasons: [] };
  const checkReady = vi.fn(() => row);
  const options = { worktree: dir, operator: 'Operator', run, checkReady, now: () => new Date(NOW), wait: vi.fn(async (_ms: number) => {}) };
  return { dir, state, result, run, options, save, cleanup: cleanWorlds,
    pushes: () => run.mock.calls.filter(([c, a]) => c === 'git' && (a as string[])[2] === 'push'),
    set: (key, v) => { (k as Record<string, unknown>)[key] = v; } };
}

/**
 * The same world with the production list -> collect -> classify chain behind `checkReady` instead of an injected row: a
 * migration PR whose receipt, Main SHA, hash and readiness reads are simulated. `kind` names the one thing that is wrong.
 */
export function realCollector(kind = 'valid'): World {
  const w = makeWorld(); const old = w.run.getMockImplementation() as (c: string, a: string[]) => unknown;
  const url = `https://github.com/${REPO}/pull/42`, dir = '20261201000000_composition', sql = 'SELECT 1;\n';
  const build = { id: 'build', handle: 'AT1', parentTaskId: 'root', status: 'STARTED', properties: {} };
  const completion = { id: 'completion', handle: 'AT1.1', parentTaskId: build.id, status: 'STARTED', assignee: { id: 'cm', name: 'Manager' }, properties: {} };
  const merge = { id: 'merge', handle: 'AT1.1.1', parentTaskId: completion.id, status: 'PENDING', createdBy: completion.assignee, assignee: { name: 'Operator' }, properties: {} };
  const ok = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: '' });
  w.run.mockImplementation((cmd: string, args: string[]) => {
    if (cmd === 'gh') {
      const path = args[1];
      if (path === `repos/${REPO}/pulls/42` && args.includes('--jq')) return ok({ draft: false, head: PR_HEAD, ref: 'worker/feature', state: 'clean', prState: 'open' });
      if (path === `repos/${REPO}/pulls/42/files?per_page=100`) return ok({ f: `prisma/migrations/${dir}/migration.sql` });
      if (path === `repos/${REPO}/issues/42/comments?per_page=100`) return ok({ id: 1, assoc: 'MEMBER', url: `${url}#issuecomment-1`, createdAt: '2026-12-03T08:00:00Z',
        body: `PROD PREFLIGHT RECEIPT — PASS\nPR: hadron-server#42 at ${PR_HEAD}\nMain: ${BASE}\nMigrations: ${dir} sha256 b4e0497804e46e0a0b0b8c31975b062152d551bac49c3c2e80932567b4085dcd` });
      if (path?.startsWith(`repos/${REPO}/contents/`)) return ok({ encoding: 'base64', content: Buffer.from(sql).toString('base64') });
      if (path === `repos/${REPO}/compare/main...${BASE}`) return ok({ status: 'behind', base: BASE, date: '2026-11-28T07:00:00Z' });
      if (path === `repos/${REPO}/git/trees/main:prisma/migrations`) return ok({ truncated: false, dirs: ['old'] });
      if (path === `repos/${REPO}/git/trees/${BASE}:prisma/migrations`) return ok({ truncated: false, dirs: ['old'] });
    }
    if (cmd === 'amalit') {
      if (args[1] === 'task' && args[2] === 'list') return ok({ tasks: args.includes('--parent') ? [completion] : args.includes('--source') ? [] : [build, completion, merge], hasMore: false });
      if (args[1] === 'events') return ok({ events: [{ type: args[args.indexOf('--type') + 1], payload: { head: PR_HEAD, pullRequest: url } }], hasMore: false });
      if (args[1] === 'pr') return ok({ ready: kind !== 'not ready', head: PR_HEAD, slots: [] });
    }
    return old(cmd, args) as never;
  });
  return w;
}
