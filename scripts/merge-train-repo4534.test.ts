/**
 * hadron-server#4534 (AT48.10): GitHub renames `amalitlab/hadron-server` to `amalitlab/amalit-server`. Tasks,
 * `pr.frozen` payloads, preflight receipts and merge-task titles recorded before the rename keep the old name and are
 * never rewritten, and the scripts run on both sides of the rename. So each lookup and comparison reads both names.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error untyped ESM script
import { pullRequestUrls, repositoryNames } from './merge-train-repo.mjs';
// @ts-expect-error untyped ESM script
import { rejectInvalidTasks } from './merge-train-operator-reject-invalid-tasks.mjs';
// @ts-expect-error untyped ESM script
import { closeOutTrain } from './merge-train-operator-close-out-train.mjs';
// @ts-expect-error untyped ESM script
import * as train from './merge-train.mjs';

const OLD = 'amalitlab/hadron-server';
const NEW = 'amalitlab/amalit-server';
const HEAD = 'a'.repeat(40);
const url = (repo: string, n = 7) => `https://github.com/${repo}/pull/${n}`;

describe('#4534: the names a PR is recorded under', () => {
  it.each([
    [NEW, [NEW, OLD, 'hadron-memory/hadron-server']],
    [OLD, [OLD, NEW, 'hadron-memory/hadron-server']],
    ['hadron-memory/hadron-server', ['hadron-memory/hadron-server', NEW, OLD]],
  ])('%s is read under every name the repository has had, the given one first', (given, names) => {
    expect(pullRequestUrls(given, 7)).toEqual((names as string[]).map((r) => url(r)));
  });

  it('another repository, or another owner of the same name, gains no name', () => {
    expect(pullRequestUrls('someone/amalit-server', 7)).toEqual([url('someone/amalit-server')]);
    expect(pullRequestUrls('someone/hadron-server', 7)).toEqual([url('someone/hadron-server')]);
    expect(pullRequestUrls('amalitlab/hadron-cli', 7)).toEqual([url('amalitlab/hadron-cli'), url('hadron-memory/hadron-cli')]);
    expect(repositoryNames('someone/hadron-server')).toEqual(['hadron-server']);
  });
});

describe('#4534: record finds the build task of a PR frozen under the other name', () => {
  it.each([[NEW, OLD], [OLD, NEW]])('read as %s, frozen as %s', (repo, frozenAs) => {
    const tasks = {
      build: { id: 'b', handle: 'AT0.1', status: 'STARTED' },
      completion: { id: 'c', handle: 'AT0.1.1', status: 'STARTED', parentTaskId: 'b', assignee: { id: 'w-cm', name: 'Xul' }, createdBy: { id: 'w-b', name: 'Bill' } },
    };
    const run = (cmd: string, args: string[]) => {
      const out = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
      if (cmd === 'amalit' && args[1] === 'task') return out({ tasks: args.includes(url(frozenAs)) ? [tasks.build] : [], hasMore: false });
      if (cmd === 'amalit' && args[1] === 'events') return out({ events: [{ payload: { pullRequest: url(frozenAs), head: HEAD } }] });
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
    };
    // The build task and its frozen head are accepted; only the merge task, which this world lacks, is missing.
    expect(() => train.resolveRecordTask(run, repo, 7, HEAD, 'Maren')).toThrow(/open merge task for #7 cannot be identified/);
  });
});

describe('#4534: a preflight receipt names the repository by either name', () => {
  const DIR = '20261220010000_x'; const HASH = 'b'.repeat(64); const MAIN = 'c'.repeat(40);
  const judge = (repo: string, receiptName: string) => train.judgePreflight({
    repo, number: 7, migrations: new Map([[DIR, HASH]]), unverifiable: [], now: Date.parse('2026-12-21T01:00:00Z'),
    comments: [{ id: 1, url: 'r', assoc: 'MEMBER', createdAt: '2026-12-21T00:00:00Z', body: `PROD PREFLIGHT RECEIPT — PASS\nPR: ${receiptName}#7 at ${HEAD}\nMain: ${MAIN}\n${DIR} sha256 ${HASH}` }],
    trees: new Map([[MAIN, new Set()]]), notOnMain: new Map(), mainDates: new Map([[MAIN, '2026-12-20T00:00:00Z']]), mainMigrations: new Set(),
  }).reasons.map((r: { code: string }) => r.code);

  it.each([[NEW, 'hadron-server'], [OLD, 'amalit-server'], [OLD, 'hadron-server'], [NEW, 'amalit-server']])('%s accepts one for %s', (repo, name) => {
    expect(judge(repo, name)).toEqual([]);
  });
  it('one for another repository is still no receipt', () => {
    expect(judge(NEW, 'hadron-cli')).toEqual(['PREFLIGHT_NO_RECEIPT']);
    expect(judge('someone/hadron-server', 'amalit-server')).toEqual(['PREFLIGHT_NO_RECEIPT']);
  });
});

describe('#4534: origin may carry either name of the repository, under the same owner only', () => {
  const check = (origin: string, repo: string) => () => train.assertOriginIsRepo(() => ({ code: 0, stdout: `https://github.com/${origin}.git\n`, stderr: '' }), '.', repo);
  it.each([[OLD, NEW], [NEW, OLD], ['AmalitLab/Amalit-Server', OLD]])('origin %s, batch %s', (origin, repo) => {
    expect(check(origin, repo)).not.toThrow();
  });
  it.each([
    ['hadron-memory/hadron-server', NEW], // the former org's name is free for anyone to register
    ['hadron-memory/hadron-server', OLD],
    ['someone/amalit-server', NEW],
    ['amalitlab/hadron-cli', NEW],
    ['amalitlab/amalit-server', 'someone/hadron-server'],
  ])('refuses origin %s for batch %s', (origin, repo) => {
    expect(check(origin, repo)).toThrow(/origin fetch URL .*does not name/);
  });
});

describe('#4534: the operator scripts read a merge task titled with either name', () => {
  const calls: string[][] = [];
  const rejectRun = (title: string) => (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === 'amalit' && args[2] === 'mine') return JSON.stringify({ tasks: [{ handle: 'AT0.1.9.1', status: 'PENDING', title }] });
    if (cmd === 'gh') return JSON.stringify({ state: 'open', head: HEAD });
    if (cmd === 'amalit' && args[2] === 'list') return JSON.stringify({ tasks: args.includes(url(NEW)) ? [{ id: 'id-1', handle: 'AT0.1' }] : [] });
    if (cmd === 'amalit' && args[2] === 'readiness') return JSON.stringify({ ready: false, slots: [] });
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  it.each([['Merge amalit-server#7', 1], ['Merge hadron-server#7', 1], ['Merge hadron-cli#7', 0], ['Merge amalit-server-x#7', 0]])('reject-invalid-tasks: %s', (title, checked) => {
    expect(rejectInvalidTasks(rejectRun(title as string), { operator: 'Maren', repo: OLD, log: () => {} })).toEqual({ checked, rejected: 0, wouldReject: checked });
  });

  const closeOut = (title: string, repo: string) => {
    const lines: string[] = [];
    const run = (cmd: string, args: string[]) => {
      const a = args.join(' ');
      if (cmd === 'git' && args[0] === 'log') return `${'d'.repeat(40)}\n`;
      if (cmd === 'git') return '';
      if (cmd === 'gh' && /pulls\/7$/.test(args[1])) return JSON.stringify({ m: true, head: HEAD });
      if (cmd === 'gh') return '';
      if (a.startsWith('team task mine')) return '[]';
      if (a.startsWith('team task list --ref')) return JSON.stringify([{ id: 'm', handle: 'AT0.1.9.1', title, assignee: { name: 'Maren' }, createdAt: '2026-12-21T00:00:00Z' }]);
      if (a.startsWith('team task get')) return JSON.stringify({ id: 'm', handle: 'AT0.1.9.1', status: 'STARTED', description: 'Closes no issue.' });
      return '[]';
    };
    const fs = { exists: (p: string) => p.endsWith('train.json'), read: (p: string) => JSON.stringify(p.endsWith('train.json') ? { train: 't', prs: [7], base: 'eeeeeeeeee', status: 'testing' } : { suite: 'PASS', repo: 'amalitlab/hadron-server', prs: [{ number: 7, head: HEAD }], batchHead: HEAD, baseMain: 'e'.repeat(40), wallSeconds: 60 }), write: () => { throw new Error('a dry run writes nothing'); } };
    const code = closeOutTrain(run, { operator: 'Maren', train: 't', suitePath: 's', prs: [7], repo, home: '/x', fs, sleep: () => {}, log: (l: string) => lines.push(l), err: (l: string) => lines.push(l) });
    return { code, out: lines.join('\n') };
  };
  it.each([['Merge amalit-server#7', OLD], ['Land amalit-server#7', OLD], ['Merge hadron-server#7', NEW]])('close-out: %s, run as %s', (title, repo) => {
    const r = closeOut(title, repo);
    expect(r.out).toContain('task=AT0.1.9.1');
    expect(r.code).toBe(0);
  });
  it('close-out: a merge task of another repository, or of another PR, is not taken', () => {
    expect(closeOut('Merge hadron-cli#7', OLD).code).toBe(4);
    expect(closeOut('Merge amalit-server#70', OLD).code).toBe(4);
  });
});
