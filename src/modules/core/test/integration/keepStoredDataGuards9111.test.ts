/**
 * #9111 (follow-up of #9096, cor:agt:010:03): the two guards of `writeNodeCore`'s `keepStoredData`. A stored `data` that is not
 * a plain object gives just the input's entries, and an encrypted memory's `data`, sealed at rest, is never merged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { generateDataKey, parseDataKey } from '../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../lib/sessionKeyCache.js';
import { isAuthenticatedDataEnvelope } from '../../lib/nodeCrypto.js';
import { writeNodeCore } from '../../api/graphql/schema/resolvers.mutation.node.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const OPTS = { authoring: { kind: 'carry' }, ownerLimit: 'count-only', sizeCeiling: 'skip' } as const;
const STAMP = { appRunId: 'run-9111', generatedAt: '2026-01-01T00:00:00.000Z' };

async function world(isEncrypted: boolean) {
  const org = await db.organization.create({ data: { id: generateId(), name: 'keep9111', urn: 'keep9111' } });
  const user = await db.user.create({ data: { id: generateId(), handle: 'keep9111', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({
    data: { id: generateId(), organizationId: org.id, name: 'm', urn: 'keep9111:m', class: 'knowledge', isEncrypted },
  });
  const key = parseDataKey(generateDataKey().raw.toString('base64'));
  if (isEncrypted) sessionKeyCache.set('keep9111', memory.id, key, { memoryClass: 'private' });
  const ctx = { workerCredential: null, db, userId: user.id, roles: ['ADMIN'] };
  return { ctx, memoryId: memory.id, key };
}
type World = Awaited<ReturnType<typeof world>>;

/** The run output writer's update: the stamp, laid over what the node holds. */
const stampNode = (w: World) => writeNodeCore(
  { memoryId: w.memoryId, loc: 'n', content: 'new', data: STAMP } as never, w.ctx as never, 'update', { keepStoredData: true, ...OPTS },
);
const dataOf = async (w: World) => (await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'n', memoryId: w.memoryId } } })).data;

beforeEach(async () => { await cleanDb(db); sessionKeyCache.clear(); });

describe('keepStoredData (#9111)', () => {
  it('control: a plain stored object keeps its entries', async () => {
    const w = await world(false);
    await db.node.create({ data: { memoryId: w.memoryId, loc: 'n', name: 'n', content: 'old', data: { kept: 1 } } });
    await stampNode(w);
    expect(await dataOf(w)).toEqual({ kept: 1, ...STAMP });
  });

  it.each([['an array', ['a', 'b']], ['a string', 'ab']])('stored data that is %s gives just the input\'s entries', async (_label, data) => {
    const w = await world(false);
    await db.node.create({ data: { memoryId: w.memoryId, loc: 'n', name: 'n', content: 'old', data } });
    await stampNode(w);
    expect(await dataOf(w)).toEqual(STAMP);
  });

  it('an encrypted memory\'s sealed data is not merged: the stored value stays one envelope, with no plaintext beside it', async () => {
    const w = await world(true);
    await writeNodeCore({ memoryId: w.memoryId, loc: 'n', name: 'n', content: 'old', data: { secret: 's' } } as never, w.ctx as never, 'create', OPTS);
    expect(isAuthenticatedDataEnvelope(await dataOf(w), w.key), 'the node was sealed').toBe(true);
    await stampNode(w);
    const after = await dataOf(w);
    expect(Object.keys(after as object)).toEqual(['__enc']);
    expect(isAuthenticatedDataEnvelope(after, w.key)).toBe(true);
  });
});
