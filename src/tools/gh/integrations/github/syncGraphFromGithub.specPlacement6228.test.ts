/**
 * #6228 — a Git sync and a spec: a file that would put a spec into an Agent's own system memory is skipped and named in
 * the sync report, its row kept. A spec node is one tagged `spec`, or with the role `spec` or `spec.*` (QEF, answer A).
 * The other doors: `src/composition/test/specNotInAgentMemory6228.test.ts`.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync, rmSync } from 'fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, makeTmpDir, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { describeSyncOutcome, syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

vi.mock('child_process', () => ({
  execFile: vi.fn((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args[args.length - 1] as (...a: unknown[]) => void;
    if (typeof cb !== 'function') return;
    cb(null, { stdout: argv.includes('ls-remote') ? 'ref: refs/heads/main\tHEAD\n' : argv.includes('rev-list') ? '0\n' : '', stderr: '' });
  }),
}));
vi.mock('./githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));

let mockSources: string;
let cleanup: () => void;
vi.mock('../../../../shared/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../shared/config.js')>()),
  get GRAPHS_PATH() { return mockSources; },
}));

const ORG_URN = 'spec-sync.example';
let orgId: string;
type Mem = { id: string; urn: string; name: string };
let knowledge: Mem;
let system: Mem;
const stored = (m: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: m.id } } });
const graphOf = (m: Mem): MemoryWithOrg => ({
  id: m.id, organizationId: orgId, urn: m.urn, name: m.name,
  source: `git@github.com:test/${m.name}.git`, readBranch: 'main', writeBranch: null,
  organization: { id: orgId, name: 'Spec Sync Org', urn: ORG_URN, githubInstallationId: 12345 },
}) as unknown as MemoryWithOrg;
const writeFile = (m: Mem, name: string, meta: Record<string, unknown>, body: string) =>
  writeFrontmatterNode(join(mockSources, ORG_URN, m.name, name), meta as never, body);
const report = async (m: Mem) => JSON.parse((await db.memory.findUniqueOrThrow({ where: { id: m.id } })).lastSyncReport ?? '{"entries":[]}');
beforeEach(async () => {
  ({ dir: mockSources, cleanup } = makeTmpDir());
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Spec Sync Org', urn: ORG_URN, githubInstallationId: 12345 } })).id;
  const memory = async (name: string, cls: 'knowledge' | 'system'): Promise<Mem> => {
    const row = await db.memory.create({
      data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}`, name, class: cls, readBranch: 'main', source: `git@github.com:test/${name}.git` },
    });
    if (cls === 'system') {
      await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}-agent`, name: `${name} agent`, systemMemoryId: row.id } });
    }
    mkdirSync(join(mockSources, ORG_URN, name), { recursive: true });
    return { id: row.id, urn: row.urn, name };
  };
  knowledge = await memory('know', 'knowledge');
  system = await memory('sys', 'system');
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
afterAll(async () => { await cleanDb(db); });

const CODE = 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';

describe('#6228 a Git sync into an Agent\'s memory', () => {
  it('skips and reports a new file with the spec role, a sub-role or the spec tag; its neighbours sync', async () => {
    writeFile(system, 'ra.md', { name: 'ra', role: 'spec' }, 'body');
    writeFile(system, 'rb.md', { name: 'rb', role: 'spec.law' }, 'body');
    writeFile(system, 'tg.md', { name: 'tg', tags: ['x', 'spec'] }, 'body');
    writeFile(system, 'ok.md', { name: 'ok', role: 'specification', tags: ['specs'] }, 'body');
    const result = await syncGraphFromGithub(graphOf(system));
    expect(result.error).toBeUndefined();
    expect(describeSyncOutcome(result)).toMatch(/Skipped 3 file\(s\), SPEC_NOT_ALLOWED_IN_AGENT_MEMORY .*:\n- ra\n- rb\n- tg$/);
    expect([await stored(system, 'ra'), await stored(system, 'rb'), await stored(system, 'tg')]).toEqual([null, null, null]);
    expect(await stored(system, 'ok')).toMatchObject({ role: 'specification', deletedAt: null });
    expect(await report(system)).toMatchObject({ version: 6, outcome: 'partial', entries: ['ra', 'rb', 'tg'].map((loc) => ({ kind: 'spec_placement', loc, code: CODE })) });
  });

  it('skips a file that turns a plain row into a spec, and keeps the row', async () => {
    const row = await db.node.create({ data: { id: generateId(), memoryId: system.id, loc: 'pl', name: 'pl', content: 'old' } });
    writeFile(system, 'pl.md', { id: row.id, name: 'pl', tags: ['spec'] }, 'new body');
    await syncGraphFromGithub(graphOf(system));
    expect(await stored(system, 'pl')).toMatchObject({ id: row.id, tags: [], content: 'old', deletedAt: null });
    expect((await report(system)).entries).toEqual([{ kind: 'spec_placement', loc: 'pl', code: CODE }]);
  });

  it('keeps the row where it is when the refused file would also move it', async () => {
    // A row the repo owns (a first sync makes it): without its protection the cleanup would hard-delete it.
    writeFile(system, 'from.md', { name: 'from' }, 'old');
    await syncGraphFromGithub(graphOf(system));
    const row = (await stored(system, 'from'))!;
    rmSync(join(mockSources, ORG_URN, system.name, 'from.md'));
    writeFile(system, 'to.md', { id: row.id, name: 'to', tags: ['spec'] }, 'new body');
    await syncGraphFromGithub(graphOf(system));
    expect(await stored(system, 'from')).toMatchObject({ id: row.id, tags: [], content: row.content, deletedAt: null });
    expect(await stored(system, 'to')).toBeNull();
  });

  it('syncs a file over a spec the memory already holds, and a file that unmarks it', async () => {
    const row = await db.node.create({ data: { id: generateId(), memoryId: system.id, loc: 'hd', name: 'hd', content: 'old', tags: ['spec'] } });
    writeFile(system, 'hd.md', { id: row.id, name: 'hd', tags: ['spec'] }, 'new body');
    await syncGraphFromGithub(graphOf(system));
    expect((await stored(system, 'hd'))?.content).toContain('new body');
    writeFile(system, 'hd.md', { id: row.id, name: 'hd', tags: [] }, 'last body');
    await syncGraphFromGithub(graphOf(system));
    expect(await stored(system, 'hd')).toMatchObject({ tags: [], content: expect.stringContaining('last body') });
  });

  it('the outcome text names refused instructions and refused specs, each under its own heading', () => {
    expect(describeSyncOutcome({ nodeCount: 1, skippedInstructionPlacement: ['i'] })).toMatch(/^Synced 1 nodes\.\nSkipped 1 file\(s\) whose instruction role .*:\n- i$/);
    expect(describeSyncOutcome({ nodeCount: 1, skippedInstructionPlacement: ['i'], skippedSpecPlacement: [{ loc: 's', code: CODE }] })).toMatch(/instruction role .*:\n- i\nSkipped 1 file\(s\), SPEC_NOT_ALLOWED_IN_AGENT_MEMORY .*:\n- s$/);
  });

  it('a knowledge memory syncs specs as before, with no report', async () => {
    writeFile(knowledge, 'sp.md', { name: 'sp', role: 'spec', tags: ['spec'] }, 'body');
    await syncGraphFromGithub(graphOf(knowledge));
    expect(await stored(knowledge, 'sp')).toMatchObject({ role: 'spec', tags: ['spec'] });
    expect((await report(knowledge)).entries).toEqual([]);
  });
});
