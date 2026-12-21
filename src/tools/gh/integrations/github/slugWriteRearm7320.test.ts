/**
 * #7320 (follow-up of #7309, #7075 item 2): while a memory has two root pages, the slug node's refused mirror write ends
 * `EXHAUSTED` (#7075 item 2). When the conflict clears the row is re-armed, so the retry sweep lands the file instead of
 * waiting for that node's next write or a full push (cor:int:010:01, the Decided written-node rule: "the ordinary mirror
 * settles the debt when its write lands; otherwise the retry sweep applies it").
 *
 * The spec check's three conditions (issue #7320, Victor): (1) only a live slug node's WRITE row is re-armed; (2) every way the
 * conflict clears re-arms: the legacy root (loc '') soft-deleted, hard-deleted, or moved to another loc; (3) both orders against
 * the legacy root's own README.md removal end with README.md holding the slug node.
 *
 * The real-git harness of twoRootPagesFollowups7075.test.ts: a temp BARE remote, no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({ root: '', bare: '' }));
const TOKEN = 'tok-7320-secret';
const SOURCE = 'https://github.com/acme/repo-7320.git';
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

import { gitMirrorSweepTick, MAX_ATTEMPTS } from '../../jobs/sweepGitMirrorObligations.js';
import { archivedTombstoneLoc } from '../../../../modules/core/lib/tombstoneArchive.js';
import { validateMemoryNodes } from '../../../../modules/core/lib/memoryValidation.js';
import { markCiphertext } from '../../../../shared/lib/crypto.js';
import { memoryLocalPath } from './gitMirrorCheckout.js';
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf-8', env: { ...process.env, ...IDENT } }).trim();

const SLUG = 'repo7320';
const LEGACY_TEXT = 'THE REAL README TEXT';
const SLUG_TEXT = 'the slug node text';
const OWNER_REPO = 'acme/repo-7320';
let memoryId: string;
let local: string;

const makeNode = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc || 'Root', content, tags: [], ...extra } });
const legacyRoot = () => makeNode('', LEGACY_TEXT, { ownerRepo: OWNER_REPO });
const slugNode = () => makeNode(SLUG, SLUG_TEXT);
const remoteReadme = () => git(env.bare, 'show', 'main:README.md');
const later = (minutes = 1) => new Date(Date.now() + minutes * 60_000);
const debts = () => db.gitMirrorObligation.findMany({
  where: { memoryId }, select: { nodeId: true, kind: true, removeLoc: true, state: true, errorClass: true }, orderBy: [{ kind: 'asc' }, { nodeId: 'asc' }],
});
const sync = async () =>
  syncGraphFromGithub(await db.memory.findUniqueOrThrow({ where: { id: memoryId }, include: { organization: true } }) as MemoryWithOrg);

/** The state a push before #7067 left behind: README.md on the branch holds the slug node's id and text. */
function badPush(slugId: string) {
  writeFrontmatterNode(join(local, 'README.md'), { id: slugId, name: SLUG, author: 'A Human' } as Parameters<typeof writeFrontmatterNode>[1], SLUG_TEXT);
  git(local, 'add', 'README.md');
  git(local, 'commit', '-m', 'bad push');
  git(local, 'push', env.bare, 'main');
}

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-7320-'));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await cleanDb(db);
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-7320-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-7320-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org7320', graphName: SLUG });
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

/** The state #7075 item 2 pins: a legacy root owns README.md, the slug node's write is refused and runs out of retries. */
async function exhaustedSlugWrite() {
  const root = await legacyRoot();
  expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
  const slug = await slugNode();
  await gitMirrorSweepTick(db, later());
  // Skip the backoff of the middle attempts; the last one runs for real.
  await db.gitMirrorObligation.updateMany({ where: { memoryId, nodeId: slug.id }, data: { attempts: MAX_ATTEMPTS - 1 } });
  await gitMirrorSweepTick(db, later(365 * 24 * 60));
  expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'EXHAUSTED', errorClass: 'TREE_WRITE' }]);
  expect(remoteReadme()).toContain(LEGACY_TEXT);
  return { root, slug };
}

const CLEARS: Array<[string, (rootId: string) => Promise<unknown>]> = [
  ['soft-deleted', (id) => db.node.update({ where: { id }, data: { deletedAt: new Date() } })],
  ['hard-deleted', (id) => db.node.delete({ where: { id } })],
  ['moved to another loc', (id) => db.node.update({ where: { id }, data: { loc: 'old-front-page' } })],
];

