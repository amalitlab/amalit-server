/**
 * #6248 — a Git sync and a spec, in a memory that is part of an App or is personal or private: a file that would bring a
 * spec in is skipped and named in the sync report (code SPEC_NOT_ALLOWED_IN_MEMORY, report version 7), its row kept.
 * The same behaviour as #6228 gives an Agent's own memory, confirmed on the issue by the specs engineer.
 * The other doors: `src/composition/test/specNotInAppOrPersonalMemory6248.test.ts`.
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

const ORG_URN = 'spec-sync-app.example';
const CODE = 'SPEC_NOT_ALLOWED_IN_MEMORY';
const AGENT_CODE = 'SPEC_NOT_ALLOWED_IN_AGENT_MEMORY';
const COVERED = ['shared', 'appknow', 'personal', 'private', 'install'] as const;
const NAMES = [...COVERED, 'know', 'system'] as const;
type Mem = { id: string; urn: string; name: string };
let orgId: string;
let m: Record<(typeof NAMES)[number], Mem>;
const stored = (x: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: x.id } } });
const graphOf = (x: Mem): MemoryWithOrg => ({
  id: x.id, organizationId: orgId, urn: x.urn, name: x.name,
  source: `git@github.com:test/${x.name}.git`, readBranch: 'main', writeBranch: null,
  organization: { id: orgId, name: 'Spec Sync Org', urn: ORG_URN, githubInstallationId: 12345 },
}) as unknown as MemoryWithOrg;
const writeFile = (x: Mem, name: string, meta: Record<string, unknown>, body: string) =>
  writeFrontmatterNode(join(mockSources, ORG_URN, x.name, name), meta as never, body);
const report = async (x: Mem) => JSON.parse((await db.memory.findUniqueOrThrow({ where: { id: x.id } })).lastSyncReport ?? '{"entries":[]}');

beforeEach(async () => {
  ({ dir: mockSources, cleanup } = makeTmpDir());
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Spec Sync Org', urn: ORG_URN, githubInstallationId: 12345 } })).id;
  const userId = (await db.user.create({ data: { id: generateId(), handle: 'spec-sync-user', roles: [] } })).id;
  const appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:app`, name: 'app' } as never })).id;
  const memory = async (name: string, data: Record<string, unknown>): Promise<Mem> => {
    const row = await db.memory.create({
      data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:${name}`, name, readBranch: 'main', source: `git@github.com:test/${name}.git`, ...data } as never,
    });
    mkdirSync(join(mockSources, ORG_URN, name), { recursive: true });
    return { id: row.id, urn: row.urn, name };
  };
  const system = await memory('system', { class: 'system' });
  const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG_URN}:agent`, name: 'agent', systemMemoryId: system.id } })).id;
  m = {
    system,
    shared: await memory('shared', { class: 'app', appId }),
    appknow: await memory('appknow', { class: 'knowledge', appId }),
    personal: await memory('personal', { class: 'personal', userId }),
    private: await memory('private', { class: 'private', userId }),
    install: await memory('install', { class: 'system', appId, isInstallMemory: true, installOfAgentId: agentId }),
    know: await memory('know', { class: 'knowledge' }),
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
afterAll(async () => { await cleanDb(db); });

describe('#6248 a Git sync into a memory of an App, or a personal or private one', () => {
  it.each(COVERED)('%s: skips and reports a new file with the spec role or tag; its neighbour syncs', async (name) => {
    writeFile(m[name], 'ra.md', { name: 'ra', role: 'spec.law' }, 'body');
    writeFile(m[name], 'tg.md', { name: 'tg', tags: ['x', 'spec'] }, 'body');
    writeFile(m[name], 'ok.md', { name: 'ok', role: 'specification', tags: ['specs'] }, 'body');
    const result = await syncGraphFromGithub(graphOf(m[name]));
    expect(result.error).toBeUndefined();
    expect(describeSyncOutcome(result)).toMatch(/Skipped 2 file\(s\), SPEC_NOT_ALLOWED_IN_MEMORY .*:\n- ra\n- tg$/);
    expect([await stored(m[name], 'ra'), await stored(m[name], 'tg')]).toEqual([null, null]);
    expect(await stored(m[name], 'ok')).toMatchObject({ role: 'specification', deletedAt: null });
    expect(await report(m[name])).toMatchObject({ version: 7, outcome: 'partial', entries: ['ra', 'tg'].map((loc) => ({ kind: 'spec_placement', loc, code: CODE })) });
  });

  it('the same file gets one code in each kind of memory, and an Agent\'s own stays on version 6', async () => {
    const seen: Record<string, unknown> = {};
    for (const name of NAMES) {
      writeFile(m[name], 'sp.md', { name: 'sp', tags: ['spec'] }, 'body');
      await syncGraphFromGithub(graphOf(m[name]));
      const r = await report(m[name]);
      seen[name] = [r.version, r.entries.map((e: { code: string }) => e.code)];
    }
    expect(seen).toEqual({ ...Object.fromEntries(COVERED.map((n) => [n, [7, [CODE]]])), system: [6, [AGENT_CODE]], know: [undefined, []] });
  });

  it('keeps the stored row of a file that would mark it as a spec, by its tag or by its role', async () => {
    const tagged = await db.node.create({ data: { id: generateId(), memoryId: m.personal.id, loc: 'pl', name: 'pl', content: 'old' } });
    const roled = await db.node.create({ data: { id: generateId(), memoryId: m.personal.id, loc: 'rl', name: 'rl', content: 'old' } });
    writeFile(m.personal, 'pl.md', { id: tagged.id, name: 'pl', tags: ['spec'] }, 'new body');
    writeFile(m.personal, 'rl.md', { id: roled.id, name: 'rl', role: 'spec' }, 'new body');
    await syncGraphFromGithub(graphOf(m.personal));
    expect(await stored(m.personal, 'pl')).toMatchObject({ id: tagged.id, tags: [], content: 'old', deletedAt: null });
    expect(await stored(m.personal, 'rl')).toMatchObject({ id: roled.id, role: null, content: 'old', deletedAt: null });
    expect((await report(m.personal)).entries.map((e: { loc: string }) => e.loc)).toEqual(['pl', 'rl']);
  });

  it('syncs a file over a spec the memory already holds', async () => {
    const row = await db.node.create({ data: { id: generateId(), memoryId: m.shared.id, loc: 'hd', name: 'hd', content: 'old', tags: ['spec'] } });
    writeFile(m.shared, 'hd.md', { id: row.id, name: 'hd', tags: ['spec'] }, 'new body');
    await syncGraphFromGithub(graphOf(m.shared));
    expect((await stored(m.shared, 'hd'))?.content).toContain('new body');
    expect((await report(m.shared)).entries).toEqual([]);
  });
});
