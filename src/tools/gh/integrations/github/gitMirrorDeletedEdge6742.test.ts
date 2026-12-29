/**
 * #6742 (cor:dmo:010:04): a soft-deleted outgoing edge is not-found, so no Git mirror route writes it into its source node's
 * `nodes:` frontmatter. The three routes (the incremental write, applied here through the obligation sweep; the whole-memory push;
 * the node move) share `buildNodeFrontmatter`, the one place the edge is filtered. Real git against a temp BARE remote, no network,
 * as nodeWriteMirror5478's harness: `execFile` is canned only for syncGraphFromGithub's git leg.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-6742-secret';
const SOURCE = 'https://github.com/acme/repo-6742.git';
vi.mock('./githubApp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApp.js')>()),
  getInstallationToken: vi.fn(async () => TOKEN),
}));
vi.mock('../../../../shared/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../shared/config.js')>();
  return { ...real, get GRAPHS_PATH() { return env.root; } };
});
// Only execFile is canned (syncGraphFromGithub's git leg); execFileSync stays real for this file.
vi.mock('child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('child_process')>();
  return {
    ...real,
    execFile: vi.fn((...args: unknown[]) => {
      const argv = args[1] as string[];
      const cb = args[args.length - 1] as Function;
      if (typeof cb !== 'function') return;
      cb(null, {
        stdout: argv.includes('ls-remote') ? 'ref: refs/heads/main\tHEAD\n' : argv.includes('rev-list') ? '0\n' : '',
        stderr: '',
      });
    }),
  };
});
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    const stdout = execFileSync('git', [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
      '-c', `url.${env.bare}.insteadOf=${SOURCE.replace('https://github.com/', `https://x-access-token:${TOKEN}@github.com/`)}`,
      ...args,
    ], { ...options, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { stdout, stderr: '' };
  }),
}));

import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';
import { deriveEdgeLoc } from '../../../../modules/core/lib/edgeLoc.js';
import { DEFAULT_EDGE_TYPE } from '../../../../modules/core/lib/edgeType.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;

async function setup() {
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-6742-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-6742-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org6742', graphName: 'repo6742' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4243 } });
  // The sync reads the branch the mirror writes (the 425 resurrection pins' arrangement), so what the import sees is
  // exactly what the mirror pushed.
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE, readBranch: 'hadron-updates', writeBranch: 'hadron-updates' } });
  memoryId = graph.id;
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
}

const makeNode = (loc: string, id = generateId()) => createDbNode(db, { id, loc, memoryId, name: loc || 'root' });
const rows = () => db.gitMirrorObligation.findMany({ where: { memoryId }, orderBy: [{ nodeId: 'asc' }] });
const NOW = () => new Date(Date.now() + 60_000);
const remoteHead = () => git(env.bare, 'rev-parse', 'hadron-updates');
const syncNow = async () => {
  const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } });
  return syncGraphFromGithub(memory as MemoryWithOrg);
};

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-6742-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await cleanDb(db);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(env.root, { recursive: true, force: true });
  if (env.bare) rmSync(env.bare, { recursive: true, force: true });
});


type N = { id: string; loc: string };
// Without an authored loc the edge carries the loc derived from its endpoints, as the write doors store it.
const mkEdge = (source: N, target: N, name: string, extra: Record<string, unknown> = {}) =>
  db.edge.create({ data: { id: generateId(), memoryId, sourceId: source.id, targetId: target.id, name, loc: deriveEdgeLoc(source.loc, name, target.loc, DEFAULT_EDGE_TYPE), ...extra } });
const softDelete = (id: string) => db.edge.update({ where: { id }, data: { deletedAt: new Date() } });
const fileOf = (path: string) => git(env.bare, 'show', `hadron-updates:${path}`);
const touch = (id: string) => db.node.update({ where: { id }, data: { description: `touched ${generateId()}` } });

/** The three routes: each is asked to write `node` (and, for the move, to move it), then the repo file is read. */
const ROUTES: Array<[string, (nodeId: string) => Promise<void>]> = [
  ['the incremental write (obligation sweep)', async (id) => { await touch(id); await gitMirrorSweepTick(db, NOW()); }],
  ['the whole-memory push', async () => { const r = await pushMemoryToGit(memoryId); expect(r.error).toBeUndefined(); }],
  ['the node move', async (id) => {
    const n = await db.node.findUniqueOrThrow({ where: { id } });
    await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: memoryId, moved: [{ id, previousLoc: n.loc }] });
  }],
];

