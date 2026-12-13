/**
 * #6153 — a memory's Git fields (`source`, `readBranch`, `writeBranch`) at `core`'s two doors that write them,
 * `createMemory` and `updateMemory`: what each door answers for each value, with the words.
 *
 * The golden file beside this one (`memoryGitFields6153.golden.json`) was recorded on the doors as they were when they called the GitHub tool's two checks directly
 * (`tools/gh/lib/gitSource.ts`, `gitRef.ts`), in the commit that added this file. The owner's ruling (Holger,
 * 2026-12-13, turns 193 and 194 of the design discussion: "I want as little integration logic as possible in the
 * core"; "B"): the GitHub tool keeps the check, and `core` asks it through a slot. The table is the proof that the
 * doors answer the same, word for word, before and after.
 *
 * `ADMITTED` means the door wrote the memory; any other value is the refusal's code and message.
 *
 * With the cut, the rest of the file holds the slot (`core/needs.ts`, `memoryGitFields`) to its contract: `tools/gh`
 * fills it and answers what its two checks throw; the slot is required, so a composition that fills nothing does not
 * start and neither door writes a memory; one module answers; a process that never loaded the composition is refused;
 * and a server composed without a Git integration (`../memoryOnlyGitFields.ts`) refuses every value and admits a
 * memory without them.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { assertRequiredNeedsFilled, NeedsNotComposedError, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, type MemoryGitFields } from '../../modules/core/needs.js';
import { assertMemoryGitFieldsMayBeStored } from '../../modules/core/lib/memoryGitFields.js';
import { gitHubMemoryGitFields } from '../../tools/gh/lib/memoryGitFields.js';
import { GitSourceError, validateMemorySource } from '../../tools/gh/lib/gitSource.js';
import { GitRefError, validateGitBranch } from '../../tools/gh/lib/gitRef.js';
import { memoryOnlyGitFields, NO_GIT_INTEGRATION_MESSAGE } from '../memoryOnlyGitFields.js';
import { provideCoreNeeds } from '../hooks.js';

/** The doors' answers as recorded before the cut: `memoryGitFields6153.golden.json`, beside this file. */
const RECORDED = JSON.parse(readFileSync(fileURLToPath(new URL('./memoryGitFields6153.golden.json', import.meta.url)), 'utf8')) as Record<string, Record<string, unknown>>;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

type Fields = { source?: string | null; readBranch?: string | null; writeBranch?: string | null };
/** The cases: each names the fields a caller sends. A key left out is not sent. */
const CASES: Record<string, Fields> = {
  'nothing sent': {},
  'source null': { source: null },
  'source https': { source: 'https://github.com/hadron-memory/hadronmem-core' },
  'source https .git': { source: 'https://github.com/hadron-memory/hadronmem-mcp.git' },
  'source ssh': { source: 'git@github.com:owner/repo.git' },
  'source ext transport': { source: "ext::sh -c 'touch /tmp/x'" },
  'source option': { source: '--upload-pack=sh -c id' },
  'source other host': { source: 'https://github.com.evil.example/o/r' },
  'source local path': { source: '/tmp/evil-repo' },
  'source file url': { source: 'file:///etc' },
  'source dot segment': { source: 'https://github.com/../r' },
  'source empty': { source: '' },
  'readBranch plain': { readBranch: 'main' },
  'writeBranch nested': { writeBranch: 'feature/x-1' },
  'readBranch option': { readBranch: '--upload-pack=x' },
  'writeBranch dash': { writeBranch: '-b' },
  'readBranch empty': { readBranch: '' },
  'writeBranch with space': { writeBranch: 'a b' },
  'writeBranch dotdot': { writeBranch: 'a..b' },
  'both branches bad': { readBranch: '-r', writeBranch: '-w' },
  'bad source and bad branch': { source: 'file:///etc', readBranch: '-r' },
  'good source and bad writeBranch': { source: 'https://github.com/o/r', writeBranch: '-w' },
};

