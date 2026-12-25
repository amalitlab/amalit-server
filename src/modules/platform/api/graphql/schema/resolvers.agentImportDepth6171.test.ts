/**
 * hadron-server#6171 (hrn:node:hadronmemory.com:specs:cor:dmo:050:06): an Agent's imports are at most one level deep, in
 * either order of publication. Before #6171 `publishAgentImport` refused only an imported Agent that already imports
 * (B→C, then A→B); the parent-first order (A→B, then B→C) succeeded and left a two-level graph, and two concurrent
 * publications could both pass the one-sided check.
 *
 * Pinned here: the refusal in both orders at the operation and both GraphQL doors, its message, the gates it comes
 * after, refusal before any side effect, siblings and optional imports, the serialization of competing publications
 * (two connections, both winner orders), the no-repair stance on a graph written before the fix, and `cloneAgent` (which refuses a source whose import
 * already imports, and serializes on the same keys).
 */
import { ApolloServer } from '@apollo/server';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentImport, createDbAgentOrgGrant } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import * as operation from '../../../controller/operations/publishAgentImport.js';
import { MultiLevelImportError, publishAgentImport, SelfImportError } from '../../../controller/operations/publishAgentImport.js';
import * as installRequests from '../../../lib/grants/installRequests.js';

/**
 * The advisory key a publication serializes on, per Agent: `pg_advisory_xact_lock(hashtext(GRAPH_DOMAIN), hashtext(agentId))`.
 * Spelled out here so the stand-in connection below takes exactly the key the code takes; the first pin checks it equals
 * the exported constant.
 */
const GRAPH_DOMAIN = 'agent-import-graph';
/** How long a waiter is given to show it is waiting (or not). */
const WAIT_MS = 500;

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
type Answer = { data: unknown; error: { message: string; extensions: Record<string, unknown> } | null };
async function ask(c: Context, query: string, variables: Record<string, unknown>): Promise<Answer> {
  const res = await graphql.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const { data, errors } = res.body.singleResult;
  const e = errors?.[0];
  const { stacktrace: _drop, ...extensions } = (e?.extensions ?? {}) as Record<string, unknown>;
  return { data: data ? Object.values(data)[0] ?? null : null, error: e ? { message: e.message, extensions } : null };
}
const PUBLISH = 'mutation($p: ID!, $r: ID!, $q: Boolean) { publishAgentImport(parentAgentRef: $p, importedAgentRef: $r, position: 100, required: $q) { parentAgentId importedAgentId } }';
const PUBLISH_REPORT = 'mutation($p: ID!, $r: ID!, $q: Boolean) { publishAgentImportWithGrantReport(parentAgentRef: $p, importedAgentRef: $r, position: 100, required: $q) { agentImport { parentAgentId } } }';

let org: { id: string; urn: string };
let otherOrg: { id: string; urn: string };
let admin: string;
let A: string; let B: string; let C: string; let D: string; let E: string;
let secret: string;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });

async function agent(o: { id: string; urn: string }, slug: string, visibility: 'ORGANIZATION' | 'PUBLIC' = 'ORGANIZATION'): Promise<string> {
  const mem = await db.memory.create({ data: { class: 'system', organizationId: o.id, name: `${slug} system`, urn: `${o.urn}:${slug}-system` } });
  return (await db.agent.create({ data: { organizationId: o.id, name: slug, urn: `${o.urn}:${slug}`, visibility, systemMemoryId: mem.id } })).id;
}
const edges = async () => (await db.agentImport.findMany({ select: { parentAgentId: true, importedAgentId: true } }))
  .map((e) => `${e.parentAgentId}>${e.importedAgentId}`).sort();
const edge = (p: string, i: string) => `${p}>${i}`;
const parentAlreadyImported = (p: string) => `Agent ${p} is already imported by another Agent. v1 supports 1-level imports only.`;
const importedImports = (i: string) => `Agent ${i} already imports other Agents. v1 supports 1-level imports only.`;

