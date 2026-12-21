/**
 * #6892 (#6153, slice 28): in a test, a node write reaches no Git mirror, and no path mock is what keeps it away.
 *
 * `writeNodeToGit` has one caller, the mirror's handler of the node-written event
 * (`tools/gh/integrations/github/nodeWrittenSubscriber.ts`). A server registers that handler when it starts, outside
 * tests only (`createServer`, `process.env.NODE_ENV !== 'test'`), and no test setup file registers it. So a test's
 * node write is announced to the handlers the test itself registered and to nothing else. A sample of 50 test files
 * run without their `vi.mock` of the mirror showed the same from outside: none entered the mirror or started `git`
 * (amalit-server#6892, the comment with the sample's results).
 *
 * This file holds that fact, because the removal of those mocks (#6893) stands on it. If the condition in
 * `createServer` goes, or a setup file starts the subscriber, every test that writes a node would run the mirror's
 * database reads, and a test whose memory names a repository would start `git`. These tests fail then.
 *
 * HOW IT LOOKS. The event's register of local handlers has no reader, and this file replaces no module with
 * `vi.mock`. It watches the database client for the mirror's own read: the mirror begins by reading the announced
 * node WITH its outgoing edges and their targets (`loadNodeForGit`), before its first `await`. Handlers are started in
 * the order they were registered, each in its own turn of the event loop, so by the time a handler this file
 * registered LAST has run, a mirror handler would have made that read. Two things are watched that way. The first is
 * a node id nobody else knows, announced by this file: is any mirror handler registered? The second is a node the real
 * `createNode` resolver wrote: did the write reach the mirror, through a registered handler or by a direct path that
 * reads the node at the latest in the one turn of the event loop that follows the last handler? Two direct paths are
 * not covered. One that first waits on I/O or a timer could read later. One that calls `writeNodeToGit` with a node
 * it already holds reads nothing, so this file would not see it. The last test is the control of the sign itself:
 * with the subscriber started, the read is seen. If the mirror ever stops beginning with that read, the control fails
 * and says the probe needs another sign.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb, createDbOrgAndGraph } from '../../shared/test/helpers.js';
import {
  clearNodeWrittenLocalHandlers,
  publishNodeWritten,
  registerNodeWrittenLocalHandler,
  type NodeWrittenEvent,
} from '../../modules/core/lib/events/nodeWritten.js';
import { startGitMirrorSubscriber } from '../../tools/gh/integrations/github/nodeWrittenSubscriber.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createServerOnCleanDb } from './startServerFixture.js';

const M = resolvers.Mutation as unknown as Record<string, (parent: unknown, args: unknown, ctx: Context) => Promise<{ id: string }>>;

/**
 * Register a handler after every other one; the promise settles with the first event of `nodeId` that handler sees
 * (any event when no id is given). Each registration has a name of its own: the register is a Map by name, and a
 * second registration under one name would keep the first one's place in the order.
 */
function lastHandler(nodeId?: string): Promise<NodeWrittenEvent> {
  return new Promise((resolve) => {
    registerNodeWrittenLocalHandler(`pin-6892-${generateId()}`, async (evt) => {
      if (nodeId === undefined || evt.nodeId === nodeId) resolve(evt);
    });
  });
}

type FindUniqueArgs = { where?: { id?: unknown }; include?: { outgoingEdges?: { include?: { target?: unknown } } } } | undefined;

/** The mirror's own read of a node (`loadNodeForGit`): by id, with the outgoing edges and their targets. */
function isMirrorReadOf(nodeId: string, args: unknown): boolean {
  const a = args as FindUniqueArgs;
  return a?.where?.id === nodeId && a?.include?.outgoingEdges?.include?.target === true;
}

/** Announce a node nobody else knows; say whether a mirror handler read it. */
async function mirrorReadsAnAnnouncedNode(memoryId: string = generateId()): Promise<boolean> {
  const nodeId = generateId();
  const reads = vi.spyOn(db.node, 'findUnique');
  try {
    const dispatched = lastHandler(nodeId);
    await publishNodeWritten({ nodeId, memoryId, ownerRepo: '' });
    expect((await dispatched).nodeId).toBe(nodeId);
    return reads.mock.calls.some(([args]) => isMirrorReadOf(nodeId, args));
  } finally {
    reads.mockRestore();
  }
}

afterEach(() => {
  clearNodeWrittenLocalHandlers();
});

describe('#6892: a test registers no Git mirror subscriber', () => {
  it('the test setup and the composed resolver map register none', async () => {
    // The resolver map is imported above, so everything it loads has been evaluated by now.
    expect(M.createNode).toBeTypeOf('function');
    expect(await mirrorReadsAnAnnouncedNode()).toBe(false);
  });

  it('a server built in a test registers none', async () => {
    expect(process.env.NODE_ENV).toBe('test');
    await createServerOnCleanDb();
    expect(await mirrorReadsAnAnnouncedNode()).toBe(false);
  });

  it('a real node write in a memory that names a repository is announced, and nothing reads the node as the mirror does', async () => {
    await cleanDb(db);
    const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'pin-6892-org', graphName: 'pin-6892-mem' });
    // With the mirror subscribed, a write to this memory would go on to start `git`.
    await db.memory.update({ where: { id: graph.id }, data: { source: 'github.com/pin-6892-org/pin-6892-mem' } });
    const user = await db.user.create({ data: { githubId: 6892, githubUsername: 'pin-6892-owner', roles: ['ADMIN'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });

    // Watch from before the write: the spy sees every read the write itself and anything it reaches makes.
    const reads = vi.spyOn(db.node, 'findUnique');
    try {
      const announced = lastHandler();
      const node = await M.createNode(
        null,
        { input: { memoryRef: graph.id, loc: 'pin-6892', name: 'pin', nodeType: 'info' } },
        { db, userId: user.id, roles: ['ADMIN'] } as Context,
      );
      // The write publishes the event and it is dispatched in this process: the absence of the mirror is not an
      // absence of events. Once this last handler has run, a mirror handler would have read the node.
      expect(await announced).toMatchObject({ nodeId: node.id, memoryId: graph.id });
      // One more turn of the event loop, for a mirror reached by a direct path: its read of the node, if it makes one
      // in that turn or earlier, is seen below. Not covered here: a path that first waits on I/O or a timer (it could
      // read later) and one that reads nothing.
      await new Promise((resolve) => setImmediate(resolve));
      expect(reads.mock.calls.filter(([args]) => isMirrorReadOf(node.id, args))).toEqual([]);
    } finally {
      reads.mockRestore();
    }

    // And after a write to such a memory, still no mirror handler is registered.
    expect(await mirrorReadsAnAnnouncedNode(graph.id)).toBe(false);
  });

  it('control: with the subscriber started, the mirror\'s own read of the announced node is seen', async () => {
    const unsubscribe = await startGitMirrorSubscriber(db);
    try {
      expect(await mirrorReadsAnAnnouncedNode()).toBe(true);
    } finally {
      await unsubscribe?.();
    }
  });
});