let orgId: string;
let adminId: string;
const ctx = (): Context => ({ db, userId: adminId, roles: [], clientId: `user:${adminId}` }) as unknown as Context;

/** A door's answer: ADMITTED, or the refusal's code and message. */
async function answer(p: Promise<unknown>): Promise<string | { code: string; message: string }> {
  try { await p; return 'ADMITTED'; } catch (e) {
    if (e instanceof GraphQLError) return { code: String(e.extensions?.code ?? 'NO_CODE'), message: e.message };
    return { code: `THROWN ${(e as Error).name}`, message: (e as Error).message };
  }
}
const stored = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: { source: true, readBranch: true, writeBranch: true } });

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Git Fields Org', urn: 'git-fields.example' } });
  orgId = org.id;
  adminId = (await db.user.create({ data: { id: generateId(), githubId: 615391, githubUsername: 'gf-admin', handle: 'gf-admin', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});
afterAll(async () => { await cleanDb(db); });

/** What both doors answer for every case, by the door. */
async function askDoors(): Promise<Record<string, Record<string, unknown>>> {
  const seen: Record<string, Record<string, unknown>> = { createMemory: {}, updateMemory: {} };
  let n = 0;
  for (const [key, fields] of Object.entries(CASES)) {
    seen.createMemory![key] = await answer(M.createMemory!(null, { orgRef: orgId, name: `gf-create-${++n}`, ...fields }, ctx()));
    const row = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `git-fields.example:gf-update-${n}`, name: `gf-update-${n}`, class: 'knowledge', source: 'https://github.com/kept/as-it-was', readBranch: 'kept-read', writeBranch: 'kept-write' } });
    const got = await answer(M.updateMemory!(null, { ref: row.id, ...fields }, ctx()));
    seen.updateMemory![key] = got;
    // A refusal leaves the stored values as they were.
    if (got !== 'ADMITTED') expect(await stored(row.id)).toEqual({ source: 'https://github.com/kept/as-it-was', readBranch: 'kept-read', writeBranch: 'kept-write' });
  }
  return seen;
}

describe("#6153 a memory's Git fields at core's doors: what each value answers", () => {
  it('createMemory and updateMemory answer every case as recorded', async () => {
    expect(await askDoors()).toEqual(RECORDED);
  });
});

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

describe('#6153 who answers for a memory\'s Git fields', () => {
  it('the composition names `tools/gh`, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers().memoryGitFields).toEqual(['tools/gh']);
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().memoryGitFields).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().memoryGitFields).toEqual(['tools/gh']);
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('memoryGitFields', 'another', () => null)).toThrow(NeedsSlotTakenError);
  });

  it('the filler is asked with the values as the door was sent them: the source alone, then the two branches', async () => {
    const asked: MemoryGitFields[] = [];
    fillWith((fields) => { asked.push({ ...fields }); return null; });
    await M.createMemory!(null, { orgRef: orgId, name: 'gf-asked-create', source: null, writeBranch: 'w' }, ctx());
    const row = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'git-fields.example:gf-asked', name: 'gf-asked', class: 'knowledge' } });
    await M.updateMemory!(null, { ref: row.id, source: 'anything at all', readBranch: 'r' }, ctx());
    expect(asked).toEqual([
      { source: null }, { readBranch: undefined, writeBranch: 'w' },
      { source: 'anything at all' }, { readBranch: 'r', writeBranch: undefined },
    ]);
    // What the filler admits is stored as sent: `core` judges none of it itself.
    expect((await stored(row.id)).source).toBe('anything at all');
  });

  it('a refusal the filler answers becomes the door\'s typed error by its field; a fault it throws reaches the caller unchanged', () => {
    restore = coreNeeds.clearForTests();
    let next: ReturnType<typeof gitHubMemoryGitFields> | Error = null;
    coreNeeds.provide('memoryGitFields', 'stub', () => { if (next instanceof Error) throw next; return next; });
    const refusal = (): unknown => { try { assertMemoryGitFieldsMayBeStored({}); return 'ADMITTED'; } catch (e) { return e; } };
    expect(refusal()).toBe('ADMITTED');
    for (const [field, code] of [['source', 'INVALID_MEMORY_SOURCE'], ['readBranch', 'INVALID_GIT_BRANCH'], ['writeBranch', 'INVALID_GIT_BRANCH']] as const) {
      next = { field, message: `words for ${field}` };
      const e = refusal() as GraphQLError;
      expect(e).toBeInstanceOf(GraphQLError);
      expect({ code: e.extensions?.code, message: e.message }).toEqual({ code, message: `words for ${field}` });
    }
    const fault = new TypeError('a fault, not a refusal');
    next = fault;
    expect(refusal()).toBe(fault);
  });
});

