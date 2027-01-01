/**
 * #7071 — the single-node git write keeps a node's `authoredWith` claim.
 *
 * `writeNodeFile` (ordinary mirror, retry sweep, move mirror) must write the
 * same `authoredWith` for a row as the bulk push does (cor:int:020:01), or a
 * governed node's later repository edit is refused (cor:dmo:060:16).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { parse } from 'yaml';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, createDbNode } from '../../../../shared/test/helpers.js';
import { buildNodeFrontmatter } from '../../../../modules/core/lib/nodeFrontmatterBuilders.js';
import { writeNodeFile, type NodeForGit } from './writeNodeToGit.js';
import { loadNodeForGit } from './nodeWrittenSubscriber.js';

type Stamp = Pick<NodeForGit, 'authorshipKind' | 'authoredByTask' | 'authoredByRevision'>;

const TASK: Stamp = { authorshipKind: 'TASK', authoredByTask: 'tasks:author', authoredByRevision: 3 };
const NONE: Stamp = { authorshipKind: null, authoredByTask: null, authoredByRevision: null };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'authored-with-7071-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const nodeFor = (stamp: Stamp): NodeForGit => ({
  id: 'n1', loc: 'topic', name: 'N', tags: [],
  role: 'guide', isRunnable: null, isPlaceholder: false, outgoingEdges: [], ...stamp,
});

/** The parsed frontmatter of the file `writeNodeFile` writes for `node`. */
function written(node: NodeForGit): Record<string, unknown> {
  writeNodeFile(dir, node, undefined, false);
  const text = readFileSync(join(dir, 'topic.md'), 'utf-8');
  return parse(text.split(/^---$/m)[1]) as Record<string, unknown>;
}

describe('writeNodeFile and the authoredWith claim (#7071)', () => {
  it('a TASK-stamped node keeps `authoredWith: task@revision`', () => {
    expect(written(nodeFor(TASK)).authoredWith).toBe('tasks:author@3');
  });

  it('rewriting a file that already carries the claim keeps it', () => {
    written(nodeFor(TASK));
    const again = written({ ...nodeFor(TASK), name: 'Renamed' });
    expect(again.authoredWith).toBe('tasks:author@3');
    expect(again.name).toBe('Renamed');
  });

  // #7387 (1): with the same stamp twice, a claim built from the node and one carried stale from the old file
  // (preserveUnmanagedFrontmatter) look the same. A changed stamp tells them apart: the file must hold the new claim.
  it('rewriting with a changed stamp writes the new claim, never the old one carried stale', () => {
    written(nodeFor(TASK));
    const again = written(nodeFor({ authorshipKind: 'TASK', authoredByTask: 'tasks:other', authoredByRevision: 5 }));
    expect(again.authoredWith).toBe('tasks:other@5');
    expect(readFileSync(join(dir, 'topic.md'), 'utf-8')).not.toContain('tasks:author@3');
  });

  // #7387 (2): revision 0 is a revision (the builder tests `== null`), so it is a claim like any other.
  it('a TASK stamp at revision 0 is written as `task@0`', () => {
    expect(written(nodeFor({ ...TASK, authoredByRevision: 0 })).authoredWith).toBe('tasks:author@0');
  });

  it('writes the same frontmatter as the shared builder the bulk push uses', () => {
    const node = nodeFor(TASK);
    const expected = buildNodeFrontmatter({
      id: node.id, name: node.name, tags: node.tags, role: node.role, isRunnable: node.isRunnable,
      isPlaceholder: node.isPlaceholder, ...TASK,
    }, []);
    const actual = written(node);
    expect(actual.authoredWith).toBe(expected.authoredWith);
    expect(actual).toMatchObject(JSON.parse(JSON.stringify(expected)));
  });

  it.each([
    ['HUMAN', { authorshipKind: 'HUMAN', authoredByTask: null, authoredByRevision: null }],
    ['unstamped', NONE],
    ['HUMAN with stray task fields', { authorshipKind: 'HUMAN', authoredByTask: 'tasks:author', authoredByRevision: 3 }],
    ['TASK without a task', { authorshipKind: 'TASK', authoredByTask: null, authoredByRevision: 3 }],
    ['TASK without a revision', { authorshipKind: 'TASK', authoredByTask: 'tasks:author', authoredByRevision: null }],
  ] satisfies Array<[string, Stamp]>)('a %s stamp is never written as a claim', (_label, stamp) => {
    expect(written(nodeFor(stamp))).not.toHaveProperty('authoredWith');
  });

  // #7387 (2): the same table over a file that already holds a claim: the rewrite drops it (a person's stamp is never a
  // claim, #7071), so no stale claim survives from the earlier TASK-stamped write.
  it.each([
    ['HUMAN', { authorshipKind: 'HUMAN', authoredByTask: null, authoredByRevision: null }],
    ['unstamped', NONE],
    ['HUMAN with stray task fields', { authorshipKind: 'HUMAN', authoredByTask: 'tasks:author', authoredByRevision: 3 }],
    ['TASK without a task', { authorshipKind: 'TASK', authoredByTask: null, authoredByRevision: 3 }],
    ['TASK without a revision', { authorshipKind: 'TASK', authoredByTask: 'tasks:author', authoredByRevision: null }],
  ] satisfies Array<[string, Stamp]>)('a %s stamp over a file that holds a claim drops it', (_label, stamp) => {
    expect(written(nodeFor(TASK)).authoredWith).toBe('tasks:author@3');
    expect(written(nodeFor(stamp))).not.toHaveProperty('authoredWith');
  });
});

describe('the callers hand writeNodeFile the stored stamp (#7071)', () => {
  beforeEach(async () => { await cleanDb(db); });

  it('a node loaded by loadNodeForGit (the loader the mirror and the retry sweep both call) keeps its claim', async () => {
    const { graph } = await createDbOrgAndGraph(db);
    const row = await createDbNode(db, { loc: 'topic', memoryId: graph.id });
    await db.node.update({
      where: { id: row.id },
      data: { role: 'guide', authorshipKind: 'TASK', authoredByTask: 'tasks:author', authoredByRevision: 3, authoredAt: new Date() },
    });

    const node = await loadNodeForGit(db, { nodeId: row.id, memoryId: graph.id });
    expect(node).not.toBeNull();
    writeNodeFile(dir, node!, undefined, false);
    const fm = parse(readFileSync(join(dir, 'topic.md'), 'utf-8').split(/^---$/m)[1]) as Record<string, unknown>;
    expect(fm.authoredWith).toBe('tasks:author@3');
  });
});
