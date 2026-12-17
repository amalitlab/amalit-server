/**
 * #7067 — a legacy root (the node at the empty loc) and a node at the memory's slug loc both map to the root README.md.
 * The legacy root owns that file (cor:int:010:01, "How a node's address is derived"; Holger's ruling of 2026-10-16 on
 * #1228). Pinned here: the full push refuses while both are live; no mirror path writes the slug node over the front
 * page; vacating the slug loc gives the front page back to the legacy root; and a soft-deleted node at the slug loc no
 * longer blocks the sync.
 *
 * Real git against a temp BARE remote, no network (the #5640 harness): `execGit` runs real git with every protocol
 * refused but `file`, and one `insteadOf` rule rewrites the memory's github URL to the bare repo. The memory is a
 * single-branch mirror (`main`). `child_process.execFile` is canned for the sync's own git leg only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-7067-secret';
const SOURCE = 'https://github.com/acme/repo-7067.git';
vi.mock('./githubApp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApp.js')>()),
  getInstallationToken: vi.fn(async () => TOKEN),
}));
vi.mock('../../../../shared/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../shared/config.js')>();
  return { ...real, get GRAPHS_PATH() { return env.root; } };
});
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
vi.mock('./execGit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./execGit.js')>();
  return {
    ...real,
    execGit: vi.fn(async (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
      const stdout = execFileSync('git', [
        '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
        '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
        '-c', `url.${env.bare}.insteadOf=${SOURCE.replace('https://github.com/', `https://x-access-token:${TOKEN}@github.com/`)}`,
        ...args,
      ], { ...options, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, stderr: '' };
    }),
  };
});

import { gitMirrorMutations } from '../../api/graphql/schema/resolvers.mutation.gitMirror.js';
import { gitMirrorSweepTick } from '../../jobs/sweepGitMirrorObligations.js';
import { deriveEdgeLoc } from '../../../../modules/core/lib/edgeLoc.js';
import { archivedTombstoneLoc } from '../../../../modules/core/lib/tombstoneArchive.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';
import { handleNodeWrittenForGit } from './nodeWrittenSubscriber.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

const SLUG = 'repo7067';
const LEGACY_TEXT = 'THE REAL README TEXT';
const SLUG_TEXT = 'the slug node text';
let memoryId: string;
let orgId: string;
let local: string;

const makeNode = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc || 'Root', content, tags: [], ...extra } });
const legacyRoot = () => makeNode('', LEGACY_TEXT, { ownerRepo: 'acme/repo-7067' });
const slugNode = () => makeNode(SLUG, SLUG_TEXT);
const readme = () => readFileSync(join(local, 'README.md'), 'utf-8');
const tip = () => git(env.bare, 'rev-parse', 'main');
const remoteReadme = () => git(env.bare, 'show', 'main:README.md');
const later = (minutes = 1) => new Date(Date.now() + minutes * 60_000);
const debts = () => db.gitMirrorObligation.findMany({
  where: { memoryId }, select: { nodeId: true, kind: true, removeLoc: true, state: true, errorClass: true }, orderBy: [{ kind: 'asc' }, { nodeId: 'asc' }],
});
const written = (nodeId: string) => handleNodeWrittenForGit(db, { nodeId, memoryId } as never);
const sync = async () =>
  syncGraphFromGithub(await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } }) as MemoryWithOrg);

/** The state a push before #7067 left behind: README.md on the branch holds the slug node's id and text. */
function badPush(slugId: string) {
  writeFrontmatterNode(join(local, 'README.md'), { id: slugId, name: SLUG, author: 'A Human' }, SLUG_TEXT);
  git(local, 'add', 'README.md');
  git(local, 'commit', '-m', 'bad push');
  git(local, 'push', env.bare, 'main');
}

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-7067-'));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await cleanDb(db);
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-7067-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-7067-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org7067', graphName: SLUG });
  orgId = org.id;
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 4242 } });
  await db.memory.update({ where: { id: graph.id }, data: { source: SOURCE, writeBranch: 'main', readBranch: 'main' } });
  memoryId = graph.id;
  local = memoryLocalPath(org.urn, graph.urn);
  mkdirSync(dirname(local), { recursive: true });
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(env.root, { recursive: true, force: true });
  rmSync(env.bare, { recursive: true, force: true });
});