/**
 * Put a stand-in in the slot for one test, with every other slot filled as the composition fills it. The register lets
 * the provider that holds a slot provide again, so the stand-in goes in under the composition's name for it.
 */
function fillWith(fn: (fields: MemoryGitFields) => ReturnType<typeof gitHubMemoryGitFields>): void {
  restore = coreNeeds.clearForTests();
  provideCoreNeeds();
  coreNeeds.provide('memoryGitFields', 'tools/gh', fn);
}

describe('#6153 the GitHub tool\'s filler says what its two checks say', () => {
  const thrown = (run: () => void): string | null => { try { run(); return null; } catch (e) { if (e instanceof GitSourceError || e instanceof GitRefError) return e.message; throw e; } };

  it('for every case: null where both checks admit, else the first refusal in the order source, readBranch, writeBranch, in the check\'s own words', () => {
    for (const [key, fields] of Object.entries(CASES)) {
      const source = thrown(() => validateMemorySource(fields.source));
      const read = thrown(() => validateGitBranch(fields.readBranch, 'readBranch'));
      const write = thrown(() => validateGitBranch(fields.writeBranch, 'writeBranch'));
      const expected = source != null ? { field: 'source', message: source }
        : read != null ? { field: 'readBranch', message: read }
          : write != null ? { field: 'writeBranch', message: write } : null;
      expect({ [key]: gitHubMemoryGitFields(fields) }).toEqual({ [key]: expected });
    }
    // All three refused at once: the source's refusal is the one answered; without it, the read branch's.
    expect(gitHubMemoryGitFields({ source: 'x', readBranch: '-r', writeBranch: '-w' })?.field).toBe('source');
    expect(gitHubMemoryGitFields({ readBranch: '-r', writeBranch: '-w' })?.field).toBe('readBranch');
    expect(gitHubMemoryGitFields({ writeBranch: '-w' })?.field).toBe('writeBranch');
  });
});

describe('#6153 with nothing filling the slot', () => {
  it('does not start: the start check names the slot', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('core.memoryGitFields');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('the ask is refused whatever is sent, naming the slot', () => {
    restore = coreNeeds.clearForTests();
    for (const fields of [{}, { source: null }, { source: 'https://github.com/o/r' }, { readBranch: 'main' }]) {
      expect(() => assertMemoryGitFieldsMayBeStored(fields)).toThrow(NeedsUnfilledError);
      expect(() => assertMemoryGitFieldsMayBeStored(fields)).toThrow(/core\.memoryGitFields/);
    }
  });

  it('a door whose ask fails writes nothing: the fault reaches the caller, no memory is made and the stored values stay', async () => {
    const row = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'git-fields.example:gf-fault', name: 'gf-fault', class: 'knowledge', source: 'https://github.com/kept/as-it-was' } });
    const fault = new NeedsUnfilledError(['core.memoryGitFields']);
    fillWith(() => { throw fault; });
    const before = await db.memory.count({ where: { organizationId: orgId } });
    await expect(M.createMemory!(null, { orgRef: orgId, name: 'gf-fault-create' }, ctx())).rejects.toBe(fault);
    await expect(M.updateMemory!(null, { ref: row.id, source: 'https://github.com/o/r', name: 'renamed' }, ctx())).rejects.toBe(fault);
    expect(await db.memory.count({ where: { organizationId: orgId } })).toBe(before);
    expect(await db.memory.findUniqueOrThrow({ where: { id: row.id }, select: { source: true, name: true } })).toEqual({ source: 'https://github.com/kept/as-it-was', name: 'gf-fault' });
  });

  it('a process that did not load the composition is refused at the ask', () => {
    restore = uncomposeNeedsForTests();
    expect(() => assertMemoryGitFieldsMayBeStored({ source: null })).toThrow(NeedsNotComposedError);
  });
});