describe.each(ROUTES)('#6742 %s omits a soft-deleted outgoing edge', (_name, route) => {
  it('keeps the live edges, drops the deleted one, and keeps a live edge whose target node is deleted', async () => {
    await setup();
    await makeNode('');
    const src = await makeNode('docs:src');
    const live = await makeNode('docs:live');
    const gone = await makeNode('docs:gone');
    const toDeletedNode = await makeNode('docs:orphan-target');
    await mkEdge(src, live, 'keeps-live');
    const dead = await mkEdge(src, gone, 'was-deleted');
    await mkEdge(src, toDeletedNode, 'target-deleted');
    await gitMirrorSweepTick(db, NOW());
    expect(fileOf('docs/src.md')).toContain('was-deleted'); // control: the first write carried all three

    await softDelete(dead.id);
    await db.node.update({ where: { id: toDeletedNode.id }, data: { deletedAt: new Date() } });
    await route(src.id);
    const file = fileOf('docs/src.md');
    expect(file).toContain('keeps-live');
    expect(file).toContain('target-deleted'); // a live edge whose target is deleted stays: a different case
    expect(file).not.toContain('was-deleted');
  });

  it('a node whose only edge is deleted gets no nodes: key', async () => {
    await setup();
    await makeNode('');
    const src = await makeNode('docs:solo');
    const other = await makeNode('docs:other');
    const only = await mkEdge(src, other, 'only-edge');
    await gitMirrorSweepTick(db, NOW());
    expect(fileOf('docs/solo.md')).toMatch(/^nodes:/m);

    await softDelete(only.id);
    await route(src.id);
    expect(fileOf('docs/solo.md')).not.toMatch(/^nodes:/m);
  });
});

describe('#6742 the round trip: soft-delete the edge, export, sync from that export', () => {
  it.each([
    ['an authored tombstone location', { loc: 'tomb:authored', locAuthored: true }],
    ['a derived tombstone location', {}],
  ])('completes, creates no live edge and leaves the tombstone unchanged, at %s', async (_n, extra) => {
    await setup();
    await makeNode('');
    const src = await makeNode('docs:rt-src');
    const dst = await makeNode('docs:rt-dst');
    const edge = await mkEdge(src, dst, 'rt-rel', extra);
    await gitMirrorSweepTick(db, NOW());
    await softDelete(edge.id);
    await touch(src.id);
    await gitMirrorSweepTick(db, NOW());
    expect(fileOf('docs/rt-src.md')).not.toContain('rt-rel');
    const tomb = await db.edge.findUniqueOrThrow({ where: { id: edge.id } });

    const result = await syncNow();
    expect(result.error).toBeUndefined();
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: dst.id, name: 'rt-rel', deletedAt: null } })).toBe(0);
    expect(await db.edge.findUniqueOrThrow({ where: { id: edge.id } })).toEqual(tomb);
  });

  // #8982 item 2: the cases above delete the node's ONLY edge, so the file carries no `nodes:` key and the sync passes on that key
  // guard alone. A source with one live and one deleted edge has a `nodes:` key either way: only the per-edge filter keeps the
  // deleted edge out of it.
  it('a source with one live and one deleted edge: the export names only the live one, and the sync revives nothing', async () => {
    await setup();
    await makeNode('');
    const src = await makeNode('docs:rt2-src');
    const keep = await makeNode('docs:rt2-keep');
    const drop = await makeNode('docs:rt2-drop');
    const live = await mkEdge(src, keep, 'rt2-live');
    const dead = await mkEdge(src, drop, 'rt2-dead');
    await gitMirrorSweepTick(db, NOW());
    expect(fileOf('docs/rt2-src.md')).toContain('rt2-dead'); // control: the first write carried both

    await softDelete(dead.id);
    await touch(src.id);
    await gitMirrorSweepTick(db, NOW());
    const file = fileOf('docs/rt2-src.md');
    expect(file).toMatch(/^nodes:/m); // the key is there: the live edge keeps it, so only the per-edge filter drops the dead one
    expect(file).toContain('rt2-live');
    expect(file).not.toContain('rt2-dead');
    const tomb = await db.edge.findUniqueOrThrow({ where: { id: dead.id } });
    const liveBefore = await db.edge.findUniqueOrThrow({ where: { id: live.id } });

    const result = await syncNow();
    expect(result.error).toBeUndefined();
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: drop.id, name: 'rt2-dead', deletedAt: null } })).toBe(0);
    expect(await db.edge.findUniqueOrThrow({ where: { id: dead.id } })).toEqual(tomb);
    expect(await db.edge.count({ where: { sourceId: src.id, targetId: keep.id, name: 'rt2-live', deletedAt: null } })).toBe(1);
    // The whole row, as the tombstone above: a sync that rewrote or replaced the live edge changes a column besides deletedAt (#9050).
    expect(await db.edge.findUniqueOrThrow({ where: { id: live.id } })).toEqual(liveBefore);
  });
});
