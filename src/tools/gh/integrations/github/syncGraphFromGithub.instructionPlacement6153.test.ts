/**
 * #6153 — a Git sync and an instruction role: what the sync answers for a file whose role is in the `prompt` or
 * `chatbot` family, by the memory it syncs into.
 *
 * The owner's ruling (Holger, #6153): "All instructions must have a valid node role and be placed into a system memory.
 * That should be a core rule." Scope: the `prompt` and `chatbot` families now; tasks and processes later.
 *
 * The same cases as the door table of the GraphQL and MCP doors (`src/composition/test/instructionPlacementDoors6153.test.ts`):
 * a boot-prompt source, the bare `prompt` and a `chatbot.prompt` file in a KNOWLEDGE memory, and the made-up kind
 * `prompt.other` in a SYSTEM memory (an Agent's). `ADMITTED` means the file's role was written; any other value is the
 * code the sync report gives the file.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync } from 'fs';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, makeTmpDir, writeFrontmatterNode } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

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

const CASES = [
  { key: 'prompt.boot.source@knowledge', role: 'prompt.boot.source', in: 'knowledge' },
  { key: 'prompt@knowledge', role: 'prompt', in: 'knowledge' },
  { key: 'chatbot.prompt@knowledge', role: 'chatbot.prompt', in: 'knowledge' },
  { key: 'prompt.other@system', role: 'prompt.other', in: 'system' },
] as const;
type Case = (typeof CASES)[number];

/** What a sync answers, today. One row per kind of file, one column per case. */
const ANSWERS: Record<string, Record<Case['key'], string>> = {
  'Git sync of a new file with the role': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
  'Git sync of a file giving a plain node the role': { 'prompt.boot.source@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'chatbot.prompt@knowledge': 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY', 'prompt.other@system': 'INSTRUCTION_ROLE_INVALID' },
};

const ORG_URN = 'instr-sync.example';
let orgId: string;
type Mem = { id: string; urn: string; name: string };
let knowledge: Mem;
let system: Mem;
const memOf = (c: Case) => (c.in === 'knowledge' ? knowledge : system);
const slug = (c: Case) => c.role.replace(/[^a-z]/g, '');
const stored = (m: Mem, loc: string) => db.node.findUnique({ where: { loc_memoryId: { loc, memoryId: m.id } } });
const graphOf = (m: Mem): MemoryWithOrg => ({
  id: m.id, organizationId: orgId, urn: m.urn, name: m.name,
  source: `git@github.com:test/${m.name}.git`, readBranch: 'main', writeBranch: null,
  organization: { id: orgId, name: 'Instr Sync Org', urn: ORG_URN, githubInstallationId: 12345 },
}) as unknown as MemoryWithOrg;
const writeFile = (m: Mem, name: string, meta: Record<string, unknown>, body: string) =>
  writeFrontmatterNode(join(mockSources, ORG_URN, m.name, name), meta as never, body);
const report = async (m: Mem) => JSON.parse((await db.memory.findUniqueOrThrow({ where: { id: m.id } })).lastSyncReport ?? '{"entries":[]}');
/** ADMITTED when the file's role was written, else the report's code for that loc. */
async function syncAnswer(m: Mem, loc: string, role: string | null): Promise<string> {
  const result = await syncGraphFromGithub(graphOf(m));
  if (result.error) return `SYNC_ERROR ${String(result.error).slice(0, 120)}`;
  const row = await stored(m, loc);
  if (row && row.role === role) return 'ADMITTED';
  const entry = ((await report(m)).entries as Array<{ loc: string; code: string }>).find((e) => e.loc === loc);
  return entry ? entry.code : `NOT_WRITTEN role=${row?.role ?? 'none'}`;
}

