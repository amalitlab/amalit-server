/**
 * #7711 — the advisory check that two open PRs do not claim one HADRON_SERVER_VERSION.
 *
 * The comparison logic (`evaluate`) and the GitHub read (`run`, with an injected API function) are the code the workflow
 * runs. Every API answer below is a synthetic fixture; nothing here reaches GitHub.
 */
import { describe, it, expect } from 'vitest';
import {
  versionFromSource,
  claimFromPatch,
  compareVersions,
  nextFreeVersion,
  evaluate,
  run,
} from './check-server-version-claim.mjs';

const line = (v: string) => `export const HADRON_SERVER_VERSION = '${v}';`;
const patch = (from: string, to: string) => `@@ -744,3 +744,3 @@\n context\n-${line(from)}\n+${line(to)}\n context`;

describe('reading a version', () => {
  it('reads the constant from the source file', () => {
    expect(versionFromSource(`// x\n${line('0.130.0')}\nexport const OTHER = 1;`)).toBe('0.130.0');
    expect(versionFromSource('export const OTHER = 1;')).toBeNull();
  });
  it('reads a claim only from an ADDED line of a patch, never from context or a removed line', () => {
    expect(claimFromPatch(patch('0.130.0', '0.131.0'))).toBe('0.131.0');
    expect(claimFromPatch(` ${line('0.130.0')}\n-${line('0.129.0')}`)).toBeNull();
    expect(claimFromPatch('')).toBeNull();
    expect(claimFromPatch(undefined)).toBeNull();
  });
  it('an added comment that quotes the declaration is not a claim', () => {
    expect(claimFromPatch(`@@ -1,1 +1,2 @@\n context\n+// was: ${line('0.131.0')}`)).toBeNull();
    expect(claimFromPatch(`@@ -1,1 +1,2 @@\n context\n+ * ${line('0.131.0')}`)).toBeNull();
    expect(claimFromPatch(`@@ -1,1 +1,2 @@\n context\n+const doc = "${line('0.131.0')}";`)).toBeNull();
  });
  it('a comment that quotes the declaration does not hide the real one, in a patch or in a file', () => {
    expect(claimFromPatch(`@@ -1,1 +1,3 @@\n+// was: ${line('0.999.0')}\n+${line('0.131.0')}`)).toBe('0.131.0');
    expect(versionFromSource(`// was: ${line('0.999.0')}\n${line('0.130.0')}`)).toBe('0.130.0');
    expect(versionFromSource(`/*\n * ${line('0.999.0')}\n */\n${line('0.130.0')}`)).toBe('0.130.0');
    expect(versionFromSource(`// only a comment: ${line('0.999.0')}`)).toBeNull();
  });
  it('orders versions numerically, not as text', () => {
    expect(compareVersions('0.131.0', '0.130.0')).toBeGreaterThan(0);
    expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('0.130.0', '0.130.0')).toBe(0);
  });
  it('names the next free number: one minor above the highest of main and the open claims', () => {
    expect(nextFreeVersion('0.130.0', [])).toBe('0.131.0');
    expect(nextFreeVersion('0.130.0', ['0.131.0', '0.133.0'])).toBe('0.134.0');
  });
});

describe('evaluate (pull_request)', () => {
  const base = { event: 'pull_request' as const, self: 10, mainVersion: '0.130.0' };
  it('a PR that does not change the constant is not affected', () => {
    const r = evaluate({ ...base, claim: null, others: [{ number: 11, claim: '0.130.0' }] });
    expect(r.ok).toBe(true);
    expect(r.lines.join('\n')).toMatch(/does not change/);
  });
  it('a number equal to main fails and names the next free number', () => {
    const r = evaluate({ ...base, claim: '0.130.0', others: [] });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toContain('0.131.0');
  });
  it('a number below main fails', () => {
    expect(evaluate({ ...base, claim: '0.129.0', others: [] }).ok).toBe(false);
  });
  it('a number above main with no other claim passes', () => {
    expect(evaluate({ ...base, claim: '0.131.0', others: [{ number: 12, claim: '0.132.0' }, { number: 13, claim: null }] }).ok).toBe(true);
  });
  it('another open PR claiming the same number fails and is named, with the next free number above every claim', () => {
    const r = evaluate({ ...base, claim: '0.131.0', others: [{ number: 12, claim: '0.131.0' }, { number: 14, claim: '0.132.0' }] });
    expect(r.ok).toBe(false);
    const text = r.lines.join('\n');
    expect(text).toContain('#12');
    expect(text).not.toContain('#14');
    expect(text).toContain('0.133.0');
  });
  it('never names itself as the other PR', () => {
    expect(evaluate({ ...base, claim: '0.131.0', others: [{ number: 10, claim: '0.131.0' }] }).ok).toBe(true);
  });
});

