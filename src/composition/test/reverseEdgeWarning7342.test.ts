/** #7342: the reverse-edge warning holds past the 32,767 bind-parameter limit, and names the first by loc over the whole readable set. */
import { describe, it, expect, beforeEach } from 'vitest';
import { reverseEdgeWarning, REVERSE_EDGE_CODE } from '../../modules/core/lib/reverseEdgeWarning.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (...a: unknown[]) => Promise<any>>;
let ownerId: string;
let orgId: string;
let aId: string;
let bId: string;
let memA: { id: string; urn: string };
let memB: { id: string; urn: string };

const ownerCtx = async (): Promise<Context> => {
  const u = await db.user.findUniqueOrThrow({ where: { id: ownerId } });
  return { workerCredential: null, db, roles: u.roles as Context['roles'], userId: ownerId, clientId: `user:${ownerId}` };
};
const filler = (n: number) => Array.from({ length: n }, () => generateId());
const canRead = async () => true;

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'o7342', urn: `o7342-${t}` } });
  orgId = org.id;
  const owner = await db.user.create({ data: { id: generateId(), handle: `owner-${t}` } });
  ownerId = owner.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'OWNER' } });
  const c = await ownerCtx();
  memA = await M.createMemory({}, { orgRef: orgId, name: `ma-${t}` }, c);
  memB = await M.createMemory({}, { orgRef: orgId, name: `mb-${t}` }, c);
  aId = (await M.createNode({}, { input: { memoryRef: memA.id, loc: 'n:a', name: 'a' } }, c)).id;
  bId = (await M.createNode({}, { input: { memoryRef: memA.id, loc: 'n:b', name: 'b' } }, c)).id;
});

describe('#7342 reverseEdgeWarning at any readable-memory count', () => {
  it('warns when the caller reads more than 32,767 memories', async () => {
    const reverse = await M.createEdge({}, { sourceRef: aId, targetRef: bId, name: 'relates' }, await ownerCtx());
    const readable = [...filler(33_000), memA.id];
    const w = await reverseEdgeWarning(db, bId, aId, 'relates', { memoryId: memA.id, loc: 'saved:x' }, async () => readable, canRead);
    expect(w?.code).toBe(REVERSE_EDGE_CODE);
    expect(w?.edgeUrn).toContain(reverse.loc);
  }, 60000);

  it('names the first by loc across the whole readable set, wherever its memory sits in the list', async () => {
    await db.edge.create({ data: { id: generateId(), memoryId: memA.id, sourceId: aId, targetId: bId, loc: 'z-late', name: 'relates' } });
    await db.edge.create({ data: { id: generateId(), memoryId: memB.id, sourceId: aId, targetId: bId, loc: 'a-early', name: 'relates' } });
    // memA is first in the list and memB past the 32,767th entry: a per-chunk search would name z-late.
    const readable = [memA.id, ...filler(33_000), memB.id];
    const w = await reverseEdgeWarning(db, bId, aId, 'relates', { memoryId: memA.id, loc: 'saved:x' }, async () => readable, canRead);
    expect(w?.edgeUrn.endsWith(':a-early')).toBe(true);
  }, 60000);
});
