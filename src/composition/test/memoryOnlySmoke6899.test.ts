/**
 * hadron-server#6899, pull request 4 (slice 35 of #6864): the smoke test of the memory-only server, its real entry point
 * (`src/composition/memoryOnly/index.ts`) started as the image starts it, as a child process, on this worker's database.
 *
 * Pinned (the issue's acceptance for pull request 4):
 * 1. it starts on a database with no data, records `auth` and `core` as installed, and `GET /modules` lists those two;
 * 2. with a user API key, a memory and a node are created, read, and found by search at `/core/v1/graphql`;
 * 3. there is no `/graphql` (QUA A); `/mcp` answers (pull request 5: `memoryOnlyMcp6899.test.ts`);
 * 4. a node's revision names its editor; under a session header a read is answered and a write is refused, as
 *    on the full server for a session that is not the caller's (`memoryOnlyParity6899.test.ts` compares the bytes);
 * 5. every table of a module above `core` holds after the smoke what it held before (`scripts/modules/table-owners.tsv`);
 * 6. it stops on SIGTERM with exit 0;
 * 7. it refuses to start on a database that records a module it lacks (D-2026-12-05-005), naming it, and writes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { mintUserApiKey } from '../../modules/auth/middleware/auth.js';
import { runMemoryOnlyChildToExit, startMemoryOnlyChild, type MemoryOnlyChild } from './memoryOnlyChild.js';

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const ENDPOINT = '/core/v1/graphql';
const LOWER = new Set(['shared', 'auth', 'core']);

/** The tables `scripts/modules/table-owners.tsv` gives to a module above `core`. */
function upperTables(): string[] {
  return readFileSync(join(REPO, 'scripts/modules/table-owners.tsv'), 'utf8').trimEnd().split('\n').slice(1)
    .map((line) => line.split('\t')).filter(([, , owner]) => !LOWER.has(owner)).map(([, table]) => table);
}

async function counts(tables: string[]): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of tables) {
    const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${table}"`);
    out[table] = Number(row.n);
  }
  return out;
}

let child: MemoryOnlyChild;
let key: string;
let before: Record<string, number>;
const tables = upperTables();

async function ask(query: string, variables: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const res = await fetch(`${child.url}${ENDPOINT}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> } };
}

beforeAll(async () => {
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: 'mo6899-smoke', name: 'Smoke Test', email: 'smoke@mo6899.example', roles: ['READER'] } });
  key = (await mintUserApiKey(db, { userId: user.id, label: 'smoke', createdBy: user.id, issuedVia: 'test' })).rawKey;
  before = await counts(tables);
  child = await startMemoryOnlyChild();
}, 90_000);

afterAll(async () => { await child?.stop(); });

describe('#6899 PR 4: the memory-only server, started from its entry point', () => {
  it('records auth and core as installed, and lists those two endpoints', async () => {
    expect((await db.installedModule.findMany({ orderBy: { name: 'asc' } })).map((m) => m.name)).toEqual(['auth', 'core']);
    const res = await fetch(`${child.url}/modules`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ modules: { auth: { version: 'v1', url: '/auth/v1/graphql' }, core: { version: 'v1', url: '/core/v1/graphql' } } });
  });

  it('has no /graphql (QUA A); /mcp is served with core\'s tools (pull request 5, `memoryOnlyMcp6899.test.ts`)', async () => {
    const res = await fetch(`${child.url}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: '{"query":"{ __typename }"}' });
    expect(res.status).toBe(404);
    const mcp = await fetch(`${child.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(mcp.status).toBe(200);
  });

  it('creates, reads and finds a memory and a node with a user API key, and the revision names its editor', async () => {
    const made = await ask('mutation($n: String!, $c: MemoryClass) { createMemory(name: $n, memoryClass: $c) { id urn } }', { n: 'Smoke Memory', c: 'private' });
    expect(made.json.errors, made.text).toBeUndefined();
    const memory = made.json.data.createMemory as { id: string; urn: string };
    const node = await ask('mutation($i: CreateNodeInput!) { createNode(input: $i) { id loc } }', {
      i: { memoryRef: memory.id, loc: 'first', name: 'Quokka field notes', content: 'A first draft.' },
    });
    expect(node.json.errors, node.text).toBeUndefined();
    const nodeId = node.json.data.createNode.id as string;

    // An edit makes the revision of the content it replaced; the revision and the node name the editor.
    const edit = await ask('mutation($i: UpdateNodeInput!) { updateNode(input: $i) { id } }', { i: { ref: nodeId, content: 'The quokka smiles at the smoke test.' } });
    expect(edit.json.errors, edit.text).toBeUndefined();

    const read = await ask('query($m: ID!, $n: ID!) { memory(ref: $m) { id name } node(ref: $n) { id name content updatedByUser { handle } } nodeRevisions(nodeRef: $n) { editedByUser { handle } } }', { m: memory.id, n: nodeId });
    expect(read.json.errors, read.text).toBeUndefined();
    expect(read.json.data.memory).toEqual({ id: memory.id, name: 'Smoke Memory' });
    expect(read.json.data.node).toMatchObject({ id: nodeId, name: 'Quokka field notes', content: 'The quokka smiles at the smoke test.', updatedByUser: { handle: 'mo6899-smoke' } });
    expect(read.json.data.nodeRevisions.map((r: { editedByUser: { handle: string } | null }) => r.editedByUser?.handle)).toContain('mo6899-smoke');

    const found = await ask('query($m: [ID!]) { findNodes(query: "quokka", mode: keyword, filter: { memoryRefs: $m }) { total hits { node { id } } } }', { m: [memory.id] });
    expect(found.json.errors, found.text).toBeUndefined();
    expect(found.json.data.findNodes.hits.map((h: { node: { id: string } }) => h.node.id)).toContain(nodeId);
  });

  it('under a session header: a read is answered, and a write is refused and writes nothing', async () => {
    const header = { 'x-amalit-session': 'a-session-this-server-cannot-have' };
    const read = await ask('{ memories { total } }', {}, header);
    expect(read.json.errors, read.text).toBeUndefined();
    const write = await ask('mutation($n: String!, $c: MemoryClass) { createMemory(name: $n, memoryClass: $c) { id } }', { n: 'Under A Header', c: 'private' }, header);
    expect(write.status).toBe(409);
    expect(write.json.errors?.[0]?.extensions?.code).toBe('SESSION_NOT_BOUND');
    expect(await db.memory.count({ where: { name: 'Under A Header' } })).toBe(0);
  });

  it('leaves every table of a module above core as it found it', async () => {
    expect(tables.length).toBeGreaterThan(100);
    expect(await counts(tables)).toEqual(before);
  });

  it('stops on SIGTERM with exit 0', async () => {
    const exit = await child.stop();
    expect(exit, child.output().slice(-2000)).toEqual({ code: 0, signal: null });
  }, 60_000);

  it('refuses to start on a database that records a module it lacks, names it, and writes nothing', async () => {
    await db.installedModule.create({ data: { name: 'platform' } });
    const memories = await db.memory.count();
    const result = await runMemoryOnlyChildToExit();
    expect(result.timedOut, result.output.slice(-2000)).toBe(false);
    expect(result.code).not.toBe(0);
    expect(result.output).toMatch(/platform/);
    expect((await db.installedModule.findMany({ orderBy: { name: 'asc' } })).map((m) => m.name)).toEqual(['auth', 'core', 'platform']);
    expect(await db.memory.count()).toBe(memories);
    await db.installedModule.deleteMany({ where: { name: 'platform' } });
  }, 90_000);
});