describe('#7067 items 1 and 2: the full push refuses while a memory has two root pages', () => {
  it('writes, commits and pushes nothing, and names both nodes under a typed code', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    await makeNode('docs', 'ordinary');
    const before = tip();

    const result = await pushMemoryToGit(memoryId);

    expect(result).toMatchObject({ nodeCount: 0, errorCode: 'GIT_TWO_ROOT_PAGES' });
    expect(result.error).toContain('two root pages');
    expect(result.error).toContain(root.id);
    expect(result.error).toContain(slug.id);
    expect(result.error).toMatch(new RegExp(`Move node ${slug.id} .*or delete it if it is redundant`));
    expect(tip()).toBe(before);
    expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(local, 'status', '--porcelain')).toBe('');
    expect(git(local, 'remote', 'get-url', 'origin')).toBe(SOURCE);
  });

  it('the mutation answers with that code and text, not a plain fault', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    const user = await db.user.create({ data: { id: generateId(), email: 'admin@7067.test' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: 'ADMIN' } });
    const error = await gitMirrorMutations.pushMemoryToGit(null, { ref: memoryId }, { db, userId: user.id, roles: ['READER'] } as never)
      .then(() => null, (e: unknown) => e as { message: string; extensions: { code: string } });
    expect(error?.extensions?.code).toBe('GIT_TWO_ROOT_PAGES');
    expect(error?.message).toContain(root.id);
    expect(error?.message).toContain(slug.id);
  });

  it.each([
    ['only the legacy root', async () => { await legacyRoot(); }, LEGACY_TEXT],
    ['only the slug node', async () => { await slugNode(); }, SLUG_TEXT],
    ['a legacy root beside a soft-deleted slug node', async () => { await legacyRoot(); await makeNode(SLUG, SLUG_TEXT, { deletedAt: new Date() }); }, LEGACY_TEXT],
    ['a slug node beside a soft-deleted legacy root', async () => { await makeNode('', LEGACY_TEXT, { deletedAt: new Date() }); await slugNode(); }, SLUG_TEXT],
  ])('control: %s pushes as before', async (_name, seed, text) => {
    await seed();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(text);
  });

  it('control: a compound-slug memory has no slug loc, so a flat node beside the legacy root is an ordinary file', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { urn: 'org7067:app:shared' } });
    await legacyRoot();
    await makeNode('shared', 'flat node');
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(LEGACY_TEXT);
    expect(git(env.bare, 'show', 'main:shared.md')).toContain('flat node');
  });
});

describe('#7067 item 3: no mirror path writes the slug node over the legacy root', () => {
  async function pushedRoot() {
    const root = await legacyRoot();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    return { root, slug: await slugNode(), text: remoteReadme() };
  }

  it('the ordinary mirror leaves README.md alone and keeps the write owed', async () => {
    const { slug, text } = await pushedRoot();
    await db.node.update({ where: { id: slug.id }, data: { content: 'edited' } });

    await written(slug.id);

    expect(remoteReadme()).toBe(text);
    expect(git(local, 'status', '--porcelain')).toBe('');
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);
    expect((await db.node.findUniqueOrThrow({ where: { id: slug.id } })).content).toBe('edited');
  });

  it('the retry sweep leaves README.md alone, keeps that write owed, and still applies its sibling', async () => {
    const { slug, text } = await pushedRoot();
    await makeNode('docs', 'ordinary');

    await gitMirrorSweepTick(db, later());

    expect(remoteReadme()).toBe(text);
    expect(git(env.bare, 'show', 'main:docs.md')).toContain('ordinary');
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);
  });

  it('a node moved onto the slug loc does not take README.md from the legacy root', async () => {
    const { slug, text } = await pushedRoot();
    await db.node.delete({ where: { id: slug.id } });
    const mover = await makeNode('page', 'a page');
    await gitMirrorSweepTick(db, later());
    await db.node.update({ where: { id: mover.id }, data: { loc: SLUG } });

    await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: memoryId, moved: [{ id: mover.id, previousLoc: 'page' }] });

    expect(remoteReadme()).toBe(text);
    expect(git(local, 'status', '--porcelain')).toBe('');
    expect((await debts()).map((d) => [d.kind, d.state])).toEqual([['WRITE', 'FAILED'], ['REMOVE', 'FAILED']]);
  });

  it('an edit of the legacy root itself still reaches README.md', async () => {
    const { root } = await pushedRoot();
    await db.node.update({ where: { id: root.id }, data: { content: 'edited front page' } });
    await written(root.id);
    expect(remoteReadme()).toContain('edited front page');
    expect(remoteReadme()).toContain(root.id);
  });

  it('once the legacy root is the one deleted, the owed write puts the slug node in README.md', async () => {
    const { root, slug } = await pushedRoot();
    await written(slug.id);
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });

    await gitMirrorSweepTick(db, later(24 * 60));

    expect(remoteReadme()).toContain(SLUG_TEXT);
    expect(await debts()).toEqual([]);
  });
});