describe('evaluate (merge_group)', () => {
  it('compares with main only: a lower number fails, an unchanged or higher one passes, and no other PR is searched', () => {
    const g = { event: 'merge_group' as const, self: null, mainVersion: '0.130.0', others: [{ number: 12, claim: '0.131.0' }] };
    expect(evaluate({ ...g, claim: '0.129.0' }).ok).toBe(false);
    expect(evaluate({ ...g, claim: null }).ok).toBe(true);
    expect(evaluate({ ...g, claim: '0.131.0' }).ok).toBe(true);
  });
});

/** A fake GitHub API: path (without query) to answer; anything else throws like a failed request. */
function fakeApi(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const api = async (path: string): Promise<unknown> => {
    calls.push(path);
    const key = path.split('?')[0];
    if (!(key in answers)) throw new Error(`HTTP 404 ${key}`);
    const v = answers[key];
    if (v instanceof Error) throw v;
    return v;
  };
  return { api, calls };
}
const FILE = 'src/composition/mcp/deploymentInfo.ts';
const prEnv = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'o/r' };
const prPayload = { pull_request: { number: 10, base: { ref: 'main' } } };

describe('run (the GitHub read)', () => {
  const main = `// x\n${line('0.130.0')}\n`;
  const answers = (over: Record<string, unknown> = {}) => ({
    [`/repos/o/r/contents/${FILE}`]: main,
    '/repos/o/r/pulls': [{ number: 10 }, { number: 12 }],
    '/repos/o/r/pulls/10/files': [{ filename: FILE, patch: patch('0.130.0', '0.131.0') }],
    '/repos/o/r/pulls/12/files': [{ filename: FILE, patch: patch('0.130.0', '0.131.0') }],
    ...over,
  });
  it('names the other PR that claims the same number (the later run)', async () => {
    const { api } = fakeApi(answers());
    const r = await run({ env: prEnv, payload: prPayload, api });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toContain('#12');
  });
  it('a PR whose files do not include the constant is untouched and searches no other PR', async () => {
    const { api, calls } = fakeApi(answers({ '/repos/o/r/pulls/10/files': [{ filename: 'README.md', patch: '+x' }] }));
    const r = await run({ env: prEnv, payload: prPayload, api });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.startsWith('/repos/o/r/pulls?'))).toBe(false);
  });
  it('reads main at the PR base branch, not at a fixed ref', async () => {
    const { api, calls } = fakeApi(answers());
    await run({ env: prEnv, payload: { pull_request: { number: 10, base: { ref: 'release' } } }, api });
    expect(calls.some((c) => c.includes(`/contents/${FILE}?ref=release`))).toBe(true);
  });
  it('if GitHub cannot be read, it says so and does not pass', async () => {
    const { api } = fakeApi(answers({ '/repos/o/r/pulls': new Error('HTTP 403') }));
    const r = await run({ env: prEnv, payload: prPayload, api });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/cannot read GitHub/i);
  });
  it('a file entry with no patch (too large to show) is unreadable, not "no claim"', async () => {
    const { api } = fakeApi(answers({ '/repos/o/r/pulls/12/files': [{ filename: FILE }] }));
    const r = await run({ env: prEnv, payload: prPayload, api });
    expect(r.ok).toBe(false);
    expect(r.lines.join('\n')).toMatch(/cannot read GitHub/i);
  });
  it('an unreadable main constant does not pass', async () => {
    const { api } = fakeApi(answers({ [`/repos/o/r/contents/${FILE}`]: 'nothing here' }));
    expect((await run({ env: prEnv, payload: prPayload, api })).ok).toBe(false);
  });
  it('merge_group: compares the group head with its base, with no PR search', async () => {
    const { api, calls } = fakeApi({
      [`/repos/o/r/contents/${FILE}`]: line('0.130.0'),
    });
    const r = await run({
      env: { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REPOSITORY: 'o/r' },
      payload: { merge_group: { base_sha: 'aaa', head_sha: 'bbb' } },
      api,
    });
    expect(r.ok).toBe(true);
    expect(calls.some((c) => c.includes('ref=aaa'))).toBe(true);
    expect(calls.some((c) => c.includes('ref=bbb'))).toBe(true);
    expect(calls.some((c) => c.startsWith('/repos/o/r/pulls'))).toBe(false);
  });
});
