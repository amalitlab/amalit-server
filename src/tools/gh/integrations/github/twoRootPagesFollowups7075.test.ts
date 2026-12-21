/**
 * #7075 — follow-ups from #7072 (#7067, two root pages). Pinned here:
 * 1. the sync writes no row before the README candidates' row-lock scan: the slug tombstone's archive comes after it;
 * 2. while a memory has two root pages, the slug node's refused mirror write stays owed (FAILED / TREE_WRITE, then
 *    EXHAUSTED at the cap, re-armed by the node's next write) and stays a problem in memory validation;
 * 3. a legacy root with a ciphertext payload keeps README.md and the removal stays owed; a soft-deleted slug node from
 *    the synced repository is deleted for good by the sync's repo-wins cleanup.
 *
 * The real-git harness of twoRootPages7067.test.ts (the #5640 harness): a temp BARE remote, no network.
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
const TOKEN = 'tok-7075-secret';
const SOURCE = 'https://github.com/acme/repo-7075.git';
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

const SLUG = 'repo7075';
const LEGACY_TEXT = 'THE REAL README TEXT';
const SLUG_TEXT = 'the slug node text';
const OWNER_REPO = 'acme/repo-7075';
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
  env.root = mkdtempSync(join(tmpdir(), 'hadron-7075-'));
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
  await cleanDb(db);
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-7075-bare-'));
  git(env.bare, 'init', '--bare', '-b', 'main');
  const seed = mkdtempSync(join(tmpdir(), 'hadron-7075-seed-'));
  git(seed, 'init', '-b', 'main');
  git(seed, 'commit', '--allow-empty', '-m', 'seed');
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'org7075', graphName: SLUG });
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

describe('#7075 item 1: the sync writes no row before its first row-lock scan', () => {
  // Both cases hold one row and start a sync that must wait on it. The tombstone's id sorts after the held row's, so a
  // scan that takes node rows in id order is stopped by the held row before it can reach the tombstone.
  it.each([
    ['README candidates\' scan (no file carries a role, so no prelock of the whole memory)', false],
    ['the prelock of the whole memory (a file carries a role)', true],
  ])('a sync with a slug tombstone to archive leaves the tombstone untouched while it waits in %s', async (_label, withRole) => {
    const [heldId, childId, goneId] = [generateId(), generateId(), generateId()].sort();
    const gone = await makeNode(SLUG, SLUG_TEXT, { id: goneId, deletedAt: new Date() });
    // A live P / P:README pair whose files the repository also holds: a README candidate, so the sync locks its rows.
    const parent = await makeNode('page', 'parent', { id: heldId });
    const child = await makeNode('page:README', 'child', { id: childId });
    writeFrontmatterNode(join(local, 'README.md'), { id: generateId(), name: 'New page' }, 'a new front page');
    writeFrontmatterNode(join(local, 'page.md'), { id: parent.id, name: 'page', ...(withRole ? { role: 'note' } : {}) } as Parameters<typeof writeFrontmatterNode>[1], 'parent');
    writeFrontmatterNode(join(local, 'page', 'README.md'), { id: child.id, name: 'README' }, 'child');
    let tombstoneFree: boolean | undefined;

    let pending!: ReturnType<typeof sync>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM nodes WHERE id = ${parent.id} FOR UPDATE`;
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      pending = sync();
      try {
        // Probe the wait itself, not the sync's query text: a backend of this database that this transaction blocks.
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`;
          expect(waiting).toBe(true);
        }, { timeout: 10_000, interval: 25 });
      } catch (err) {
        // The probe timed out: the sync is not waiting on us. Rolling back lets it finish, and a failure of it must not
        // surface as an unhandled rejection that hides this one.
        pending.catch(() => {});
        throw err;
      }
      // The sync waits on the rows. Had it archived the tombstone first, it would hold that row now.
      const free = await db.$queryRaw<Array<{ id: string }>>`SELECT id FROM nodes WHERE id = ${gone.id} FOR UPDATE SKIP LOCKED`;
      tombstoneFree = free.length === 1;
    }, { timeout: 20_000 });
    const result = await pending;

    expect(tombstoneFree).toBe(true);
    expect(result.error).toBeUndefined();
    expect(await db.node.findUniqueOrThrow({ where: { id: gone.id } })).toMatchObject({ loc: archivedTombstoneLoc(SLUG, gone.id), content: SLUG_TEXT });
    expect(await db.node.findUniqueOrThrow({ where: { id: parent.id } })).toMatchObject({ loc: 'page', deletedAt: null });
    expect(await db.node.findUniqueOrThrow({ where: { id: child.id } })).toMatchObject({ loc: 'page:README', deletedAt: null });
  }, 30_000);
});

describe('#7075 item 2: the refused write of the slug node stays owed, and stays a problem', () => {
  it('kept FAILED / TREE_WRITE, EXHAUSTED at the cap but never dropped, reported by validation, re-armed by the next write', async () => {
    await legacyRoot();
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();
    const text = remoteReadme();
    const slug = await slugNode();
    await gitMirrorSweepTick(db, later());
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'FAILED', errorClass: 'TREE_WRITE' }]);

    // Skip the backoff of the middle attempts by setting the count directly (so `attempts` is not evidence of the retries
    // in between); the last attempt runs for real.
    await db.gitMirrorObligation.updateMany({ where: { memoryId, nodeId: slug.id }, data: { attempts: MAX_ATTEMPTS - 1 } });
    await gitMirrorSweepTick(db, later(365 * 24 * 60));

    expect(remoteReadme()).toBe(text);
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'EXHAUSTED', errorClass: 'TREE_WRITE' }]);
    const report = await validateMemoryNodes(db, memoryId);
    const finding = report.findings.find((f) => f.kind === 'GIT_MIRROR_FAILED' && f.nodeId === slug.id);
    expect(finding).toMatchObject({ nodeLoc: SLUG });
    expect(finding?.detail).toContain('TREE_WRITE');
    expect(finding?.detail).toContain('retries stopped');
    expect(report.totalProblems).toBe(1);
    expect(report.totalInformational).toBe(0);

    await db.node.update({ where: { id: slug.id }, data: { content: 'edited' } });
    // Re-armed from the start: the count is back to one attempt's worth, and the error class of the last failure is cleared.
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'WRITE', removeLoc: '', state: 'PENDING', errorClass: 'PENDING' }]);
    expect((await db.gitMirrorObligation.findMany({ where: { memoryId, nodeId: slug.id }, select: { attempts: true } })).map((o) => o.attempts)).toEqual([1]);
  }, 30_000);
});

describe('#7075 item 3: the two cases #7072 left without a pin', () => {
  it('a legacy root whose payload is ciphertext: README.md is kept and the removal of the slug node stays owed', async () => {
    await makeNode('', markCiphertext('Y2lwaGVydGV4dA=='), { ownerRepo: OWNER_REPO });
    const slug = await slugNode();
    badPush(slug.id);
    const text = remoteReadme();
    await db.node.update({ where: { id: slug.id }, data: { deletedAt: new Date() } });

    await gitMirrorSweepTick(db, later());

    expect(remoteReadme()).toBe(text);
    expect(await debts()).toEqual([{ nodeId: slug.id, kind: 'REMOVE', removeLoc: SLUG, state: 'FAILED', errorClass: 'TREE_WRITE' }]);
  }, 30_000);

  it('a soft-deleted slug node from the synced repository: push and sync succeed, and the cleanup deletes it for good', async () => {
    const root = await legacyRoot();
    const slug = await makeNode(SLUG, SLUG_TEXT, { ownerRepo: OWNER_REPO, deletedAt: new Date() });
    expect((await pushMemoryToGit(memoryId)).error).toBeUndefined();

    expect((await sync()).error).toBeUndefined();

    expect(await db.node.findUnique({ where: { id: slug.id } })).toBeNull();
    expect(await db.node.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ loc: SLUG, content: LEGACY_TEXT, deletedAt: null });
    expect(remoteReadme()).toContain(LEGACY_TEXT);
  }, 30_000);
});