describe('#7320 the slug node\'s EXHAUSTED write is re-armed when the legacy root leaves README.md', () => {
  it.each(CLEARS)('the legacy root %s: the row is PENDING again, owed to the sweep', async (_how, clear) => {
    const { root, slug } = await exhaustedSlugWrite();

    await clear(root.id);

    // A moved root owes its own write at the new loc; the slug node's row is the one that must be live again.
    expect((await debts()).filter((d) => d.nodeId === slug.id)).toEqual([expect.objectContaining({ kind: 'WRITE', state: 'PENDING', errorClass: 'PENDING' })]);
  }, 30_000);

  it('the legacy root soft-deleted: the sweep lands the slug node as README.md', async () => {
    const { root } = await exhaustedSlugWrite();
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });

    await gitMirrorSweepTick(db, later());

    expect(await debts()).toEqual([]);
    expect(remoteReadme()).toContain(SLUG_TEXT);
    expect(remoteReadme()).not.toContain(LEGACY_TEXT);
  }, 30_000);

  // #7069 (main): a README.md that names a page of this memory that is not soft-deleted is the repository's own, and refuses the
  // slug node's write (RepositoryOwnsReadmeError). A hard-deleted root has no row left to say the file was its mirror, and a moved
  // one is still live, so the re-armed write is tried and refused again: still owed (FAILED / TREE_WRITE, one more attempt),
  // README.md untouched. The re-arm does its part (the row is live again); the file is the full push's to settle. Pinned as the
  // limit it is, so a change to that rule shows here.
  it.each(CLEARS.slice(1))('the legacy root %s: the re-armed write is refused by the leftover README.md (#7069) and stays owed', async (_how, clear) => {
    const { root, slug } = await exhaustedSlugWrite();
    await clear(root.id);

    await gitMirrorSweepTick(db, later());

    expect((await debts()).filter((d) => d.nodeId === slug.id)).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);
    expect(remoteReadme()).toContain(LEGACY_TEXT);
    expect(remoteReadme()).not.toContain(SLUG_TEXT);
  }, 30_000);

  it('only an EXHAUSTED write is re-armed: a FAILED one keeps its attempts, and another node\'s EXHAUSTED write stays', async () => {
    const { root, slug } = await exhaustedSlugWrite();
    const other = await makeNode('other', 'other text');
    await db.gitMirrorObligation.updateMany({ where: { memoryId, nodeId: other.id }, data: { state: 'EXHAUSTED', errorClass: 'TREE_WRITE', attempts: MAX_ATTEMPTS } });
    await db.gitMirrorObligation.updateMany({ where: { memoryId, nodeId: slug.id }, data: { state: 'FAILED', attempts: 4 } });

    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });

    expect(await db.gitMirrorObligation.findMany({ where: { memoryId }, select: { nodeId: true, state: true, attempts: true }, orderBy: { nodeId: 'asc' } }))
      .toEqual([{ nodeId: slug.id, state: 'FAILED', attempts: 4 }, { nodeId: other.id, state: 'EXHAUSTED', attempts: MAX_ATTEMPTS }].sort((a, b) => a.nodeId.localeCompare(b.nodeId)));
  }, 30_000);

  it('a slug node that is gone owes no write: removing the legacy root afterwards revives nothing', async () => {
    const { root, slug } = await exhaustedSlugWrite();
    await db.node.update({ where: { id: slug.id }, data: { deletedAt: new Date() } });
    expect((await debts()).filter((d) => d.kind === 'WRITE')).toEqual([]);

    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });

    expect((await debts()).filter((d) => d.kind === 'WRITE')).toEqual([]);
  }, 30_000);

  it('order 1: the re-armed write lands first, then the full push\'s removal of the deleted root skips README.md', async () => {
    const { root, slug } = await exhaustedSlugWrite();
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });
    await gitMirrorSweepTick(db, later());
    expect(remoteReadme()).toContain(SLUG_TEXT);

    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    expect(remoteReadme()).toContain(SLUG_TEXT);
    expect(remoteReadme()).toContain(slug.id);
  }, 30_000);

  it('order 2: the full push removes the deleted root\'s README.md first, then the re-armed write lands', async () => {
    const { root, slug } = await exhaustedSlugWrite();
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    await gitMirrorSweepTick(db, later());

    expect(remoteReadme()).toContain(SLUG_TEXT);
    expect(remoteReadme()).toContain(slug.id);
    expect(await debts()).toEqual([]);
  }, 30_000);
});

describe('#7320 the guards of the re-arm, each pinned directly', () => {
  const state = async (nodeId: string) => (await db.gitMirrorObligation.findFirstOrThrow({ where: { memoryId, nodeId, kind: 'WRITE' } })).state;
  const exhaust = (nodeId: string) => db.gitMirrorObligation.updateMany({ where: { memoryId, nodeId }, data: { state: 'EXHAUSTED', errorClass: 'TREE_WRITE', attempts: MAX_ATTEMPTS } });

  it('a WRITE row of a node that is not live at the slug loc is not revived, even if one is somehow there', async () => {
    const root = await legacyRoot();
    const gone = await makeNode(SLUG, SLUG_TEXT, { deletedAt: new Date() });
    // The delete trigger removes a deleted node's WRITE row, so a stale one is made by hand: the join on the live node is what stops it.
    await db.gitMirrorObligation.create({ data: { memoryId, nodeId: gone.id, kind: 'WRITE', removeLoc: '', branch: 'main', state: 'EXHAUSTED', errorClass: 'TREE_WRITE', attempts: MAX_ATTEMPTS, attemptSeq: 1n } as never });

    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });

    expect(await state(gone.id)).toBe('EXHAUSTED');
  });

  it('a legacy root that was already a tombstone clears nothing: purging it does not re-arm', async () => {
    const root = await legacyRoot();
    const slug = await slugNode();
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });
    await exhaust(slug.id);

    await db.node.delete({ where: { id: root.id } });

    expect(await state(slug.id)).toBe('EXHAUSTED');
  });
});
