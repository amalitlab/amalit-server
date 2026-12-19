/**
 * #7071 — the single-node git write keeps a node's `authoredWith` claim.
 *
 * `writeNodeFile` (ordinary mirror, retry sweep, move mirror) used to call the
 * frontmatter builder without the three authorship fields `pushMemoryToGit`
 * passes, so the next single-node write of a TASK-stamped node removed the
 * claim a full push had written (cor:int:020:01, cor:dmo:060:16).
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { buildNodeFrontmatter } from '../../../../modules/core/lib/nodeFrontmatterBuilders.js';
import { gitNodeFrontmatterYaml } from './nodeFrontmatter.js';
import { writeNodeFile } from './writeNodeToGit.js';

type Stamp = { authorshipKind: string | null; authoredByTask: string | null; authoredByRevision: number | null };

const TASK: Stamp = { authorshipKind: 'TASK', authoredByTask: '01a2task', authoredByRevision: 3 };

const written = (stamp: Stamp): string => {
  const dir = mkdtempSync(join(tmpdir(), 'authored-with-7071-'));
  try {
    writeNodeFile(dir, {
      id: 'n1', loc: 'topic', name: 'N', tags: [],
      role: 'guide', isRunnable: null, isPlaceholder: false, ...stamp, outgoingEdges: [],
    }, undefined, false);
    return readFileSync(join(dir, 'topic.md'), 'utf-8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// What pushMemoryToGit writes for the same row: the shared builder with the same inputs.
const bulk = (stamp: Stamp): string =>
  gitNodeFrontmatterYaml(
    buildNodeFrontmatter({ id: 'n1', name: 'N', tags: [], role: 'guide', isRunnable: null, isPlaceholder: false, ...stamp }, []),
    'topic',
  );

describe('writeNodeFile and the authoredWith claim (#7071)', () => {
  it('a TASK-stamped node keeps `authoredWith: task@revision`', () => {
    expect(written(TASK)).toMatch(/^authoredWith: 01a2task@3$/m);
  });

  it('the single-node frontmatter equals the bulk path frontmatter for the same row', () => {
    expect(written(TASK)).toContain(bulk(TASK));
  });

  it.each([
    ['HUMAN', { authorshipKind: 'HUMAN', authoredByTask: null, authoredByRevision: null }],
    ['unknown', { authorshipKind: null, authoredByTask: null, authoredByRevision: null }],
    ['HUMAN with stray task fields', { authorshipKind: 'HUMAN', authoredByTask: '01a2task', authoredByRevision: 3 }],
  ])('a %s stamp is never written as a claim', (_label, stamp) => {
    expect(written(stamp)).not.toMatch(/^authoredWith:/m);
    expect(bulk(stamp)).not.toMatch(/^authoredWith:/m);
  });
});
