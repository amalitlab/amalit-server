/**
 * #6509, the GraphQL single-ref read-through for an INHERITED-BASE child (cor:dmo:050:14), pinned as it is today: a caller who
 * reads a child system memory is served the base's node through it, but that does not make the base a read claimant at its own
 * address. A claimant is judged by its own gate (cor:api:040:03), so an ambiguous address whose only other claimant is the base
 * conceals, exactly as a missing one. If the corpus ever wants the opposite, that is a question for Holger, not a drive-by.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const ADDR = 'inh6509:addr';
const MISSING = 'inh6509:gone';

let reader: string;
let org: { id: string; urn: string };
let base: { id: string; mem: string; memUrn: string };
let child: { id: string; mem: string; memUrn: string };
let releaseId: string;
let foreign: { id: string; urn: string };
let foreignReader: string;

async function agent(slug: string, extendsId?: string) {
  const memUrn = `${org.urn}:${slug}-system`;
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: memUrn } });
  const a = await db.agent.create({
    data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: extendsId ?? null },
  });
  return { id: a.id, mem: mem.id, memUrn };
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Inh', urn: `inh6509-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `inh-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  base = await agent('engineer');
  child = await agent('backend-engineer', base.id);
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: child.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  releaseId = (await db.node.create({ data: { memoryId: base.mem, loc: 'processes:release', name: 'release', content: 'inherited6509' } })).id;
  await db.node.create({ data: { memoryId: base.mem, loc: 'x', name: 'x', content: 'basex6509' } });
  // A foreign memory sharing the base's legacy address; the reader reads neither claimant of it.
  const other = await db.organization.create({ data: { name: 'Foreign', urn: `foreign6509-${n}.example` }, select: { id: true } });
  foreign = (await db.memory.create({ data: { class: 'knowledge', visibility: 'ORGANIZATION', organizationId: other.id, name: 'f', urn: `foreign6509-${n}.example:kb` } as never })) as unknown as { id: string; urn: string };
  foreignReader = (await db.user.create({ data: { handle: `inh-foreign-reader-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: other.id, userId: foreignReader, role: 'READER' } });
  await db.node.create({ data: { memoryId: foreign.id, loc: 'x', name: 'x', content: 'foreignx6509' } });
  await db.memory.update({ where: { id: base.mem }, data: { legacyUrn: ADDR } });
  await db.memory.update({ where: { id: foreign.id }, data: { legacyUrn: ADDR } });
});

const read = (ref: string) => Q.node({}, { ref }, ctx(reader)).then((r) => r, (e: Error) => `threw ${e.message}`);
const batch = (ref: string) => Q.nodeBatch({}, { refs: [ref] }, ctx(reader)).then((r) => JSON.stringify({ n: r.nodes.map((x: any) => x.id), u: r.unavailable }), (e: Error) => `threw ${e.message}`);

describe('#6509: an inherited-base child, node(ref:) read-through', () => {
  it('positive: the child address is served the base\'s node, with the base\'s own address kept', async () => {
    const r = await read(`hrn:node:${child.memUrn}:processes:release`);
    expect(r?.id).toBe(releaseId);
  });

  it('control: the address IS ambiguous (the base and the foreign memory both hold it), so the concealment below is not a plain miss (#7035)', async () => {
    const claimants = await db.memory.findMany({ where: { legacyUrn: ADDR }, select: { id: true }, orderBy: { id: 'asc' } });
    expect(claimants.map((m) => m.id).sort()).toEqual([base.mem, foreign.id].sort());
    // A caller who reads the foreign claimant is refused as ambiguous on the same address; the reader above reads neither.
    const refused = await Q.node({}, { ref: `hrn:node:${ADDR}:x` }, ctx(foreignReader)).then(() => 'served', (e: Error) => e.message);
    expect(refused).toMatch(/AMBIGUOUS_LEGACY_URN/);
    // And the never-existing address does not refuse for that caller: the refusal comes from the second claimant, not from the address.
    expect(await Q.node({}, { ref: `hrn:node:${MISSING}:x` }, ctx(foreignReader))).toBeNull();
  });

  it('the base is not a read claimant at its own address: an ambiguous address it shares answers as a missing one, on both single and batch reads', async () => {
    expect(await read(`hrn:node:${ADDR}:x`)).toEqual(await read(`hrn:node:${MISSING}:x`));
    expect(await read(`hrn:node:${ADDR}:x`)).toBeNull();
    const a = await batch(`hrn:node:${ADDR}:x`);
    expect(a.replaceAll(ADDR, 'A')).toBe((await batch(`hrn:node:${MISSING}:x`)).replaceAll(MISSING, 'A'));
    expect(JSON.parse(a).n).toEqual([]);
  });
});
