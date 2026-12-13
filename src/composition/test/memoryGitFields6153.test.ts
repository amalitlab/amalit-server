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
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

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