const opened: Client[] = [];
async function connect(): Promise<Client> {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  opened.push(c);
  return c;
}
type Standing = { state: 'pending' } | { state: 'fulfilled' } | { state: 'rejected'; reason: string };
const standing = async (p: Promise<unknown>, ms = WAIT_MS): Promise<Standing> => {
  let now: Standing = { state: 'pending' };
  void p.then(() => { now = { state: 'fulfilled' }; }, (e: unknown) => { now = { state: 'rejected', reason: String((e as Error)?.message ?? e).slice(0, 200) }; });
  await new Promise((r) => setTimeout(r, ms));
  return now;
};

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  org = await db.organization.create({ data: { name: 'O', urn: `imp6171-${n}.example` }, select: { id: true, urn: true } });
  otherOrg = await db.organization.create({ data: { name: 'X', urn: `imp6171x-${n}.example` }, select: { id: true, urn: true } });
  admin = (await db.user.create({ data: { id: generateId(), name: 'admin', handle: `adm6171-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  A = await agent(org, 'a'); B = await agent(org, 'b'); C = await agent(org, 'c'); D = await agent(org, 'd'); E = await agent(org, 'e');
  secret = await agent(otherOrg, 'secret');
  for (const dep of [B, C, D, E]) await createDbAgentOrgGrant(db, org.id, dep);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of opened.splice(0)) { await c.query('ROLLBACK').catch(() => undefined); await c.end().catch(() => undefined); }
});

describe('#6171 the operation refuses a second level in either order', () => {
  it('the serialization key is the exported one', () => {
    expect((operation as Record<string, unknown>).AGENT_IMPORT_GRAPH_LOCK_DOMAIN).toBe(GRAPH_DOMAIN);
  });

  it('A→B, then B→C: the second is refused with MultiLevelImportError and its truthful message; only A→B remains', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    const second = publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 });
    await expect(second).rejects.toBeInstanceOf(MultiLevelImportError);
    await expect(publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 })).rejects.toThrow(parentAlreadyImported(B));
    expect(await edges()).toEqual([edge(A, B)]);
  });

  it('B→C, then A→B: still refused, with the existing message', async () => {
    await publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 });
    await expect(publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 })).rejects.toThrow(importedImports(B));
    expect(await edges()).toEqual([edge(B, C)]);
  });

  it('an optional import counts the same: A→B optional, then B→C optional is refused', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100, required: false });
    await expect(publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100, required: false })).rejects.toBeInstanceOf(MultiLevelImportError);
    expect(await edges()).toEqual([edge(A, B)]);
  });

  it('siblings stay legal: A→B and A→C, and a second parent of the same dependency (D→B)', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: C, position: 200 });
    await publishAgentImport(db, { parentAgentId: D, importedAgentId: B, position: 100 });
    expect(await edges()).toEqual([edge(A, B), edge(A, C), edge(D, B)].sort());
  });

  it('self-import is still SelfImportError, also for an Agent that is already imported', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    await expect(publishAgentImport(db, { parentAgentId: B, importedAgentId: B, position: 100 })).rejects.toBeInstanceOf(SelfImportError);
  });

  it('a refusal comes before any side effect: no edge, no install grant request, no grant event', async () => {
    // B is installed in an App, so a publish under B would derive an install of C there and write its grant requests.
    const app = await db.app.create({ data: { organizationId: org.id, name: 'T', urn: `${org.urn}:t`, appAgents: { create: { agentId: B } } }, select: { id: true } });
    expect(app.id).toBeTruthy();
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    const write = vi.spyOn(installRequests, 'writeInstallGrantRequests');
    const events = await db.grantEvent.count();
    await expect(publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100, actorId: admin })).rejects.toBeInstanceOf(MultiLevelImportError);
    expect(write).not.toHaveBeenCalled();
    expect(await db.grantEvent.count()).toBe(events);
    expect(await edges()).toEqual([edge(A, B)]);
  });
});

describe('#6171 both GraphQL doors', () => {
  it.each([['publishAgentImport', PUBLISH], ['publishAgentImportWithGrantReport', PUBLISH_REPORT]])(
    '%s: A→B, then B→C answers MultiLevelImportError with the truthful message; B→C then A→B as before',
    async (_door, query) => {
      expect((await ask(ctx(admin), query, { p: A, r: B })).error).toBeNull();
      const refused = await ask(ctx(admin), query, { p: B, r: C, q: false });
      expect(refused.error?.extensions.code).toBe('MultiLevelImportError');
      expect(refused.error?.message).toBe(parentAlreadyImported(B));
      expect(await edges()).toEqual([edge(A, B)]);

      await db.agentImport.deleteMany();
      expect((await ask(ctx(admin), query, { p: B, r: C })).error).toBeNull();
      const reverse = await ask(ctx(admin), query, { p: A, r: B });
      expect(reverse.error?.extensions.code).toBe('MultiLevelImportError');
      expect(reverse.error?.message).toBe(importedImports(B));
      expect(await edges()).toEqual([edge(B, C)]);
    },
  );

  it('the read gates answer first: an imported Agent the caller cannot know answers as absent, not MultiLevelImportError', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    const known = await ask(ctx(admin), PUBLISH, { p: B, r: secret });
    const absent = await ask(ctx(admin), PUBLISH, { p: B, r: generateId() });
    expect(known.error?.extensions.code).not.toBe('MultiLevelImportError');
    expect(known.error?.extensions.code).toBe(absent.error?.extensions.code);
    // An outsider learns nothing about the parent either.
    const outsider = (await db.user.create({ data: { id: generateId(), name: 'o', handle: `out6171-${generateId().slice(-6)}`, roles: ['READER'] } })).id;
    const out = await ask(ctx(outsider), PUBLISH, { p: B, r: C });
    expect(out.error?.extensions.code).not.toBe('MultiLevelImportError');
    expect(await edges()).toEqual([edge(A, B)]);
  });
});

describe('#6171 competing publications serialize on both Agents (two connections)', () => {
  /** A stand-in for the competing publication at its critical point: both graph keys held in id order, its edge inserted, not committed. */
  async function holdCompetitor(parent: string, imported: string): Promise<Client> {
    const c = await connect();
    await c.query('BEGIN');
    for (const id of [parent, imported].sort()) await c.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [GRAPH_DOMAIN, id]);
    await c.query(
      `INSERT INTO agent_imports (parent_agent_id, imported_agent_id, position, required, agent_org_grant_org_id, agent_org_grant_agent_id)
       VALUES ($1, $2, 100, true, $3, $2)`, [parent, imported, org.id]);
    return c;
  }

  it('A→B wins: B→C waits for it, then re-reads and is refused; exactly one edge (red on main: both commit)', async () => {
    const winner = await holdCompetitor(A, B);
    const loser = publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 });
    expect(await standing(loser), 'B→C must wait for the publication holding B').toEqual({ state: 'pending' });
    await winner.query('COMMIT');
    await expect(loser).rejects.toThrow(parentAlreadyImported(B));
    expect(await edges()).toEqual([edge(A, B)]);
  });

  it('B→C wins: A→B waits for it, then re-reads and is refused; exactly one edge (red on main: both commit)', async () => {
    const winner = await holdCompetitor(B, C);
    const loser = publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    expect(await standing(loser), 'A→B must wait for the publication holding B').toEqual({ state: 'pending' });
    await winner.query('COMMIT');
    await expect(loser).rejects.toThrow(importedImports(B));
    expect(await edges()).toEqual([edge(B, C)]);
  });

  it('the key is taken exclusively: a publication waits even behind a holder of the key in shared mode', async () => {
    // Two publications that each took the key shared would pass each other: only exclusive serializes them.
    const holder = await connect();
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock_shared(hashtext($1), hashtext($2))', [GRAPH_DOMAIN, B]);
    const waiter = publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 });
    expect(await standing(waiter), 'a shared holder of B must hold the publication back').toEqual({ state: 'pending' });
    await holder.query('COMMIT');
    await waiter;
    expect(await edges()).toEqual([edge(B, C)]);
  });

  it('a publication that shares no Agent does not wait', async () => {
    const other = await holdCompetitor(A, B);
    expect(await standing(publishAgentImport(db, { parentAgentId: D, importedAgentId: E, position: 100 }))).toEqual({ state: 'fulfilled' });
    await other.query('ROLLBACK');
  });

  // A smoke test, not a red pin: on main its outcome depends on timing (the two stand-in pins above are the deterministic ones).
  it('two real publications at once: exactly one of A→B and B→C commits, the other is MultiLevelImportError', async () => {
    const results = await Promise.allSettled([
      publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 }),
      publishAgentImport(db, { parentAgentId: B, importedAgentId: C, position: 100 }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(MultiLevelImportError);
    expect(await edges()).toHaveLength(1);
  });
});

describe('#6171 a graph written before the fix is not repaired', () => {
  beforeEach(async () => {
    // A→D→E, seeded past the operation: the shape cor:dmo:050:06 forbids, as an older build could leave it.
    await createDbAgentImport(db, A, D);
    await createDbAgentImport(db, D, E);
  });

  it('every new depth-increasing edge around it is refused; its edges stay; a legal sibling is still published', async () => {
    await expect(publishAgentImport(db, { parentAgentId: B, importedAgentId: D, position: 100 })).rejects.toThrow(importedImports(D));
    await expect(publishAgentImport(db, { parentAgentId: D, importedAgentId: C, position: 200 })).rejects.toThrow(parentAlreadyImported(D));
    await expect(publishAgentImport(db, { parentAgentId: E, importedAgentId: C, position: 100 })).rejects.toThrow(parentAlreadyImported(E));
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: C, position: 200 });
    expect(await edges()).toEqual([edge(A, D), edge(D, E), edge(A, C)].sort());
  });
});

describe('#6171 cloneAgent', () => {
  const clone = (args: { source: string; target: string; name?: string }) =>
    (resolvers.Mutation as Record<string, (...a: unknown[]) => Promise<{ id: string }>>).cloneAgent(null, args, ctx(admin));
  const urnOf = async (id: string) => (await db.agent.findUniqueOrThrow({ where: { id }, select: { urn: true } })).urn;

  it('copies a valid source\'s imports onto a new Agent nothing imports, so it adds no depth', async () => {
    await publishAgentImport(db, { parentAgentId: A, importedAgentId: B, position: 100 });
    const out = await clone({ source: await urnOf(A), target: org.urn, name: 'Copy' });
    expect(await edges()).toEqual([edge(A, B), edge(out.id, B)].sort());
    expect(await db.agentImport.count({ where: { importedAgentId: out.id } })).toBe(0);
  });

  // cor:dmo:050:06: a clone is a new write. From a source A→D whose D already imports
  // E (written before the fix), the copy's edge copy→D would be a NEW two-level path, so the clone is refused whole.
  const CLONE = 'mutation($s: ID!, $t: ID!) { cloneAgent(source: $s, target: $t, name: "Copy") { id } }';
  const footprint = async () => ({
    agents: await db.agent.count(), memories: await db.memory.count(), edges: await edges(),
    grants: await db.agentOrgGrant.count(), links: await db.agentMemoryItem.count(),
  });

  it('refuses a source written before the fix (A→D→E): MultiLevelImportError, nothing written; the source is not repaired', async () => {
    await createDbAgentImport(db, A, D);
    await createDbAgentImport(db, D, E);
    const before = await footprint();
    const refused = await ask(ctx(admin), CLONE, { s: await urnOf(A), t: org.urn });
    expect(refused.error?.extensions.code).toBe('MultiLevelImportError');
    expect(refused.error?.message).toBe('Import 0 (d) of this Agent already imports other Agents. v1 supports 1-level imports only.');
    expect(refused.data).toBeNull();
    expect(await footprint()).toEqual(before);
    expect(await edges()).toEqual([edge(A, D), edge(D, E)].sort());
  });

  it('names the deep import by position, and by name only when the caller may read it: never by raw id', async () => {
    // Readable import (same org): position and name, no id.
    await createDbAgentImport(db, A, D);
    await createDbAgentImport(db, D, E);
    const readable = await ask(ctx(admin), CLONE, { s: await urnOf(A), t: org.urn });
    expect(readable.error?.extensions.code).toBe('MultiLevelImportError');
    expect(readable.error?.message).toContain('Import 0 (d) of this Agent already imports other Agents.');
    expect(readable.error?.message).not.toContain(D);
  });

  it('an import the caller may use but not read (another org, licensed) is named by position only: no id, no name', async () => {
    const hidden = await agent(otherOrg, 'hidden-dep');
    const below = await agent(otherOrg, 'hidden-below');
    await createDbAgentOrgGrant(db, org.id, hidden);
    await createDbAgentOrgGrant(db, otherOrg.id, below);
    await createDbAgentImport(db, A, hidden);
    await createDbAgentImport(db, hidden, below);
    const refused = await ask(ctx(admin), CLONE, { s: await urnOf(A), t: org.urn });
    expect(refused.error?.extensions.code).toBe('MultiLevelImportError');
    expect(refused.error?.message).toContain('Import 0 of this Agent already imports other Agents.');
    expect(refused.error?.message).not.toContain(hidden);
    expect(refused.error?.message).not.toContain('hidden-dep');
  });

  it('the read gates answer first: a caller who may not read the source gets the same answer as today, not MultiLevelImportError', async () => {
    await createDbAgentImport(db, A, D);
    await createDbAgentImport(db, D, E);
    const outsider = (await db.user.create({ data: { id: generateId(), name: 'outsider', handle: `out6171-${generateId().slice(-8)}`, roles: ['READER'] } })).id;
    const asOutsider = await ask(ctx(outsider), CLONE, { s: await urnOf(A), t: org.urn });
    expect(asOutsider.error?.extensions.code).not.toBe('MultiLevelImportError');
    expect(await edges()).toEqual([edge(A, D), edge(D, E)].sort());
  });

  /** A stand-in publication D→E on its own connection, holding the graph keys the operation takes, not yet committed. */
  async function holdPublication(parent: string, imported: string): Promise<Client> {
    const c = await connect();
    await c.query('BEGIN');
    for (const id of [parent, imported].sort()) await c.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [GRAPH_DOMAIN, id]);
    await c.query(
      `INSERT INTO agent_imports (parent_agent_id, imported_agent_id, position, required, agent_org_grant_org_id, agent_org_grant_agent_id)
       VALUES ($1, $2, 100, true, $3, $2)`, [parent, imported, org.id]);
    return c;
  }

  it('a publication D→E in flight: the clone of A (A→D) waits for it, then re-reads and is refused; nothing written', async () => {
    await createDbAgentImport(db, A, D);
    const before = await footprint();
    const winner = await holdPublication(D, E);
    const loser = clone({ source: await urnOf(A), target: org.urn, name: 'Copy' });
    expect(await standing(loser), 'the clone must wait for the publication holding D').toEqual({ state: 'pending' });
    await winner.query('COMMIT');
    await expect(loser).rejects.toThrow('Import 0 (d) of this Agent already imports other Agents. v1 supports 1-level imports only.');
    const after = await footprint();
    expect(after.agents).toBe(before.agents);
    expect(after.memories).toBe(before.memories);
    expect(await edges()).toEqual([edge(A, D), edge(D, E)].sort());
  });

  it('the publication D→E rolls back: the waiting clone goes ahead and copies A→D', async () => {
    await createDbAgentImport(db, A, D);
    const winner = await holdPublication(D, E);
    const waiting = clone({ source: await urnOf(A), target: org.urn, name: 'Copy' });
    expect(await standing(waiting)).toEqual({ state: 'pending' });
    await winner.query('ROLLBACK');
    const out = await waiting;
    expect(await edges()).toEqual([edge(A, D), edge(out.id, D)].sort());
  });
});
