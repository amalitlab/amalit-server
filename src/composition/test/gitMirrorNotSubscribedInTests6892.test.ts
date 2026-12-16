/**
 * #6892 (#6153, slice 28): in a test, a node write reaches no Git mirror, and no path mock is what keeps it away.
 *
 * `writeNodeToGit` has one caller, the mirror's handler of the node-written event
 * (`tools/gh/integrations/github/nodeWrittenSubscriber.ts`). A server registers that handler when it starts, outside
 * tests only (`createServer`, `process.env.NODE_ENV !== 'test'`), and no test setup file registers it. So a test's
 * node write is announced to the handlers the test itself registered and to nothing else. A sample of 50 test files
 * run without their `vi.mock` of the mirror showed the same from outside: none entered the mirror or started `git`
 * (hadron-server#6892, the comment with the sample's results).
 *
 * This file holds that fact, because the removal of those mocks (#6893) stands on it. If the condition in
 * `createServer` goes, or a setup file starts the subscriber, every test that writes a node would run the mirror's
 * database reads, and a test whose memory names a repository would start `git`. These tests fail then.
 *
 * HOW IT LOOKS. The event's register of local handlers has no reader, and this file replaces no module with
 * `vi.mock`. It announces a node id nobody else knows and watches the database client: the mirror's handler begins by
 * reading the announced node (`loadNodeForGit`), before its first `await`. Handlers are started in the order they were
 * registered, each in its own turn of the event loop, so by the time a handler this file registered LAST has run, a
 * mirror handler would have made that read. The last test is the control: with the subscriber started, the read is
 * seen. If the handler ever stops beginning with that read, the control fails and says the probe needs another sign.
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

/** Register a handler after every other one; the promise settles with the event when that handler has run. */
function lastHandler(): Promise<NodeWrittenEvent> {
  return new Promise((resolve) => {
    registerNodeWrittenLocalHandler('pin-6892', async (evt) => { resolve(evt); });
  });
}

/** Announce a node nobody else knows; say whether a mirror handler read it. */
async function mirrorReadsAnAnnouncedNode(memoryId: string = generateId()): Promise<boolean> {
  const nodeId = generateId();
  const reads = vi.spyOn(db.node, 'findUnique');
  try {
    const dispatched = lastHandler();
    await publishNodeWritten({ nodeId, memoryId, ownerRepo: '' });
    expect((await dispatched).nodeId).toBe(nodeId);
    return reads.mock.calls.some(([args]) => (args as { where?: { id?: unknown } } | undefined)?.where?.id === nodeId);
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

  it('a node write in a memory that names a repository is announced, and no mirror answers', async () => {
    await cleanDb(db);
    const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'pin-6892-org', graphName: 'pin-6892-mem' });
    // With the mirror subscribed, a write to this memory would go on to start `git`.
    await db.memory.update({ where: { id: graph.id }, data: { source: 'github.com/pin-6892-org/pin-6892-mem' } });
    const user = await db.user.create({ data: { githubId: 6892, githubUsername: 'pin-6892-owner', roles: ['ADMIN'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });

    const announced = lastHandler();
    const node = await M.createNode(
      null,
      { input: { memoryRef: graph.id, loc: 'pin-6892', name: 'pin', nodeType: 'info' } },
      { db, userId: user.id, roles: ['ADMIN'] } as Context,
    );
    // The write publishes the event and it is dispatched in this process: the absence of the mirror is not an
    // absence of events.
    expect(await announced).toMatchObject({ nodeId: node.id, memoryId: graph.id });

    expect(await mirrorReadsAnAnnouncedNode(graph.id)).toBe(false);
  });

  it('control: with the subscriber started, the mirror reads the announced node', async () => {
    const unsubscribe = await startGitMirrorSubscriber(db);
    try {
      expect(await mirrorReadsAnAnnouncedNode()).toBe(true);
    } finally {
      await unsubscribe?.();
    }
  });
});
