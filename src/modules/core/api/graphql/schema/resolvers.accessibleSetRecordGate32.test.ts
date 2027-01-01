/**
 * hadron-internal#32 (cor:acl:120:01, "a lens never grants"): a platform ADMIN/OWNER's accessible set agrees with the
 * record gate for a `system` memory, so the lists, the scope lens and node search carry exactly the system memories
 * `Query.memory` returns.
 *
 * The three rows below: a `system` memory no Agent names, one named only by a soft-deleted Agent, and (the control) an
 * ordinary knowledge memory, which an admin reads by the role and which stays listed.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { Context } from './resolvers.helpers.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';
import { memoryMutations } from './resolvers.mutation.memory.js';
import { memoryQueries } from './resolvers.query.memory.js';
import { nodeQueries } from './resolvers.query.node.js';
import { scopeQueries } from './resolvers.scope.js';

const Q = { ...memoryQueries, ...nodeQueries, ...scopeQueries } as any;

let admin: { id: string };
let rows: { unnamed: string; deletedAgentsOwn: string; ordinary: string };
let urns: Record<keyof typeof rows, string>;
let scopeId: string;

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'rg', urn: `rg-${t}` } });
  admin = await db.user.create({ data: { id: generateId(), githubId: 32001, githubUsername: `rg-admin-${t}`, roles: ['OWNER'] } });
  const memory = (slug: string, cls: 'system' | 'knowledge') => db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:${slug}`, name: slug, class: cls, ...(cls === 'knowledge' ? { visibility: 'ORGANIZATION' as const } : {}) },
  });
  const unnamed = await memory('unnamed', 'system');
  const deletedAgentsOwn = await memory('gone-agent', 'system');
  const ordinary = await memory('ordinary', 'knowledge');
  await db.agent.create({
    data: { id: generateId(), organizationId: org.id, name: 'gone', urn: `${org.urn}:gone`, visibility: 'ORGANIZATION', systemMemoryId: deletedAgentsOwn.id, deletedAt: new Date() },
  });
  rows = { unnamed: unnamed.id, deletedAgentsOwn: deletedAgentsOwn.id, ordinary: ordinary.id };
  urns = { unnamed: unnamed.urn, deletedAgentsOwn: deletedAgentsOwn.urn, ordinary: ordinary.urn };
  for (const id of Object.values(rows)) await createDbNode(db, { loc: `rg32:${id}`, memoryId: id, content: 'zebra32 marker' });
  const scope = await db.scope.create({ data: { id: generateId(), name: 'rg-lens', organizationId: org.id } });
  scopeId = scope.id;
  let position = 0;
  for (const id of Object.values(rows)) await db.scopeMemory.create({ data: { scopeId, memoryId: id, position: position++ } });
});

const names = Object.keys({ unnamed: 0, deletedAgentsOwn: 0, ordinary: 0 }) as Array<'unnamed' | 'deletedAgentsOwn' | 'ordinary'>;

describe.each(['ADMIN', 'OWNER'] as const)('hadron-internal#32: the %s accessible set agrees with the record gate', (platformRole) => {
  const asAdmin = (): Context => ({ db, userId: admin.id, roles: [platformRole] }) as Context;

  it.each(names)('%s: the record gate, the accessible set and the scope lens answer alike', async (name) => {
    const record = await Q.memory({}, { ref: `hrn:mem:${urns[name]}` }, asAdmin());
    const listed = (await getAccessibleMemoryIds(asAdmin())).includes(rows[name]);
    const explained = await Q.scopeExplain({}, { scopeRef: scopeId }, asAdmin());
    const inLens = explained.memories.some((m: { id: string }) => m.id === rows[name]);
    expect({ name, record: record !== null, listed, inLens }).toEqual({ name, record: name === 'ordinary', listed: name === 'ordinary', inLens: name === 'ordinary' });
  });

  it('node search over the admin set agrees with the record gate for a system memory', async () => {
    // The three memories are named, so the search can reach system-class rows at all; what it returns is the admin set's.
    const found = await Q.findNodes({}, { query: 'zebra32', mode: 'keyword', filter: { memoryRefs: Object.values(urns).map((u) => `hrn:mem:${u}`) } }, asAdmin());
    const locs = found.hits.map((h: { node: { loc: string } }) => h.node.loc);
    expect(locs).toContain(`rg32:${rows.ordinary}`);
    expect(locs).not.toContain(`rg32:${rows.unnamed}`);
    expect(locs).not.toContain(`rg32:${rows.deletedAgentsOwn}`);
  });

  // The platform role keeps its write on such a row (the issue leaves the write unchanged): the admin who does not read the
  // memory still edits it, a delete is refused by the system-memory rule itself (its own text, not a concealed not-found),
  // and the memory stays. The edit is the write the platform role keeps, shown end to end. The row is addressed by its ref:
  // the test above shows it is absent from the accessible set and the scope lens, so a ref the caller already holds is the
  // only way to it.
  it.each(['unnamed', 'deletedAgentsOwn'] as const)('the admin who does not read %s still writes it; a delete is refused by the system-memory rule', async (name) => {
    const ref = `hrn:mem:${urns[name]}`;
    expect(await Q.memory({}, { ref }, asAdmin())).toBeNull();
    await (memoryMutations as any).updateMemory({}, { ref, shortDescription: `edited by the admin ${platformRole}` }, asAdmin());
    expect((await db.memory.findUniqueOrThrow({ where: { id: rows[name] } })).shortDescription).toBe(`edited by the admin ${platformRole}`);
    const err = await (memoryMutations as any).deleteMemory({}, { ref }, asAdmin()).then(() => null, (e: any) => e);
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toContain('Cannot delete an agent system memory directly');
    expect(await db.memory.findUnique({ where: { id: rows[name] } })).not.toBeNull();
  });
});
