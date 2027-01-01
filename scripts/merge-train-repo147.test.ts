/**
 * hadron-internal#147: the GitHub org hadron-memory became amalitlab. Tasks, task sources and pr.frozen payloads
 * recorded before the rename name the old owner and cannot be rewritten, so every PR-URL lookup of the merge-train
 * scripts reads the PR under each name its owner has had.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error untyped ESM script
import { DEFAULT_REPO, dedupeTasksById, ownerNames, pullRequestUrls } from './merge-train-repo.mjs';
// @ts-expect-error untyped ESM script
import { rejectInvalidTasks } from './merge-train-operator-reject-invalid-tasks.mjs';
// @ts-expect-error untyped ESM script
import * as train from './merge-train.mjs';

describe('hadron-internal#147 merge-train repository names', () => {
  it('the default repository is amalitlab/amalit-server (#7594), in every script that exports one', () => {
    expect(DEFAULT_REPO).toBe('amalitlab/amalit-server');
    expect(train.DEFAULT_REPO).toBe(DEFAULT_REPO);
  });

  it('a PR URL is read under the given owner first, then its other names; any other owner has one name', () => {
    expect(pullRequestUrls('amalitlab/hadron-server', 7)).toEqual([
      'https://github.com/amalitlab/hadron-server/pull/7',
      'https://github.com/amalitlab/amalit-server/pull/7', // the repository's own rename (#4534)
      'https://github.com/hadron-memory/hadron-server/pull/7',
    ]);
    expect(pullRequestUrls('hadron-memory/hadron-cli', 9)).toEqual([
      'https://github.com/hadron-memory/hadron-cli/pull/9',
      'https://github.com/amalitlab/hadron-cli/pull/9',
    ]);
    expect(ownerNames('AmalitLab')).toEqual(['AmalitLab', 'hadron-memory']);
    expect(pullRequestUrls('someone/hadron-server', 7)).toEqual(['https://github.com/someone/hadron-server/pull/7']);
  });

  it('reject-invalid-tasks finds a build task recorded under the old owner', () => {
    const OLD = 'https://github.com/hadron-memory/hadron-server/pull/7';
    const calls: string[][] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === 'amalit' && args[2] === 'mine') return JSON.stringify({ tasks: [{ handle: 'AT0.1.9.1', status: 'PENDING', title: 'Merge hadron-server#7' }] });
      if (cmd === 'gh') return JSON.stringify({ state: 'open', head: 'a'.repeat(40) });
      if (cmd === 'amalit' && args[2] === 'list') return JSON.stringify({ tasks: args.includes(OLD) ? [{ id: 'id-1', handle: 'AT0.1' }] : [] });
      if (cmd === 'amalit' && args[2] === 'readiness') return JSON.stringify({ ready: true, slots: [] });
      throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
    };
    const lines: string[] = [];
    rejectInvalidTasks(run, { operator: 'Maren', log: (l: string) => lines.push(l) });
    expect(calls.some((c) => c.includes('readiness') && c.includes('AT0.1'))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/no build task found/);
  });
});

describe('#7273: dedupeTasksById', () => {
  it('a task read under both owner names is one row; distinct tasks stay, in first-seen order', () => {
    const a = { id: 'a', handle: 'AT0.1' }; const b = { id: 'b', handle: 'AT0.2' };
    expect(dedupeTasksById([a, b, { ...a }])).toEqual([a, b]);
  });

  it('a row without an id is refused, never merged with another keyless row', () => {
    expect(() => dedupeTasksById([{ handle: 'AT0.1' }, { handle: 'AT0.2' }])).toThrow(/without an id/);
    expect(() => dedupeTasksById([{ id: '', handle: 'AT0.1' }])).toThrow(/without an id/);
  });
});