beforeEach(async () => {
  ({ dir: mockSources, cleanup } = makeTmpDir());
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Instr Sync Org', urn: ORG_URN, githubInstallationId: 12345 } })).id;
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

async function door(name: string, ask: (c: Case) => Promise<string>) {
  const seen: Record<string, string> = {};
  for (const c of CASES) seen[c.key] = await ask(c);
  expect({ [name]: seen }).toEqual({ [name]: ANSWERS[name] });
}

describe('#6153 what a Git sync answers for an instruction role, by the memory it syncs into', () => {
  it('Git sync of a new file with the role', () => door('Git sync of a new file with the role', async (c) => {
    writeFile(memOf(c), `g${slug(c)}.md`, { name: 'G', role: c.role }, 'body');
    return syncAnswer(memOf(c), `g${slug(c)}`, c.role);
  }));

  it('Git sync of a file giving a plain node the role', () => door('Git sync of a file giving a plain node the role', async (c) => {
    writeFile(memOf(c), `h${slug(c)}.md`, { name: 'H' }, 'body');
    expect(await syncAnswer(memOf(c), `h${slug(c)}`, null)).toBe('ADMITTED');
    const { id } = (await stored(memOf(c), `h${slug(c)}`))!;
    writeFile(memOf(c), `h${slug(c)}.md`, { id, name: 'H', role: c.role }, 'body');
    return syncAnswer(memOf(c), `h${slug(c)}`, c.role);
  }));
});

describe('#6153 a Git sync keeps the existing-row promise: a row that breaks the rule today', () => {
  // A boot-prompt source in a knowledge memory, as a row written before the rule (or by the #5453 backfill) is.
  const existing = (loc: string) => db.node.create({
    data: { id: generateId(), memoryId: knowledge.id, loc, name: loc, content: 'old', role: 'prompt.boot.source', nodeType: 'system' },
  });

  it("a file that leaves the row's role as it is syncs as before", async () => {
    const row = await existing('gs');
    writeFile(knowledge, 'gs.md', { id: row.id, name: 'gs', role: 'prompt.boot.source' }, 'synced body');
    expect(await syncAnswer(knowledge, 'gs', 'prompt.boot.source')).toBe('ADMITTED');
    expect(await stored(knowledge, 'gs')).toMatchObject({ role: 'prompt.boot.source', content: expect.stringContaining('synced body') });
    // A file that carries no role key leaves the role alone too.
    writeFile(knowledge, 'gs.md', { id: row.id, name: 'gs' }, 'second body');
    expect(await syncAnswer(knowledge, 'gs', 'prompt.boot.source')).toBe('ADMITTED');
    expect((await stored(knowledge, 'gs'))?.content).toContain('second body');
  });

  it('a file that clears the role is admitted', async () => {
    const row = await existing('cg');
    writeFile(knowledge, 'cg.md', { id: row.id, name: 'cg', role: null }, 'body');
    expect(await syncAnswer(knowledge, 'cg', null)).toBe('ADMITTED');
  });

  it('a file that changes the role to another bound role is skipped, named, and the row kept', async () => {
    const row = await existing('rg');
    writeFile(knowledge, 'rg.md', { id: row.id, name: 'rg', role: 'prompt.boot.rule' }, 'new body');
    const result = await syncGraphFromGithub(graphOf(knowledge));
    expect(result.skippedInstructionPlacement).toEqual(['rg (INSTRUCTION_NOT_IN_SYSTEM_MEMORY, role "prompt.boot.rule")']);
    expect(await stored(knowledge, 'rg')).toMatchObject({ id: row.id, role: 'prompt.boot.source', content: 'old', deletedAt: null });
  });

  it('the report names the refused file with its code, at report version 5; the outcome text names it too', async () => {
    writeFile(knowledge, 'nw.md', { name: 'nw', role: 'chatbot.prompt' }, 'body');
    writeFile(knowledge, 'ok.md', { name: 'ok', role: 'note' }, 'body');
    writeFile(system, 'odd.md', { name: 'odd', role: 'prompt.other' }, 'body');
    writeFile(system, 'src.md', { name: 'src', role: 'prompt.boot.source' }, 'body');
    expect((await syncGraphFromGithub(graphOf(knowledge))).skippedInstructionPlacement).toEqual(['nw (INSTRUCTION_NOT_IN_SYSTEM_MEMORY, role "chatbot.prompt")']);
    expect((await syncGraphFromGithub(graphOf(system))).skippedInstructionPlacement).toEqual(['odd (INSTRUCTION_ROLE_INVALID, role "prompt.other")']);
    expect(await report(knowledge)).toMatchObject({ version: 5, entries: [{ kind: 'instruction_placement', loc: 'nw', code: 'INSTRUCTION_NOT_IN_SYSTEM_MEMORY' }] });
    expect(await report(system)).toMatchObject({ version: 5, entries: [{ kind: 'instruction_placement', loc: 'odd', code: 'INSTRUCTION_ROLE_INVALID' }] });
    expect([await stored(knowledge, 'nw'), await stored(system, 'odd')]).toEqual([null, null]);
    // The neighbours synced: an ordinary role anywhere, a known kind in a system memory.
    expect([(await stored(knowledge, 'ok'))?.role, (await stored(system, 'src'))?.role]).toEqual(['note', 'prompt.boot.source']);
  });
});
