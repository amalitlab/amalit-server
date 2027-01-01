/**
 * hadron-internal#82 item 1 (cor:api:140:03, cor:acl:010:02): the positive control for `concealUnreadableEdgeEnds`. An edge whose
 * HOLDING memory differs from the memory of both its ends is shown when the reader may read the holder, and not shown when the
 * reader may not. The refusal half (resolvers.edgeReads79 / server.edgeReads79) only catches a gate that is too wide: a holder check
 * that asked the wrong memory (`ok(node.memoryId)`) or left the holder out of the set it asks about would still pass it, so this
 * file asserts the edge IS shown to two readers who reach the holder by a route other than the node's own memory:
 *   (a) a user whose only reach into the holder is a direct share on it;
 *   (b) an App key that reaches the holder as one of its App's own memories.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const sfx = () => generateId().slice(-8);
let reader: string, owner: string, appId: string;

const memory = (slug: string, data: Record<string, unknown>) =>
  db.memory.create({ data: { id: generateId(), name: slug, urn: `c82.test:${slug}-${sfx()}`, vectorIndexEnabled: false, ...data } as never });
const node = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc } });
const edge = (name: string, memoryId: string, sourceId: string, targetId: string) =>
  db.edge.create({ data: { id: generateId(), loc: `e:${name}`, name, memoryId, sourceId, targetId } as never });

/**
 * near and sibling live in `home`; the edge between them is held in `holder`. One direction per fixture, so a check that is wrong in
 * one direction only (the outgoing filter or the incoming one) is not covered by the other.
 */
async function heldElsewhere(home: { id: string; urn: string }, holder: { id: string }, direction: 'out' | 'in') {
  const near = await node(home.id, 'near');
  const sibling = await node(home.id, 'sibling');
  await (direction === 'out' ? edge('held-edge', holder.id, near.id, sibling.id) : edge('held-edge', holder.id, sibling.id, near.id));
  return `hrn:node:${home.urn}:near`;
}
const read = (auth: AuthContext, urn: string) => createTestableMcpServer(auth).callToolText('amalit_get_node', { urn });

beforeEach(async () => {
  await cleanDb(db);
  [reader, owner] = await Promise.all(['reader', 'owner'].map(async (h) => (await db.user.create({ data: { id: generateId(), handle: `c82-${h}-${sfx()}`, roles: ['READER'] } })).id));
  appId = (await db.app.create({ data: { id: generateId(), name: 'c82app', urn: `c82app-${sfx()}:app`, ownerUserId: owner } })).id;
});

describe.each(['out', 'in'] as const)('%s edge: (a) a user reaching the holder memory by a direct share only', (direction) => {
  it('shows an edge held in a shared memory between two nodes of the reader\'s own memory; hides it once the share is gone', async () => {
    const home = await memory('home', { class: 'personal', userId: reader, ownerUserId: reader });
    const holder = await memory('holder', { class: 'personal', userId: owner, ownerUserId: owner });
    const urn = await heldElsewhere(home, holder, direction);
    const auth: AuthContext = { workerCredential: null, userId: reader, roles: ['READER'], clientId: `user:${reader}`, signInCredential: true };
    expect(await read(auth, urn)).not.toContain('held-edge');
    await db.memoryShare.create({ data: { memoryId: holder.id, granteeId: reader, grantorId: owner, role: 'reader' } });
    const shown = await read(auth, urn);
    expect(shown).toContain('held-edge');
    await db.memoryShare.deleteMany({ where: { memoryId: holder.id, granteeId: reader } });
    expect(await read(auth, urn)).not.toContain('held-edge');
  });
});

describe.each(['out', 'in'] as const)('%s edge: (b) an App key reaching the holder memory through its App', (direction) => {
  it('shows an edge held in one of the App\'s memories between two nodes of another of them; hides it when the holder is another App\'s', async () => {
    const mine = (slug: string) => memory(slug, { class: 'app', appId, organizationId: null, ownerUserId: owner });
    const home = await mine('home');
    const holder = await mine('holder');
    const urn = await heldElsewhere(home, holder, direction);
    const key: AuthContext = { workerCredential: null, appId, roles: [], clientId: `app:${appId}` };
    expect(await read(key, urn)).toContain('held-edge');
    const otherApp = (await db.app.create({ data: { id: generateId(), name: 'c82other', urn: `c82other-${sfx()}:app`, ownerUserId: owner } })).id;
    const foreign = await memory('foreign', { class: 'app', appId: otherApp, ownerUserId: owner });
    await db.edge.updateMany({ data: { memoryId: foreign.id }, where: { memoryId: holder.id } });
    expect(await read(key, urn)).not.toContain('held-edge');
  });
});
