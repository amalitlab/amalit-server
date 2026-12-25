/**
 * #430 (first slice) — a mirror attempt that did not land leaves a durable, redacted obligation row (Refs #430, #425).
 *
 * Real git against a temp BARE remote, no network (the #2308 harness: `execGit` runs real git with every protocol refused
 * but `file`, and one `insteadOf` rule rewrites the memory's github URL to the bare repo). `gitBranch.js` is NOT mocked.
 * Rows are read straight from `git_mirror_obligations`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from 'node:util';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { isAbsolute, join } from 'path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const env = vi.hoisted(() => ({
  failure: null as unknown, tokenFails: false, root: '', bare: '', failOn: null as null | ((args: string[]) => boolean),
  stdoutFor: null as null | ((args: string[]) => string | null),
}));
const TOKEN = 'tok-430-secret';
vi.mock('./githubApp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./githubApp.js')>()),
  getInstallationToken: vi.fn(async () => { if (env.tokenFails) throw new Error(`boom ${TOKEN}`); return TOKEN; }),
}));
vi.mock('../../../../shared/config.js', () => ({ get GRAPHS_PATH() { return env.root; } }));
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    if (env.failOn?.(args)) throw env.failure ?? new Error('Git command failed. Check the repository and branch, then retry.');
    const forged = env.stdoutFor?.(args);
    if (forged != null) return { stdout: forged, stderr: '' };
    try {
      const stdout = execFileSync('git', [
        '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
        '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
        '-c', `url.${env.bare}.insteadOf=${SOURCE.replace('https://github.com/', `https://x-access-token:${TOKEN}@github.com/`)}`,
        ...args,
      ], { ...options, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { stdout, stderr: '' };
    } catch {
      throw new Error('Git command failed. Check the repository and branch, then retry.');
    }
  }),
}));

import { withMirrorCheckout } from './gitMirrorCheckout.js';
import { psqlEnvFromUrl } from '../../../../shared/test/dbWorkers.js';
import { writeNodeToGit } from './writeNodeToGit.js';
import { settleMirrorObligations, takeAttemptSeq, type MirrorObligationRef } from './mirrorObligations.js';

describe('psqlEnvFromUrl (#4978)', () => {
  it('moves the credentials into PG* variables and ignores the query parameters Prisma uses, schema and the pool settings (#8372)', () => {
    expect(psqlEnvFromUrl('postgresql://u%40x:p%2Fw%3Ad@db.example:6543/my%20db?schema=public&connection_limit=5&pool_timeout=3')).toEqual({
      PGHOST: 'db.example', PGPORT: '6543', PGUSER: 'u@x', PGPASSWORD: 'p/w:d', PGDATABASE: 'my db',
    });
  });
  it('omits what the URL does not carry', () => {
    expect(psqlEnvFromUrl('postgresql://holger@localhost:5432/hadron')).toEqual({ PGHOST: 'localhost', PGPORT: '5432', PGUSER: 'holger', PGDATABASE: 'hadron' });
  });
  // #8334: the one query parameter it reads. On the socket-form URL the host is the socket directory, not `localhost`.
  it('takes PGHOST from ?host=, the socket directory, and still reads nothing else from the query', () => {
    expect(psqlEnvFromUrl('postgresql://holger@localhost/hadron_test?host=/var/run/postgresql&connection_limit=5&application_name=t&options=-c%20x%3Dy'))
      .toEqual({ PGHOST: '/var/run/postgresql', PGUSER: 'holger', PGDATABASE: 'hadron_test' });
  });
});

const SOURCE = 'https://github.com/acme/repo.git';
const IDENT = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT } }).trim();

let memoryId: string;
let local: string;
let errors: string[];

/** Seed the bare remote: `main` (HEAD) and optionally `develop` one commit ahead of it. */
function seedRemote(opts: { develop?: boolean; empty?: boolean } = {}) {
  git(env.bare, 'init', '--bare', '-b', 'main');
  if (opts.empty) return;
  const seed = mkdtempSync(join(tmpdir(), 'hadron-seed-'));
  git(seed, 'init', '-b', 'main');
  writeFileSync(join(seed, 'seed.txt'), 'seed');
  git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'seed');
  if (opts.develop) {
    git(seed, 'checkout', '-b', 'develop');
    writeFileSync(join(seed, 'dev.txt'), 'dev');
    git(seed, 'add', '-A'); git(seed, 'commit', '-m', 'dev');
    git(seed, 'checkout', 'main');
  }
  git(seed, 'push', env.bare, '--all');
  rmSync(seed, { recursive: true, force: true });
}

