/**
 * #6994 (cor:api:260:01) — two node writes that answered INTERNAL_SERVER_ERROR answer typed refusals: a move of a node to
 * its own address that loses a hard delete (cor:api:190:02, CONFLICT), and `createNode` with an `id` already taken
 * (CONFLICT, Proposed: no spec names the code). The second discloses nothing about the node holding the id.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, createDbNode } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { countRateInMemory } from '../../modules/auth/test/rateMemoryCounting.js';

countRateInMemory(); // #9614: the write's rate charge takes no transaction, as on a running server

const M = resolvers.Mutation as any;
let userId: string;
let mine: { id: string; urn: string };
let theirs: { id: string; urn: string };
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: [] });
const nodeUrn = (memory: { urn: string }, loc: string) => `hrn:node:${memory.urn.replace(/^(?:ama|hrn):mem:/, '')}:${loc}`;
const refusal = async (p: Promise<unknown>) => {
  const e: any = await p.then(() => { throw new Error('expected a refusal'); }, (err) => err);
  return { message: e.message as string, extensions: e.extensions };
};

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { githubId: 6994, githubUsername: 'w6994', roles: [] } })).id;
  const a = await createDbOrgAndGraph(db, { orgName: 'mine6994', graphName: 'mine' });
  await db.orgMember.create({ data: { organizationId: a.org.id, userId, role: 'ADMIN' } });
  mine = a.graph;
  // The caller belongs to nothing of this organization, so its memory is unreadable to them.
  theirs = (await createDbOrgAndGraph(db, { orgName: 'theirs6994', graphName: 'sealed' })).graph;
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => cleanDb(db));

/** Hard-delete `id` on another connection just before the move transaction's last read of the moved row. */
function deleteBeforeRefetch(id: string) {
  const original = (db.$transaction as any).bind(db);
  const hook = { fired: false };
  vi.spyOn(db, '$transaction').mockImplementation(((work: any, options: any) => original((tx: any) => work(new Proxy(tx, {
    get(target, key: string) {
      const value = target[key];
      if (key !== 'node') return typeof value === 'function' ? value.bind(target) : value;
      return new Proxy(value, { get(model, op: string) {
        const fn = model[op];
        if (typeof fn !== 'function') return fn;
        return async (args: any) => {
          if (!hook.fired && (op === 'findUniqueOrThrow' || op === 'findUnique') && args?.include?.outgoingEdges) {
            hook.fired = true;
            vi.mocked(db.$transaction).mockRestore();
            await db.node.delete({ where: { id } });
          }
          return fn.call(model, args);
        };
      } });
    },
  })), options)) as any);
  return hook;
}

describe('a move to the node\'s own address that loses a hard delete', () => {
  it('moveNode answers CONFLICT', async () => {
    const node = await createDbNode(db, { memoryId: mine.id, loc: 'a' });
    const hook = deleteBeforeRefetch(node.id);
    const got = await refusal(M.moveNode(null, { sourceRef: node.id, targetUrn: nodeUrn(mine, 'a') }, ctx()));
    expect(hook.fired).toBe(true);
    expect(got.extensions).toMatchObject({ code: 'CONFLICT', nodeId: node.id });
  });

  it('amalit_move_node answers [conflict] with isError', async () => {
    const node = await createDbNode(db, { memoryId: mine.id, loc: 'a' });
    const hook = deleteBeforeRefetch(node.id);
    const server: any = createTestableMcpServer({ workerCredential: null, userId, roles: [], clientId: `user:${userId}` });
    const result = await server.callTool('amalit_move_node', { urn: nodeUrn(mine, 'a'), targetUrn: nodeUrn(mine, 'a') });
    expect(hook.fired).toBe(true);
    expect(result).toEqual({ isError: true, content: [{ type: 'text', text: '[conflict] The node was moved concurrently; re-read it and retry.' }] });
  });

  it('a node already gone before the move reads it keeps the not-found answer', async () => {
    const node = await createDbNode(db, { memoryId: mine.id, loc: 'a' });
    await db.node.delete({ where: { id: node.id } });
    const got = await refusal(M.moveNode(null, { sourceRef: node.id, targetUrn: nodeUrn(mine, 'a') }, ctx()));
    expect(got.extensions.code).toBe('NODE_NOT_FOUND');
  });
});

describe('createNode with an id that is already taken', () => {
  const create = (id: string, loc: string) => M.createNode(null, { input: { id, memoryRef: mine.id, loc, name: loc, nodeType: 'info' } }, ctx());

  it('answers the same CONFLICT whether or not the caller can read the holder, naming only the id sent', async () => {
    const readable = await createDbNode(db, { memoryId: mine.id, loc: 'held-here' });
    const sealed = await createDbNode(db, { memoryId: theirs.id, loc: 'secret-loc', name: 'Secret name' });
    for (const holder of [readable, sealed]) {
      expect(await refusal(create(holder.id, 'other'))).toEqual({
        message: `A node with id "${holder.id}" already exists. Send another id, or omit it.`,
        extensions: { code: 'CONFLICT' },
      });
    }
    expect(await db.node.count({ where: { memoryId: mine.id, loc: 'other' } })).toBe(0);
  });

  it('answers it too when the create would revive a soft-deleted node at that loc', async () => {
    const tombstone = await createDbNode(db, { memoryId: mine.id, loc: 'gone' });
    await db.node.update({ where: { id: tombstone.id }, data: { deletedAt: new Date() } });
    const sealed = await createDbNode(db, { memoryId: theirs.id, loc: 'secret-loc' });
    expect((await refusal(create(sealed.id, 'gone'))).extensions).toEqual({ code: 'CONFLICT' });
    expect((await db.node.findUniqueOrThrow({ where: { id: tombstone.id } })).deletedAt).not.toBeNull();
  });

  it('a free id still creates the node under it', async () => {
    const id = generateId();
    await expect(create(id, 'fresh')).resolves.toMatchObject({ id });
  });
});
