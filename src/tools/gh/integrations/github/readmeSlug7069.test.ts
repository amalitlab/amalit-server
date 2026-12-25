/**
 * #7069 — a node at the memory's slug loc that the repository did not author must not replace the repository's root
 * README.md (cor:int:010:01, "How a node's address is derived"; Holger's ruling of 2026-10-16 on #1228: the repository's
 * root page wins the slug over a node made through the API). "Did not author" is the sync's own test: the README's front
 * matter does not carry the node's id and the node's `ownerRepo` is not this repository. Pinned here: the full push refuses
 * before it writes anything; no mirror path writes the node there; the controls that still write; and the manifest the push
 * made itself (unedited: replaceable; edited: the repository's page).
 *
 * Real git against a temp BARE remote, no network (the #7067 harness).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-7069-secret';
const SOURCE = 'https://github.com/acme/repo-7069.git';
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
import { acquireLockSet } from '../../../../modules/core/lib/nodeSubtreeLock.js';
import { archivedTombstoneLoc } from '../../../../modules/core/lib/tombstoneArchive.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { mirrorNodeMoveToGit } from './mirrorNodeMove.js';
import { handleNodeWrittenForGit } from './nodeWrittenSubscriber.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

const SLUG = 'repo7069';
const REPO_README = '# hadron-mcp\n\nThe repository front page.\n';
const SLUG_TEXT = 'the slug node text';
let memoryId: string;
let orgId: string;
let local: string;

const makeNode = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc || 'Root', content, tags: [], ...extra } });
const slugNode = (content = SLUG_TEXT, extra: Record<string, unknown> = {}) => makeNode(SLUG, content, extra);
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

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-7069-'));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await cleanDb(db);
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-7069-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-7069-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org7069', graphName: SLUG });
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


/** Commit and push `text` as the repository's own root page (README.md or .hadron/README.md). */
function repoPage(text: string, path = 'README.md') {
  const file = join(local, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf-8');
  git(local, 'add', '-A');
  git(local, 'commit', '-m', 'the repository front page');
  git(local, 'push', env.bare, 'main');
}
const REPO_OWNED = 'acme/repo-7069';
const unchanged = (before: string, path = 'README.md') => {
  expect(tip()).toBe(before);
  expect(git(local, 'rev-parse', 'HEAD')).toBe(before);
  expect(git(local, 'status', '--porcelain')).toBe('');
  expect(git(env.bare, 'show', `main:${path}`)).toContain('The repository front page.');
};
const CODE = 'GIT_ROOT_README_OWNED_BY_REPOSITORY';

describe('#7069 items 1-3: the full push refuses to replace the repository README with an API-made slug node', () => {
  it.each([
    ['an empty node', ''],
    ['a node with text', SLUG_TEXT],
  ])('%s: refuses before it writes, commits or pushes, under a typed code that names the node and the repair', async (_n, content) => {
    repoPage(REPO_README);
    const slug = await slugNode(content);
    await makeNode('docs', 'ordinary');
    const before = tip();

    const result = await pushMemoryToGit(memoryId);

    expect(result).toMatchObject({ nodeCount: 0, errorCode: CODE });
    expect(result.error).toContain(slug.id);
    expect(result.error).toMatch(/front matter/);
    expect(result.error).toMatch(/sync/);
    unchanged(before);
    expect(existsSync(join(local, 'docs.md'))).toBe(false);
    expect(git(local, 'remote', 'get-url', 'origin')).toBe(SOURCE);
  });

  it('a README whose front matter names another node, or no id, is not the slug node\'s', async () => {
    await slugNode();
    for (const text of [`---\nid: ${generateId()}\nname: other\n---\n\nThe repository front page.\n`, `---\nname: hadron-mcp\n---\n\nThe repository front page.\n`]) {
      repoPage(text);
      const before = tip();
      expect(await pushMemoryToGit(memoryId)).toMatchObject({ nodeCount: 0, errorCode: CODE });
      expect(tip()).toBe(before);
      expect(readFileSync(join(local, 'README.md'), 'utf-8')).toBe(text);
    }
  });

  it('.hadron/README.md is the root page too', async () => {
    repoPage(REPO_README, '.hadron/README.md');
    await slugNode();
    const before = tip();
    expect(await pushMemoryToGit(memoryId)).toMatchObject({ nodeCount: 0, errorCode: CODE });
    unchanged(before, '.hadron/README.md');
  });

  it('the mutation answers with that code, not a plain fault', async () => {
    repoPage(REPO_README);
    await slugNode();
    const user = await db.user.create({ data: { id: generateId(), email: 'admin@7069.test' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: 'ADMIN' } });
    const error = await gitMirrorMutations.pushMemoryToGit(null, { ref: memoryId }, { db, userId: user.id, roles: ['READER'] } as never)
      .then(() => null, (e: unknown) => e as { extensions: { code: string } });
    expect(error?.extensions?.code).toBe(CODE);
  });
});

describe('#7069 item 4: no mirror path writes the slug node over the repository README', () => {
  it('the ordinary mirror leaves README.md alone, the node write succeeds and the file stays owed', async () => {
    repoPage(REPO_README);
    const slug = await slugNode();
    const before = tip();
    await db.node.update({ where: { id: slug.id }, data: { content: 'edited' } });

    await written(slug.id);

    unchanged(before);
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);
    expect((await db.node.findUniqueOrThrow({ where: { id: slug.id } })).content).toBe('edited');
  });

  it('the retry sweep leaves README.md alone, keeps that write owed, and still applies its sibling', async () => {
    repoPage(REPO_README);
    const slug = await slugNode();
    await makeNode('docs', 'ordinary');

    await gitMirrorSweepTick(db, later());

    expect(git(env.bare, 'show', 'main:README.md')).toContain('The repository front page.');
    expect(git(env.bare, 'show', 'main:docs.md')).toContain('ordinary');
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);
  });

  it('a node moved onto the slug loc does not take README.md', async () => {
    repoPage(REPO_README);
    const mover = await makeNode('page', 'a page');
    await gitMirrorSweepTick(db, later());
    const before = tip();
    await db.node.update({ where: { id: mover.id }, data: { loc: SLUG } });

    await mirrorNodeMoveToGit(db, { srcMemoryId: memoryId, destMemoryId: memoryId, moved: [{ id: mover.id, previousLoc: 'page' }] });

    unchanged(before);
    expect((await debts()).map((d) => d.kind)).toContain('WRITE');
  });
});