describe('#7067 item 4: vacating the slug loc gives README.md back to the legacy root', () => {
  const vacate = {
    'soft-deleted': (id: string) => db.node.update({ where: { id }, data: { deletedAt: new Date() } }),
    'hard-deleted': (id: string) => db.node.delete({ where: { id } }),
  };
  const expectFrontPage = (rootId: string, slugId: string) => {
    for (const text of [remoteReadme(), readme()]) {
      expect(text).toContain(LEGACY_TEXT);
      expect(text).toContain(`id: ${rootId}`);
      expect(text).not.toContain(slugId);
    }
  };

  it.each(Object.keys(vacate) as Array<keyof typeof vacate>)('%s: the sweep alone restores the front page, keeping the keys the exporter does not manage', async (how) => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    await vacate[how](slug.id);

    await gitMirrorSweepTick(db, later());

    expectFrontPage(root.id, slug.id);
    expect(remoteReadme()).toContain('author: A Human');
    expect(await debts()).toEqual([]);
  });

  it.each(Object.keys(vacate) as Array<keyof typeof vacate>)('%s: sweep, then push', async (how) => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    await vacate[how](slug.id);
    await gitMirrorSweepTick(db, later());
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expectFrontPage(root.id, slug.id);
  });

  it.each(Object.keys(vacate) as Array<keyof typeof vacate>)('%s: push, then sweep; the removal is settled, not failed forever', async (how) => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    await vacate[how](slug.id);
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    await gitMirrorSweepTick(db, later());
    expectFrontPage(root.id, slug.id);
    expect(await debts()).toEqual([]);
  });

  it('moved within the memory: the move mirror writes both files, and a push leaves them so', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    await db.node.update({ where: { id: slug.id }, data: { loc: 'old-root' } });

    await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: memoryId, moved: [{ id: slug.id, previousLoc: SLUG }] });

    expectFrontPage(root.id, slug.id);
    expect(git(env.bare, 'show', 'main:old-root.md')).toContain(SLUG_TEXT);
    expect(await debts()).toEqual([]);
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expectFrontPage(root.id, slug.id);
  });

  it('moved to another memory: the source repository gets its front page back', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    const other = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'org7067:other', name: 'other', class: 'knowledge' } });
    await db.node.update({ where: { id: slug.id }, data: { memoryId: other.id, loc: 'old-root' } });

    await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: other.id, moved: [{ id: slug.id, previousLoc: SLUG }] });

    expectFrontPage(root.id, slug.id);
  });

  it('control: without a legacy root the deleted slug page still leaves no README.md (#5204)', async () => {
    const slug = await slugNode();
    badPush(slug.id);
    await vacate['soft-deleted'](slug.id);
    await gitMirrorSweepTick(db, later());
    expect(existsSync(join(local, 'README.md'))).toBe(false);
    expect(git(env.bare, 'ls-tree', '-r', '--name-only', 'main')).not.toContain('README.md');
    expect(await debts()).toEqual([]);
  });
});

describe('#7067 item 5: a soft delete frees the slug loc for the sync', () => {
  it('the repair by soft delete: delete, push, sync; the legacy root takes the slug loc and nothing is lost', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    const child = await makeNode('child', 'child');
    // The slug node and the legacy root each link the same child by the same name: the derived loc the root's edge gets at
    // the slug loc is the one the deleted node's edge still holds.
    await db.edge.create({ data: { memoryId, sourceId: slug.id, targetId: child.id, name: 'uses', loc: deriveEdgeLoc(SLUG, 'uses', 'child'), locAuthored: false } });
    const rootEdge = await db.edge.create({ data: { memoryId, sourceId: root.id, targetId: child.id, name: 'uses', loc: deriveEdgeLoc('', 'uses', 'child'), locAuthored: false } });
    badPush(slug.id);
    await db.node.update({ where: { id: slug.id }, data: { deletedAt: new Date() } });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    expect((await sync()).error).toBeUndefined();

    expect(await db.node.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ loc: SLUG, content: LEGACY_TEXT, deletedAt: null });
    const kept = await db.node.findUniqueOrThrow({ where: { id: slug.id } });
    expect(kept).toMatchObject({ loc: archivedTombstoneLoc(SLUG, slug.id), content: SLUG_TEXT });
    expect(kept.deletedAt).not.toBeNull();
    expect((await db.edge.findUniqueOrThrow({ where: { id: rootEdge.id } })).loc).toBe(deriveEdgeLoc(SLUG, 'uses', 'child'));
    expect((await sync()).error).toBeUndefined();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(LEGACY_TEXT);
  });

  it('a README.md written in the repository after the slug page was deleted is imported as the new front page', async () => {
    const gone = await makeNode(SLUG, SLUG_TEXT, { deletedAt: new Date() });
    const id = generateId();
    writeFrontmatterNode(join(local, 'README.md'), { id, name: 'New page' }, 'a new front page');

    expect((await sync()).error).toBeUndefined();

    expect(await db.node.findUniqueOrThrow({ where: { id } })).toMatchObject({ loc: SLUG, deletedAt: null });
    expect(await db.node.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({ loc: archivedTombstoneLoc(SLUG, gone.id), content: SLUG_TEXT });
  });

  it('control: a LIVE node at the slug loc still refuses the sync, and nothing moves', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    writeFrontmatterNode(join(local, 'README.md'), { id: root.id, name: 'Root' }, LEGACY_TEXT);
    expect((await sync()).error).toContain('root README slug is occupied');
    expect(await db.node.findUniqueOrThrow({ where: { id: slug.id } })).toMatchObject({ loc: SLUG });
    expect(await db.node.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ loc: '' });
  });

  it('control: a README.md without the legacy root id still refuses, so a soft delete alone does not lose that root', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    badPush(slug.id);
    await db.node.update({ where: { id: slug.id }, data: { deletedAt: new Date() } });
    expect((await sync()).error).toContain('root README must carry the existing live root id');
    expect(await db.node.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ loc: '', content: LEGACY_TEXT });
    expect(await db.node.findUniqueOrThrow({ where: { id: slug.id } })).toMatchObject({ loc: SLUG });
  });
});