async function setup(opts: { develop?: boolean; empty?: boolean; readBranch?: string; token?: boolean } = {}) {
  seedRemote(opts);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: 'mirror430-org', ...(opts.token ? { githubInstallationId: 4242 } : {}) } });
  const memory = await db.memory.create({
    data: {
      id: generateId(), organizationId: org.id, name: 'mem', urn: 'mirror430-org:mem',
      class: 'knowledge', source: SOURCE, readBranch: opts.readBranch ?? null,
    },
  });
  memoryId = memory.id;
  local = join(env.root, org.urn, 'mem');
  mkdirSync(join(env.root, org.urn), { recursive: true });
  // The clone's origin is the github URL, rewritten to the bare repo by insteadOf.
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`,
    'clone', ...(opts.readBranch ? ['--branch', opts.readBranch] : []), SOURCE, local], { stdio: 'ignore' });
}

const NODE = 'node-430-a';
const WRITE: MirrorObligationRef = { nodeId: NODE, kind: 'WRITE' };
const run = (content: readonly [string, string] | null, obligations: MirrorObligationRef[] = [WRITE]) =>
  withMirrorCheckout({ memoryId, commitSubject: 'mirror write', logPrefix: '[t]', obligations }, ({ localPath }) => {
    if (content) writeFileSync(join(localPath, content[0]), content[1]);
  });
const remoteTip = (branch: string) => {
  try { return git(env.bare, 'rev-parse', `refs/heads/${branch}`); } catch { return null; }
};
const localTip = (branch: string) => git(local, 'rev-parse', `refs/heads/${branch}`);
const rejectPushes = () => {
  const hook = join(env.bare, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n'); chmodSync(hook, 0o755);
};
const allowPushes = () => rmSync(join(env.bare, 'hooks', 'pre-receive'), { force: true });

beforeEach(async () => {
  env.root = mkdtempSync(join(tmpdir(), 'hadron-430-'));
  env.bare = mkdtempSync(join(tmpdir(), 'hadron-430-bare-'));
  env.failOn = null;
  env.failure = null;
  env.stdoutFor = null;
  env.tokenFails = false;
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await cleanDb(db);
});
afterEach(async () => {
  // #8335: a test vitest abandons (a timeout) must not leave the legacy-shaped CHECK in this worker's clone.
  await releaseLegacyTable();
  vi.restoreAllMocks();
  rmSync(env.root, { recursive: true, force: true });
  rmSync(env.bare, { recursive: true, force: true });
});


/** #8335: the connection a still-running `landOnLegacyTable` holds its legacy-table transaction on, if any. */
let legacyClient: pg.Client | null = null;
/**
 * #8335: what afterEach runs, also after vitest abandons a test mid-way. If a `landOnLegacyTable` still holds its
 * connection, terminate that backend (waiting up to 10 s for it to go) so Postgres rolls the transaction back and drops
 * its locks before the next test's cleanDb. Ending the socket alone is not enough: a backend in the middle of a long
 * statement keeps its locks until the statement ends.
 */
async function releaseLegacyTable(
  terminate: (pid: number) => Promise<boolean> = async (pid) => {
    const res = await db.$queryRawUnsafe<{ pg_terminate_backend: boolean }[]>('SELECT pg_terminate_backend($1::int, 10000)', pid);
    return res[0]?.pg_terminate_backend === true;
  },
): Promise<void> {
  const client = legacyClient;
  if (!client) return;
  legacyClient = null;
  const pid = (client as unknown as { processID?: number }).processID;
  let gone: boolean;
  try {
    // #8472: a client with no process id has no backend we can terminate, so the release cannot say its locks are gone.
    if (!pid) throw new Error('releaseLegacyTable: the legacy client has no process id, so its backend cannot be terminated');
    gone = await terminate(pid);
  } finally {
    // #8472: also when the terminate itself rejected, so the socket is never left open.
    await client.end().catch(() => {});
  }
  // #8345: false means the backend was still there after the 10 s wait, or that no backend has this pid (pg_terminate_backend
  // answers false for a pid that no longer exists too); its locks may still be held, so fail here, in afterEach, rather than
  // let the next test meet the lock.
  if (!gone) throw new Error(`releaseLegacyTable: pg_terminate_backend(${pid}) did not end the backend within 10 s (or no such backend); its locks may still be held`);
}

const rows = () => db.gitMirrorObligation.findMany({ where: { memoryId }, orderBy: [{ nodeId: 'asc' }, { kind: 'asc' }, { removeLoc: 'asc' }] });
const row = (extra: Partial<MirrorObligationRef> = {}) => ({
  memoryId, nodeId: NODE, kind: 'WRITE', removeLoc: '', ...extra,
});

describe('a failed mirror attempt leaves a redacted obligation (#430)', () => {
  it('fetch failure logs only bounded metadata and stores only the fixed branch class (#3057)', async () => {
    await setup({ token: true });
    const secret = `https://x-access-token:${TOKEN}@github.com/private/repo Bearer synthetic-3057`;
    env.failure = Object.assign(new Error(secret), { stack: secret, cause: { nested: secret }, token: secret, exitCode: 128, toString: () => secret });
    env.failOn = args => args[0] === 'fetch';
    const captured: unknown[][] = [];
    for (const channel of ['log', 'warn', 'error'] as const) vi.spyOn(console, channel).mockImplementation((...args) => { captured.push(args); });
    expect(await run(['a.txt', 'one'])).toBe('failed');
    const found = await rows();
    expect(found).toEqual([expect.objectContaining({ errorClass: 'BRANCH_SETUP', attempts: 1 })]);
    const text = inspect({ captured, found }, { depth: null });
    for (const fragment of [TOKEN, 'x-access-token', 'synthetic-3057', secret]) expect(text).not.toContain(fragment);
    expect(text).toContain('exitCode: 128');
    expect(text).toContain("phase: 'branch'");
  });

  it('(a) a rejected push records ONE WRITE row with the fixed class, and no token, URL or git text in any column', async () => {
    await setup({ token: true });
    rejectPushes();
    expect(await run(['a.txt', 'one'])).toBe('failed');
    const found = await rows();
    expect(found).toEqual([expect.objectContaining({ ...row(), state: 'FAILED', errorClass: 'PUSH_FAILED', attempts: 1 })]);
    const everything = JSON.stringify(found, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    for (const secret of [TOKEN, 'x-access-token', 'github.com', 'acme/repo', env.bare, 'Git command failed']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('(b) lock order: failure then success leaves no row; success then failure leaves a FAILED row', async () => {
    await setup();
    rejectPushes();
    expect(await run(['a.txt', 'one'])).toBe('failed');
    expect(await rows()).toHaveLength(1);
    allowPushes();
    expect(await run(null)).toBe('mirrored');
    expect(await rows()).toEqual([]);
    // Now a later failure describes newer state: it records.
    rejectPushes();
    expect(await run(['b.txt', 'two'])).toBe('failed');
    expect(await rows()).toEqual([expect.objectContaining({ ...row(), state: 'FAILED', errorClass: 'PUSH_FAILED', attempts: 1 })]);
  });

  it('(b2) a repeated failure bumps attempts and keeps ONE row', async () => {
    await setup();
    rejectPushes();
    await run(['a.txt', 'one']);
    await run(['a.txt', 'two']);
    expect(await rows()).toEqual([expect.objectContaining({ ...row(), errorClass: 'PUSH_FAILED', attempts: 2 })]);
  });

  it('(b3) an out-of-order settle (lower attempt_seq after a higher one) is a no-op, for a failure and for a success', async () => {
    await setup();
    const ref = [WRITE];
    await settleMirrorObligations(db, memoryId, ref, { result: 'failed', errorClass: 'PUSH_FAILED' }, 10n);
    await settleMirrorObligations(db, memoryId, ref, { result: 'failed', errorClass: 'TREE_WRITE' }, 5n);
    await settleMirrorObligations(db, memoryId, ref, { result: 'cleared' }, 7n);
    expect(await rows()).toEqual([expect.objectContaining({ errorClass: 'PUSH_FAILED', attempts: 1, attemptSeq: 10n })]);
    await settleMirrorObligations(db, memoryId, ref, { result: 'cleared' }, 11n);
    expect(await rows()).toEqual([]);
    await settleMirrorObligations(db, memoryId, ref, { result: 'failed', errorClass: 'PUSH_FAILED' }, 12n);
    expect(await rows()).toHaveLength(1);
  });

  it('#3157 equal-sequence failure settlement preserves the existing row, while a newer failure advances it', async () => {
    await setup();
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'failed', errorClass: 'PUSH_FAILED' }, 10n);
    const before = await rows();
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'failed', errorClass: 'LOCK_FAILED' }, 10n);
    expect(await rows()).toEqual(before);
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'failed', errorClass: 'TREE_WRITE' }, 11n);
    expect(await rows()).toEqual([expect.objectContaining({ attempts: 2, attemptSeq: 11n, errorClass: 'TREE_WRITE' })]);
  });

  it('#3157 equal-sequence success settlement preserves the existing row, while a newer success clears it', async () => {
    await setup();
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'failed', errorClass: 'PUSH_FAILED' }, 10n);
    const before = await rows();
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'cleared' }, 10n);
    expect(await rows()).toEqual(before);
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'cleared' }, 11n);
    expect(await rows()).toEqual([]);
  });

  it('(b4) KNOWN LIMIT: a success delete keeps no high-water mark, so a lower-numbered failure arriving after it re-creates the row', async () => {
    await setup();
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'cleared' }, 20n);
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'failed', errorClass: 'PUSH_FAILED' }, 15n);
    // A spurious row, the safe direction; only reachable outside the checkout lock (see mirrorObligations.ts).
    expect(await rows()).toEqual([expect.objectContaining({ errorClass: 'PUSH_FAILED', attemptSeq: 15n })]);
  });

  it('(b5) a settle for one memory never touches another memory\'s rows (success delete and not-mirrored clear are both memory-scoped)', async () => {
    await setup();
    const other = await db.memory.create({ data: { id: generateId(), organizationId: (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId,
      name: 'other', urn: 'mirror430-org:other', class: 'knowledge' } });
    await db.gitMirrorObligation.create({ data: { ...row({}), memoryId: other.id, state: 'FAILED', errorClass: 'PUSH_FAILED', attemptSeq: 1n } as never });
    await settleMirrorObligations(db, memoryId, [WRITE], { result: 'cleared' }, 99n);
    expect(await db.gitMirrorObligation.count({ where: { memoryId: other.id } })).toBe(1);
    await db.memory.update({ where: { id: memoryId }, data: { source: null } });
    expect(await run(['a.txt', 'one'])).toBe('skipped');
    expect(await db.gitMirrorObligation.count({ where: { memoryId: other.id } })).toBe(1);
  });

  it('(l) a sequence that cannot be taken does not stop the mirror: Git still publishes, nothing is recorded, a fixed line is logged', async () => {
    await setup();
    const real = db.$queryRaw.bind(db) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(db, '$queryRaw').mockImplementation(((...a: unknown[]) => {
      const text = String((a[0] as { strings?: string[] })?.strings?.join('') ?? a[0]);
      if (text.includes('git_mirror_attempt_seq')) return Promise.reject(new Error(`seq boom ${TOKEN}`));
      return real(...a);
    }) as never);
    expect(await run(['a.txt', 'one'])).toBe('mirrored');
    spy.mockRestore();
    expect(remoteTip('hadron-updates')).toBe(localTip('hadron-updates'));
    expect(await rows()).toEqual([]);
    expect(errors.some((e) => e.includes('Could not take an attempt number'))).toBe(true);
    expect(errors.join('\n')).not.toContain(TOKEN);
  });

  it('(m) an older "not mirrored" observation, delayed past a newer failed attempt, cannot clear that attempt\'s row', async () => {
    await setup();
    rejectPushes();
    await db.memory.update({ where: { id: memoryId }, data: { source: null } });
    const realExec = db.$executeRaw.bind(db) as (...a: unknown[]) => Promise<number>;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const atClear = new Promise<void>((r) => { entered = r; });
    let first = true;
    const spy = vi.spyOn(db, '$executeRaw').mockImplementation(((...a: unknown[]) => {
      if (first) { first = false; entered(); return gate.then(() => realExec(...a)); }
      return realExec(...a);
    }) as never);
    const older = run(['a.txt', 'one']);       // sees no source, pauses at its clear
    await atClear;
    await db.memory.update({ where: { id: memoryId }, data: { source: SOURCE } });
    expect(await run(['a.txt', 'one'])).toBe('failed'); // a newer attempt: real push rejected, row recorded
    expect(await rows()).toHaveLength(1);
    release();
    expect(await older).toBe('skipped');
    spy.mockRestore();
    expect(await rows()).toEqual([expect.objectContaining({ ...row(), errorClass: 'PUSH_FAILED' })]);
  });

  it('(c) the failure class follows the stage that failed', async () => {
    await setup({ token: true });
    env.tokenFails = true;
    expect(await run(['a.txt', 'one'])).toBe('failed');
    expect((await rows())[0]).toMatchObject({ errorClass: 'TOKEN_UNAVAILABLE', state: 'FAILED' });
    env.tokenFails = false;

    env.failOn = (args) => args[0] === 'fetch';
    expect(await run(['a.txt', 'one'])).toBe('failed');
    expect((await rows())[0]).toMatchObject({ errorClass: 'BRANCH_SETUP', attempts: 2 });
    env.failOn = null;

    const thrown = await withMirrorCheckout(
      { memoryId, commitSubject: 'm', logPrefix: '[t]', obligations: [WRITE] }, () => { throw new Error(`disk ${TOKEN}`); });
    expect(thrown).toBe('failed');
    expect((await rows())[0]).toMatchObject({ errorClass: 'TREE_WRITE', attempts: 3 });
    expect(JSON.stringify(await rows(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain(TOKEN);
  });

  it('(d) a clean tree that is already published clears the row', async () => {
    await setup();
    // Seeded from the real sequence, so the attempt below is strictly newer however many tests ran before this one.
    await db.gitMirrorObligation.create({ data: { ...row(), kind: 'WRITE', state: 'FAILED', errorClass: 'PUSH_FAILED', attemptSeq: await takeAttemptSeq(db) } as never });
    expect(await run(null)).toBe('no-changes');
    expect(await rows()).toEqual([]);
  });

  it('(e) a repository that is configured but not cloned records NOT_CLONED, and a later success clears it', async () => {
    await setup();
    rmSync(local, { recursive: true, force: true });
    expect(await run(['a.txt', 'one'])).toBe('skipped');
    expect(await rows()).toEqual([expect.objectContaining({ ...row(), state: 'NOT_CLONED', errorClass: 'NOT_CLONED' })]);
    execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', `url.${env.bare}.insteadOf=${SOURCE}`, 'clone', SOURCE, local], { stdio: 'ignore' });
    expect(await run(['a.txt', 'one'])).toBe('mirrored');
    expect(await rows()).toEqual([]);
  });

  it('(f) a memory that is not mirrored (no source, no org, encrypted) records NO row and clears an existing one', async () => {
    await setup();
    await db.gitMirrorObligation.create({ data: { ...row(), state: 'FAILED', errorClass: 'PUSH_FAILED', attemptSeq: await takeAttemptSeq(db) } as never });
    await db.memory.update({ where: { id: memoryId }, data: { source: null } });
    expect(await run(['a.txt', 'one'])).toBe('skipped');
    expect(await rows()).toEqual([]);
    await db.memory.update({ where: { id: memoryId }, data: { source: SOURCE } });
    await db.gitMirrorObligation.create({ data: { ...row(), state: 'FAILED', errorClass: 'PUSH_FAILED', attemptSeq: await takeAttemptSeq(db) } as never });
    await db.memory.update({ where: { id: memoryId }, data: { isEncrypted: true } });
    expect(await run(['a.txt', 'one'])).toBe('refused-encrypted');
    expect(await rows()).toEqual([]);
  });

  it('(g) a call that names no obligation records none (no new write triggers)', async () => {
    await setup();
    rejectPushes();
    expect(await withMirrorCheckout({ memoryId, commitSubject: 'm', logPrefix: '[t]' }, ({ localPath }) => {
      writeFileSync(join(localPath, 'a.txt'), 'one');
    })).toBe('failed');
    expect(await rows()).toEqual([]);
  });

  it('(h) a WRITE and two REMOVE rows for different old locs coexist; a REMOVE row survives its node hard delete; the memory cascades them', async () => {
    await setup();
    rejectPushes();
    const refs: MirrorObligationRef[] = [
      WRITE, { nodeId: NODE, kind: 'REMOVE', removeLoc: 'old:one' }, { nodeId: NODE, kind: 'REMOVE', removeLoc: 'old:two' },
    ];
    expect(await run(['a.txt', 'one'], refs)).toBe('failed');
    expect((await rows()).map(r => [r.kind, r.removeLoc])).toEqual([['WRITE', ''], ['REMOVE', 'old:one'], ['REMOVE', 'old:two']]);
    // No FK to nodes: deleting a node that never existed or no longer does cannot touch these rows.
    await db.node.deleteMany({ where: { id: NODE } });
    expect(await rows()).toHaveLength(3);
    // A success settle for only the first removal clears only that row.
    allowPushes();
    expect(await run(null, [{ nodeId: NODE, kind: 'REMOVE', removeLoc: 'old:one' }])).toBe('mirrored');
    expect((await rows()).map(r => r.removeLoc)).toEqual(['', 'old:two']);
    await db.memory.delete({ where: { id: memoryId } });
    expect(await db.gitMirrorObligation.count()).toBe(0);
  });

  it('(i) writeNodeToGit names the node it mirrors, so a failure from the event path leaves that node\'s row', async () => {
    await setup();
    rejectPushes();
    const node = { id: NODE, loc: 'topic', name: 'Topic', nodeType: null, objectType: null, alias: null, description: null, abstract: null,
      abstractOriginHash: null, contentHash: null, content: 'body', tags: [], seq: null, data: null, properties: null, role: null,
      isRunnable: null, isPlaceholder: false, outgoingEdges: [] };
    await writeNodeToGit(node as never, '', null, memoryId);
    expect(await rows()).toEqual([expect.objectContaining({ ...row(), errorClass: 'PUSH_FAILED' })]);
  });

  it('(j) the CHECK refuses a free-text error class, a REMOVE with no loc and a WRITE with one', async () => {
    await setup();
    const insert = (over: Record<string, unknown>) => db.gitMirrorObligation.create({
      data: { ...row(), state: 'FAILED', errorClass: 'PUSH_FAILED', attemptSeq: 1n, ...over } as never });
    await expect(insert({ errorClass: 'fatal: could not read from https://x-access-token:abc@github.com' })).rejects.toThrow();
    await expect(insert({ kind: 'REMOVE', removeLoc: '' })).rejects.toThrow();
    await expect(insert({ kind: 'WRITE', removeLoc: 'old' })).rejects.toThrow();
    await expect(insert({ state: 'NOT_CLONED', errorClass: 'PUSH_FAILED' })).rejects.toThrow();
    // #425 review: the state/error_class pairing is closed in BOTH directions. 'PENDING' is the
    // trigger's word alone — a PENDING row wears it and no other state does, EXHAUSTED included (a debt that
    // was never attempted cannot have run out of attempts) — and a captured debt is no failure class.
    await expect(insert({ errorClass: 'PENDING' })).rejects.toThrow();
    await expect(insert({ state: 'PENDING', errorClass: 'TREE_WRITE' })).rejects.toThrow();
    await expect(insert({ state: 'EXHAUSTED', errorClass: 'PENDING', attempts: 10 })).rejects.toThrow();
    // An un-cloned attempt that reaches the cap is the EXHAUSTED shape the settle writer does produce.
    await expect(insert({ state: 'EXHAUSTED', errorClass: 'NOT_CLONED', attempts: 10 })).resolves.toBeDefined();
    await db.gitMirrorObligation.deleteMany({});
    await expect(insert({ state: 'PENDING', errorClass: 'PENDING', kind: 'REMOVE', removeLoc: 'docs:a' })).resolves.toBeDefined();
    await db.gitMirrorObligation.deleteMany({});
  });

  it('(k) a migration carries a byte-identical copy of the current invariants file', () => {
    const sql = readFileSync(new URL('../../../../../prisma/git-mirror-obligation-invariants.sql', import.meta.url), 'utf8');
    const migrations = new URL('../../../../../prisma/migrations', import.meta.url);
    // The file is the one source post-push.sql and the test globalSetup apply; a deployed
    // database reaches the same shape ONLY through a migration, so the CURRENT bytes must end
    // some migration verbatim (older carriers keep older copies and no longer match — that is
    // the point: editing the file without a carrying migration goes red here). #425 moved the
    // carrier from 20261117800000_git_mirror_push_rejected to 20261122140000_git_mirror_remove_pending, and #5469 to 20261128120000_git_mirror_write_capture.
    const carriers = readdirSync(migrations).filter((d) => {
      const p = new URL(`../../../../../prisma/migrations/${d}/migration.sql`, import.meta.url);
      return existsSync(p) && readFileSync(p, 'utf8').endsWith(sql);
    });
    expect(carriers.length, 'no applied migration ends with the current invariants file — append it verbatim to the migration that changes it').toBeGreaterThan(0);
  });

  const MIGRATION_FILE = 'prisma/migrations/20261122140000_git_mirror_remove_pending/migration.sql';
  const constraintDef = async () =>
    (await db.$queryRawUnsafe<{ d: string }[]>("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'chk_git_mirror_obligation_shape'"))[0]?.d ?? '';
  type LegacyState = 'FAILED' | 'EXHAUSTED' | 'NOT_CLONED' | 'PENDING';

  /**
   * Put the table in the shape a pre-#425 database has, seed it, then apply `migrationFile` and check what it did, all
   * on one connection inside one transaction that is always rolled back (#8335). Postgres DDL is transactional, so the
   * legacy CHECK never exists outside this connection: neither a failed step nor a test vitest abandons on a timeout can
   * leave it in the shared per-worker clone, where every later file's cleanDb would fail on it (train 256). An
   * abandoned run is ended by afterEach's {@link releaseLegacyTable}, which terminates the connection's backend, so
   * Postgres rolls the transaction back and drops its locks.
   *
   * The migration file runs as one simple query (it has no psql meta-commands): its `ALTER TYPE ... ADD VALUE IF NOT
   * EXISTS 'PENDING'` is a no-op on the clone, where the label is already committed, so the file can run inside a
   * transaction and the label can be used in it. The connection comes from the harness URL through node-postgres, which
   * honours a `host=` socket parameter (#8236); the psql child this replaced did not, and hung on a password prompt.
   */
  async function landOnLegacyTable(migrationFile: string, beforeMigration?: () => void): Promise<void> {
    await setup();
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL }); // the per-worker URL — never TEST_DATABASE_URL
    // A terminated backend (releaseLegacyTable) makes the client emit 'error'; unhandled, that would end the worker.
    client.on('error', () => {});
    legacyClient = client;
    await client.connect();
    const q = (sql: string, params: unknown[] = []) => client.query(sql, params);
    const insertObligation = (nodeId: string, state: LegacyState, errorClass: string, extra: Partial<MirrorObligationRef> = {}) =>
      q(`INSERT INTO git_mirror_obligations (memory_id, node_id, kind, remove_loc, state, error_class, attempts, attempt_seq)
         VALUES ($1, $2, $3, $4, $5, $6, 3, 1)`, [memoryId, nodeId, extra.kind ?? 'WRITE', extra.removeLoc ?? '', state, errorClass]);
    const snapshot = async () => (await q('SELECT node_id, kind, remove_loc, state, error_class FROM git_mirror_obligations ORDER BY node_id, kind')).rows
      .map((r) => `${r.node_id}|${r.kind}|${r.remove_loc}|${r.state}|${r.error_class}`);
    const count = async () => (await q('SELECT count(*)::int AS n FROM git_mirror_obligations')).rows[0].n as number;
    try {
      await q('BEGIN');
      await q('ALTER TABLE git_mirror_obligations DROP CONSTRAINT chk_git_mirror_obligation_shape');
      await q(`ALTER TABLE git_mirror_obligations ADD CONSTRAINT chk_git_mirror_obligation_shape CHECK (
        error_class IN ('TOKEN_UNAVAILABLE', 'BRANCH_SETUP', 'TREE_WRITE', 'PUSH_FAILED', 'PUSH_REJECTED', 'LOCK_FAILED', 'NOT_CLONED') AND
        ((state::text = 'NOT_CLONED' AND error_class = 'NOT_CLONED') OR
         (state::text = 'FAILED' AND error_class <> 'NOT_CLONED') OR state::text = 'EXHAUSTED') AND
        ((kind = 'WRITE' AND remove_loc = '') OR (kind = 'REMOVE' AND remove_loc <> '')) AND
        attempts >= 1)`);
      // One distinct node id per row: the PK is (memory, node, kind, remove_loc, branch), and node ids carry no FK.
      const classes = ['TOKEN_UNAVAILABLE', 'BRANCH_SETUP', 'TREE_WRITE', 'PUSH_FAILED', 'PUSH_REJECTED', 'LOCK_FAILED'];
      for (const [i, ec] of classes.entries()) await insertObligation(`legacy-failed-${i}`, 'FAILED', ec);
      // EXHAUSTED with every old-legal class as a WRITE row (the old CHECK allowed any class, NOT_CLONED included), plus
      // one REMOVE row for the kind coupling #425 left alone: a stricter re-added CHECK on any of these goes red here.
      for (const [i, ec] of [...classes, 'NOT_CLONED'].entries()) await insertObligation(`legacy-exhausted-${i}`, 'EXHAUSTED', ec);
      await insertObligation('legacy-exhausted-rm', 'EXHAUSTED', 'TOKEN_UNAVAILABLE', { kind: 'REMOVE', removeLoc: 'docs:gone' });
      await insertObligation('legacy-not-cloned', 'NOT_CLONED', 'NOT_CLONED');
      const before = await snapshot();
      expect(before).toHaveLength(15);
      beforeMigration?.(); // #8335's pin (n) abandons the test here, with the legacy CHECK in place
      await q(readFileSync(isAbsolute(migrationFile) ? migrationFile : fileURLToPath(new URL(`../../../../../${migrationFile}`, import.meta.url)), 'utf8'));
      // Every legacy row survived the swap unchanged, and the constraint now in force is the new one.
      expect(await snapshot()).toEqual(before);
      // A refused insert aborts a transaction, so it gets a savepoint of its own.
      await q('SAVEPOINT refused');
      await expect(insertObligation('legacy-post-swap', 'EXHAUSTED', 'PENDING')).rejects.toThrow(/chk_git_mirror_obligation_shape/);
      await q('ROLLBACK TO SAVEPOINT refused');
      // It is the new CHECK that discriminates, not a bare failure: PENDING with PENDING is now legal.
      await insertObligation('legacy-post-swap-ok', 'PENDING', 'PENDING');
      expect(await count()).toBe(16);
      expect((await q("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'chk_git_mirror_obligation_shape'")).rows[0].d)
        .toContain('PENDING');
    } finally {
      // Released by afterEach already (an abandoned run): its backend is gone, and so is the transaction.
      if (legacyClient === client) {
        legacyClient = null;
        // A rollback that fails (a broken connection) loses nothing: ending the connection rolls back too.
        await client.query('ROLLBACK').catch(() => {});
        await client.end().catch(() => {});
      }
    }
  }

  it('(l) the #425 migration lands on a legacy-shaped table: every seeded pre-#425-legal row survives the re-added CHECK', async () => {
    // The migration re-adds chk_git_mirror_obligation_shape with a plain ADD CONSTRAINT (no NOT VALID), so a deploy
    // validates every existing row: a CHECK stricter than the old one refuses the deploy on data. The rows seeded are
    // the ones the OLD shape (20261117800000's: seven error classes, no PENDING word) allowed that this test reaches:
    // FAILED with each non-NOT_CLONED class, EXHAUSTED with every class as WRITE, one EXHAUSTED REMOVE row, one NOT_CLONED.
    await landOnLegacyTable(MIGRATION_FILE);
    expect(await constraintDef()).toContain('PENDING');
  });

  it('(m) a failing migration step still leaves the current invariants and no legacy rows behind', async () => {
    const bad = join(env.root, 'failing-migration.sql');
    writeFileSync(bad, 'SELECT 1 / 0;\n');
    await expect(landOnLegacyTable(bad)).rejects.toThrow();
    expect(await constraintDef()).toContain('PENDING'); // the legacy-shaped CHECK is gone
    expect(await db.gitMirrorObligation.count()).toBe(0);
  });

  it('(n) a test abandoned mid-way (a vitest timeout) leaves the current invariants, and the next cleanDb passes (#8335)', async () => {
    // Train 256: (l) and (m) hit the 5 s timeout under load while the legacy CHECK was in place, and every later file
    // in that worker failed at cleanDb. Stall the migration step, abandon the test the way vitest does (afterEach runs,
    // the test body is left running), then look from another connection, as the next test does.
    const stall = join(env.root, 'stalling-migration.sql');
    // The stall outlasts this test's 30 s timeout, so a release that only waited for the step would go red too.
    writeFileSync(stall, 'SELECT pg_sleep(120);\n');
    let reached!: () => void;
    const midway = new Promise<void>((r) => { reached = r; });
    const abandoned = landOnLegacyTable(stall, () => reached()).then(() => null, (err: unknown) => err);
    await midway;
    await new Promise((r) => setTimeout(r, 200)); // let the stalling step start
    await releaseLegacyTable();
    expect(await constraintDef()).toContain('PENDING'); // the current CHECK, not the legacy one
    await cleanDb(db);
    expect(await db.gitMirrorObligation.count()).toBe(0);
    expect(await abandoned).toBeInstanceOf(Error); // the abandoned body ends on its released connection
  }, 30_000);

  it('(o) a backend that survives pg_terminate_backend fails the release loudly, and a gone one does not (#8345)', async () => {
    // pg_terminate_backend($1, 10000) returns false when the backend is still there after the wait. The release used to
    // ignore that and let the next test meet the lock. A pid no backend owns makes the real call answer false too.
    const fake = (ended: { n: number }) => ({ processID: 2147483647, end: async () => { ended.n += 1; } }) as unknown as pg.Client;
    const stuckEnds = { n: 0 };
    legacyClient = fake(stuckEnds);
    await expect(releaseLegacyTable(async () => false)).rejects.toThrow(/pg_terminate_backend.*2147483647/);
    expect(stuckEnds.n).toBe(1); // the socket is still ended, and the slot is cleared so afterEach does not fail twice
    expect(legacyClient).toBeNull();
    const goneEnds = { n: 0 };
    legacyClient = fake(goneEnds);
    await expect(releaseLegacyTable(async () => true)).resolves.toBeUndefined();
    expect(goneEnds.n).toBe(1);
    legacyClient = fake({ n: 0 });
    // The real call, on a pid that is no backend: false, whose message must say it may be no backend at all (#8472).
    await expect(releaseLegacyTable()).rejects.toThrow(/did not end the backend.*or no such backend/);
  });

  it('(p) a rejected terminate still ends the client, and a client with no process id is refused, not read as released (#8472)', async () => {
    const ended = { n: 0 };
    const client = (pid: number | undefined) => ({ processID: pid, end: async () => { ended.n += 1; } }) as unknown as pg.Client;
    // A terminate that rejects (the pooled query failed) must not skip client.end().
    legacyClient = client(2147483647);
    await expect(releaseLegacyTable(async () => { throw new Error('terminate transport failure'); })).rejects.toThrow('terminate transport failure');
    expect(ended.n).toBe(1);
    expect(legacyClient).toBeNull();
    // No process id: nothing to terminate, so the release cannot say the backend is gone. It ends the socket and says so.
    legacyClient = client(undefined);
    let asked = 0;
    await expect(releaseLegacyTable(async () => { asked += 1; return true; })).rejects.toThrow(/no process id/);
    expect(asked).toBe(0);
    expect(ended.n).toBe(2);
    expect(legacyClient).toBeNull();
  });
});