describe('#6153 a server composed without a Git integration', () => {
  it('the filler refuses every value, source first, and admits a field cleared or left out', () => {
    expect(memoryOnlyGitFields({})).toBeNull();
    expect(memoryOnlyGitFields({ source: null, readBranch: null, writeBranch: undefined })).toBeNull();
    expect(memoryOnlyGitFields({ source: 'https://github.com/o/r' })).toEqual({ field: 'source', message: NO_GIT_INTEGRATION_MESSAGE('source') });
    expect(memoryOnlyGitFields({ readBranch: 'main' })).toEqual({ field: 'readBranch', message: NO_GIT_INTEGRATION_MESSAGE('readBranch') });
    expect(memoryOnlyGitFields({ writeBranch: 'main' })).toEqual({ field: 'writeBranch', message: NO_GIT_INTEGRATION_MESSAGE('writeBranch') });
    expect(memoryOnlyGitFields({ source: '', readBranch: 'r', writeBranch: 'w' })?.field).toBe('source'); // an empty string is a value
    expect(memoryOnlyGitFields({ readBranch: 'r', writeBranch: 'w' })?.field).toBe('readBranch');
  });

  it('at the doors: a value GitHub would admit is refused with the doors\' codes and nothing is stored; a memory without the fields is made and changed', async () => {
    fillWith(memoryOnlyGitFields);
    const row = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'git-fields.example:gf-mo', name: 'gf-mo', class: 'knowledge', source: 'https://github.com/kept/as-it-was', readBranch: 'kept-read' } });
    const before = await db.memory.count({ where: { organizationId: orgId } });
    expect(await answer(M.createMemory!(null, { orgRef: orgId, name: 'gf-mo-a', source: 'https://github.com/o/r' }, ctx())))
      .toEqual({ code: 'INVALID_MEMORY_SOURCE', message: NO_GIT_INTEGRATION_MESSAGE('source') });
    expect(await answer(M.createMemory!(null, { orgRef: orgId, name: 'gf-mo-b', readBranch: 'main' }, ctx())))
      .toEqual({ code: 'INVALID_GIT_BRANCH', message: NO_GIT_INTEGRATION_MESSAGE('readBranch') });
    expect(await answer(M.updateMemory!(null, { ref: row.id, source: 'git@github.com:o/r.git' }, ctx())))
      .toEqual({ code: 'INVALID_MEMORY_SOURCE', message: NO_GIT_INTEGRATION_MESSAGE('source') });
    expect(await answer(M.updateMemory!(null, { ref: row.id, writeBranch: 'feature/x' }, ctx())))
      .toEqual({ code: 'INVALID_GIT_BRANCH', message: NO_GIT_INTEGRATION_MESSAGE('writeBranch') });
    expect(await db.memory.count({ where: { organizationId: orgId } })).toBe(before);
    expect(await stored(row.id)).toEqual({ source: 'https://github.com/kept/as-it-was', readBranch: 'kept-read', writeBranch: null });
    // Without the fields, and clearing one: admitted.
    expect(await answer(M.createMemory!(null, { orgRef: orgId, name: 'gf-mo-c' }, ctx()))).toBe('ADMITTED');
    expect(await answer(M.updateMemory!(null, { ref: row.id, name: 'gf-mo renamed' }, ctx()))).toBe('ADMITTED');
    expect(await answer(M.updateMemory!(null, { ref: row.id, source: null }, ctx()))).toBe('ADMITTED');
    expect((await stored(row.id)).source).toBeNull();
  });
});
