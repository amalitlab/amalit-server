/**
 * #2808 R1 residual (cor:api:260:01): a plain `Error` raised mid-sync is a fault, so `Memory.syncError` stores fixed text
 * and the server log keeps the detail. A typed sync refusal keeps its own text (coordinator ruling on #2808, 2026-12-15:
 * https://github.com/hadron-memory/hadron-server/issues/2808#issuecomment-7753777606).
 *
 * Every read is `Memory.syncError` over real HTTP, by a READER of the memory's organization.
 * Controls (green on main by design): the git failure's fixed text, a Prisma-coded fault's fixed text (#4731), a typed
 * refusal (remote default branch unresolved), and a successful sync clearing the stored text.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createServer } from '../../../../composition/server.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, makeTmpDir } from '../../../../shared/test/helpers.js';
import { signJwt } from '../../../../modules/auth/auth/jwt.js';
import { generateId } from '../../../../shared/lib/id.js';
import { syncGraphFromGithub, type MemoryWithOrg } from '../../integrations/github/syncGraphFromGithub.js';
import { INTERNAL_SYNC_FAILURE } from '../../integrations/github/syncErrorText.js';

const SECRET_PATH = '/srv/hadron/secret/key.pem';

const mocks = vi.hoisted(() => ({
  token: async (): Promise<string> => 'fake-token',
  lsRemote: 'ref: refs/heads/main\tHEAD\n',
  gitFails: false,
  graphsPath: '',
}));

vi.mock('../../integrations/github/githubApp.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../integrations/github/githubApp.js')>();
  return { ...real, getInstallationToken: vi.fn(() => mocks.token()), toHttpsUrl: vi.fn((source: string) => source) };
});

vi.mock('child_process', () => ({
  execFile: vi.fn((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args[args.length - 1] as (err: Error | null, out: unknown, stderr?: string) => void;
    if (typeof cb !== 'function') return;
    if (mocks.gitFails) {
      cb(new Error(`Command failed: git ${argv.join(' ')}`), '', '');
      return;
    }
    cb(null, { stdout: argv.includes('ls-remote') ? mocks.lsRemote : argv.includes('rev-list') ? '0\n' : '', stderr: '' });
  }),
}));

vi.mock('../../../../shared/config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../shared/config.js')>();
  return { ...real, get GRAPHS_PATH() { return mocks.graphsPath; } };
});

let server: Server;
let baseUrl: string;
let readerJwt: string;
let memory: MemoryWithOrg;
let cleanup: () => void;

async function readSyncError(): Promise<string | null> {
  const response = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${readerJwt}` },
    body: JSON.stringify({ query: 'query($id: ID!) { memory(ref: $id) { syncError } }', variables: { id: memory.id } }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { data?: { memory?: { syncError: string | null } | null }; errors?: unknown };
  expect(body.errors).toBeUndefined();
  return body.data!.memory!.syncError;
}

/** Run one sync and capture what it logs to console.error. */
async function syncCapturingLog(): Promise<{ result: Awaited<ReturnType<typeof syncGraphFromGithub>>; log: string }> {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const result = await syncGraphFromGithub(memory);
    return { result, log: spy.mock.calls.map((c) => c.map((a) => (typeof a === 'string' ? a : inspect(a))).join(' ')).join('\n') };
  } finally {
    spy.mockRestore();
  }
}

beforeAll(async () => {
  await cleanDb(db);
  const tmp = makeTmpDir();
  mocks.graphsPath = tmp.dir;
  cleanup = tmp.cleanup;
  const org = await db.organization.create({ data: { id: generateId(), name: 'se2808-org', urn: 'se2808-org', githubInstallationId: 2808 } });
  const reader = await db.user.create({ data: { id: generateId(), handle: 'se2808-reader' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  readerJwt = await signJwt({ sub: reader.id, roles: [] });
  const row = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'se2808-org:repo', name: 'repo', class: 'knowledge', source: 'https://github.com/example/repo' },
    include: { organization: true },
  });
  memory = row as MemoryWithOrg;
  mkdirSync(join(tmp.dir, org.urn, 'repo', '.git'), { recursive: true });

  server = createHttpServer(await createServer());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  mocks.token = async () => 'fake-token';
  mocks.lsRemote = 'ref: refs/heads/main\tHEAD\n';
  mocks.gitFails = false;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  rmSync(mocks.graphsPath, { recursive: true, force: true });
  cleanup?.();
});

describe('#2808 R1: a plain Error raised mid-sync is stored as fixed text', () => {
  it('stores fixed text, serves it to a reader without the path, and logs the detail', async () => {
    mocks.token = async () => { throw new Error(`could not open ${SECRET_PATH}`); };
    const { log } = await syncCapturingLog();
    const row = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
    expect(row.syncStatus).toBe('ERROR');
    expect(row.syncError).toBe(INTERNAL_SYNC_FAILURE);
    const served = await readSyncError();
    expect(served).toBe(INTERNAL_SYNC_FAILURE);
    expect(served).not.toContain(SECRET_PATH);
    expect(log).toContain(SECRET_PATH);
  });
});

describe('#2808 R1 controls: what keeps its text', () => {
  it('a typed sync refusal keeps its text (remote default branch unresolved)', async () => {
    mocks.lsRemote = '';
    await syncCapturingLog();
    expect(await readSyncError()).toBe('Git sync could not resolve the remote default branch; set readBranch explicitly.');
  });

  it('a git failure keeps its fixed text (#1578)', async () => {
    mocks.gitFails = true;
    await syncCapturingLog();
    expect(await readSyncError()).toBe('Git command failed. Check the repository and branch, then retry.');
  });

  it('a Prisma-coded fault keeps its fixed text with its code (#4731)', async () => {
    mocks.token = async () => { throw Object.assign(new Error("Can't reach database server at `db-7.internal:5432`"), { code: 'P1001' }); };
    await syncCapturingLog();
    expect(await readSyncError()).toBe(`${INTERNAL_SYNC_FAILURE} (P1001)`);
  });

  it('a successful sync clears the stored text', async () => {
    await db.memory.update({ where: { id: memory.id }, data: { syncStatus: 'ERROR', syncError: INTERNAL_SYNC_FAILURE } });
    const { result } = await syncCapturingLog();
    expect(result.error).toBeUndefined();
    expect(await readSyncError()).toBeNull();
  });
});