describe('#7069 controls: what still writes the root page', () => {
  it('a node that came from this repository by a sync owns the README, as today', async () => {
    repoPage(REPO_README);
    await slugNode(SLUG_TEXT, { ownerRepo: REPO_OWNED });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(SLUG_TEXT);
  });

  it('a README that carries the slug node id is written, as today', async () => {
    const slug = await slugNode();
    repoPage(`---\nid: ${slug.id}\nname: ${SLUG}\n---\n\nold text\n`);
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(SLUG_TEXT);
  });

  it('no README at all: the push creates it from the slug node, as today', async () => {
    await slugNode();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(SLUG_TEXT);
  });

  it('the ordinary mirror writes the README when it carries the slug node id', async () => {
    const slug = await slugNode();
    repoPage(`---\nid: ${slug.id}\nname: ${SLUG}\n---\n\nold text\n`);
    await db.node.update({ where: { id: slug.id }, data: { content: 'edited' } });
    await written(slug.id);
    expect(remoteReadme()).toContain('edited');
  });
});

describe('#7069 item 5: the manifest the push wrote itself', () => {
  async function manifestPushed() {
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toMatch(/^---\n[\s\S]*urn:/);
    expect(remoteReadme()).not.toMatch(/^id:/m);
  }

  it('unedited: a slug node made afterwards replaces it', async () => {
    await manifestPushed();
    await slugNode();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    expect(remoteReadme()).toContain(SLUG_TEXT);
  });

  it('edited in the repository: it is the repository\'s page and the push refuses', async () => {
    await manifestPushed();
    writeFileSync(join(local, 'README.md'), readme() + '\nA line a person added.\n', 'utf-8');
    git(local, 'commit', '-am', 'edit the manifest');
    git(local, 'push', env.bare, 'main');
    await slugNode();
    const before = tip();
    expect(await pushMemoryToGit(memoryId)).toMatchObject({ nodeCount: 0, errorCode: CODE });
    expect(tip()).toBe(before);
    expect(remoteReadme()).toContain('A line a person added.');
  });
});
