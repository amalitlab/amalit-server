/**
 * amalit-server#9262 (cor:acl:140:02; BLIND P2-1 on #9298): platformActionMeanings.json is append-only ACROSS commits. Run on REAL
 * throwaway git repositories (no GitHub, no network): an entry edited or removed together with the code fails, naming the action; an
 * appended entry passes; a base with no record passes; a record that does not parse, or a commit that cannot be read, fails.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBetween, evaluate, RECORD, run } from './check-action-meanings.mjs';
import { gitIn } from './check-server-version-claim.mjs';

const scratch: string[] = [];
afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });

const A = { name: 'a.one', enforcement: 'SERVER', summaryTemplate: 'Do one in {app}' };
const B = { name: 'b.two', enforcement: 'SERVER', summaryTemplate: 'Do two in {app}' };
const text = (list: unknown[]) => `${JSON.stringify(list, null, 2)}\n`;

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'meanings9262-'));
  scratch.push(dir);
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const put = (path: string, body: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), body); };
  const commit = (msg: string) => { git('add', '-A'); git('commit', '-q', '--allow-empty', '-m', msg); return git('rev-parse', 'HEAD'); };
  return { put, commit, g: gitIn(dir) };
}

describe('#9262 the action-meaning record is append-only across commits', () => {
  it('an appended entry passes and is named', () => {
    const r = repo(); r.put(RECORD, text([A])); const base = r.commit('base');
    r.put(RECORD, text([A, B])); const head = r.commit('head');
    expect(checkBetween(r.g, base, head)).toEqual({ ok: true, lines: ['action meanings: 1 recorded at the base, all unchanged at the head; 1 added: b.two.'] });
  });

  it('an entry whose meaning changed fails, naming the action (the code and the record edited together)', () => {
    const r = repo(); r.put(RECORD, text([A, B])); const base = r.commit('base');
    r.put(RECORD, text([{ ...A, summaryTemplate: 'Do one, reworded, in {app}' }, B])); const head = r.commit('head');
    const res = checkBetween(r.g, base, head);
    expect(res.ok).toBe(false);
    expect(res.lines).toEqual([expect.stringMatching(/^action a\.one changed meaning in .*new action with a new name/)]);
  });

  it('a name that appears twice in either record is a thrown error, not a quiet collapse to the last (#9392)', () => {
    const dup = text([A, { ...A, summaryTemplate: 'Do one differently in {app}' }]);
    expect(() => evaluate({ baseText: text([A]), headText: dup })).toThrow('the head record names a.one twice');
    expect(() => evaluate({ baseText: dup, headText: text([A]) })).toThrow('the base record names a.one twice');
    // Through the whole check, a duplicate makes the check fail rather than pass.
    const r = repo(); r.put(RECORD, text([A])); const base = r.commit('base');
    r.put(RECORD, dup); const head = r.commit('head');
    const result = run({ env: { GITHUB_EVENT_NAME: 'pull_request' }, payload: { pull_request: { base: { sha: base }, head: { sha: head } } }, git: r.g });
    expect(result.ok).toBe(false);
  });

  it('a removed entry, and a removed record, fail', () => {
    const r = repo(); r.put(RECORD, text([A, B])); const base = r.commit('base');
    r.put(RECORD, text([B])); const head = r.commit('head');
    expect(checkBetween(r.g, base, head).lines).toEqual([expect.stringMatching(/^action a\.one is gone from /)]);
    expect(evaluate({ baseText: text([A]), headText: null })).toMatchObject({ ok: false });
  });

  it('key order and spacing are no change (compared as parsed JSON)', () => {
    expect(evaluate({ baseText: text([A]), headText: JSON.stringify([{ summaryTemplate: A.summaryTemplate, name: A.name, enforcement: A.enforcement }]) }).ok).toBe(true);
  });

  it('a base with no record passes; a record that does not parse, or an unreadable commit, fails', () => {
    const r = repo(); r.put('README', 'x'); const base = r.commit('base');
    r.put(RECORD, text([A])); const head = r.commit('head');
    expect(checkBetween(r.g, base, head).ok).toBe(true);
    expect(() => evaluate({ baseText: text([A]), headText: '{not json' })).toThrow();
    const missing = run({ env: { GITHUB_EVENT_NAME: 'merge_group' }, payload: { merge_group: { base_sha: '0'.repeat(40), head_sha: head } }, git: r.g });
    expect(missing.ok).toBe(false);
    expect(missing.lines[0]).toMatch(/^cannot read the record, so this check cannot pass/);
  });

  it('the shipped record parses as named entries (the check can read it)', () => {
    const shipped = readFileSync(fileURLToPath(new URL(`../${RECORD}`, import.meta.url)), 'utf8');
    expect(evaluate({ baseText: shipped, headText: shipped }).ok).toBe(true);
  });
});
