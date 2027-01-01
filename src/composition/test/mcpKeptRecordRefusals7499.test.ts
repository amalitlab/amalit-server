/**
 * #7499 PR 4: the three question refusals of `amalit_delete_node` and `amalit_move_node`, as a caller reads them.
 *
 * Before PR 4 the two tools asked `platform`'s question helpers by name, each with its own words: "Deleting this node"
 * (a delete that would remove a question or a log), "Renaming this node" (a same-address move that re-derives a
 * question's name) and "Overwriting this node" (a move whose `overwrite: true` would evict one). PR 4 moves the tools
 * into `core`, where they ask `core`'s slot `ownedNodeFamilies` (`keptRecords`) instead, with the operation's name, and
 * `platform` words the refusal. This file was written first, on `main`, and holds the whole answer of each refusal,
 * so a move that changes a word, a code, or which refusal comes first fails here. The delete answers its refusal as a
 * result; the two move refusals leave the tool as thrown errors (see {@link thrownBy}), as they did before.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';

let admin: { id: string };
let writer: { id: string };
let decider: { id: string };
let memory: { id: string; urn: string };

const as = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const adminAuth = (): AuthContext => ({ workerCredential: null, userId: admin.id, roles: [], clientId: `user:${admin.id}` });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

/** The refusal for an operation that would delete, move or merge a question or a log, as `platform` words it. */
const contained = (words: string) =>
  `${words} is refused: it would delete, move or merge a question or a question log. ` +
  'Questions are never deleted or moved; a question is withdrawn through its own operation.';

/** A question log at `loc` and one question in it, both written by their own doors. */
async function logWithQuestion(loc = 'questions') {
  const log = await M.createQuestionLog(null, { memoryRef: memory.id, loc, defaultDeciders: [decider.id] }, as(admin.id));
  const question = await M.askQuestion(null, {
    logRef: log.row.id, input: { title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } },
  }, as(writer.id));
  return { log: log.row as { id: string; loc: string }, question: question.row as { id: string; loc: string; name: string } };
}

const nodeUrn = (loc: string) => `${memory.urn}:${loc}`;

/**
 * The two move refusals are thrown inside the move's transaction and leave the handler as they are (its catch names
 * neither), so the tool call rejects with the refusal itself: the request layer answers it as it answers any thrown
 * GraphQL error. Compared whole, message and extensions.
 */
const thrownBy = async (call: Promise<unknown>): Promise<GraphQLError> => {
  try { await call; } catch (e) { if (e instanceof GraphQLError) return e; throw e; }
  throw new Error('expected the call to be refused');
};

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Kept Records Org', urn: 'kept-records.example' } });
  admin = await db.user.create({ data: { githubId: 749901, githubUsername: 'kr-admin', handle: 'kr-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 749902, githubUsername: 'kr-writer', handle: 'kr-writer', roles: [] } });
  decider = await db.user.create({ data: { githubId: 749903, githubUsername: 'kr-decider', handle: 'kr-decider', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: decider.id, role: 'CONTRIBUTOR' },
  ] });
  memory = await M.createMemory(null, { orgRef: org.id, name: 'kept-records' }, as(admin.id));
});

describe('#7499 PR 4: the question refusals of the MCP delete and move, word for word', () => {
  it('amalit_delete_node: a question, soft or hard, is refused as a delete, and stays', async () => {
    const { question } = await logWithQuestion();
    const srv = createTestableMcpServer(adminAuth());
    for (const hard of [false, true]) {
      const result = await srv.callTool('amalit_delete_node', { urn: nodeUrn(question.loc), hard });
      expect(result).toEqual({
        isError: true,
        content: [{ type: 'text', text: `[question_contained] ${contained('Deleting this node')}` }],
      });
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: question.id } })).deletedAt).toBeNull();
  });

  it('amalit_delete_node: a subtree that holds a question is refused as a delete, and nothing is removed', async () => {
    const { log } = await logWithQuestion();
    const srv = createTestableMcpServer(adminAuth());
    const result = await srv.callTool('amalit_delete_node', { urn: nodeUrn(log.loc), recursive: true });
    expect(result).toEqual({
      isError: true,
      content: [{ type: 'text', text: `[question_contained] ${contained('Deleting this node')}` }],
    });
    expect(await db.node.count({ where: { memoryId: memory.id, deletedAt: { not: null } } })).toBe(0);
  });

  it('amalit_move_node: a same-address rename of a question is refused as a rename, and its name stays', async () => {
    const { question } = await logWithQuestion();
    expect(question.name).not.toBe(question.loc.split(':').pop());
    const srv = createTestableMcpServer(adminAuth());
    const e = await thrownBy(srv.callTool('amalit_move_node', {
      urn: nodeUrn(question.loc), targetUrn: nodeUrn(question.loc), renameToLeaf: true,
    }));
    expect({ message: e.message, extensions: e.extensions }).toEqual({
      message: contained('Renaming this node'),
      extensions: { code: 'QUESTION_CONTAINED', questionLocs: [question.loc] },
    });
    expect((await db.node.findUniqueOrThrow({ where: { id: question.id } })).name).toBe(question.name);
  });

  it('amalit_move_node: overwrite onto a question log is refused as an overwrite, and nothing moves', async () => {
    const { log } = await logWithQuestion();
    const mover = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'mover', name: 'mover' } });
    const srv = createTestableMcpServer(adminAuth());
    const e = await thrownBy(srv.callTool('amalit_move_node', {
      urn: nodeUrn('mover'), targetUrn: nodeUrn(log.loc), overwrite: true,
    }));
    expect({ message: e.message, extensions: e.extensions }).toEqual({
      message: contained('Overwriting this node'),
      // The check runs after the occupant was evicted, inside the same transaction, so it names the occupant at the
      // loc the eviction re-stamped it to; the refusal rolls the eviction back (below).
      extensions: { code: 'QUESTION_CONTAINED', questionLocs: [`${log.loc}__deleted-${log.id}`] },
    });
    expect((await db.node.findUniqueOrThrow({ where: { id: mover.id } })).loc).toBe('mover');
    const kept = await db.node.findUniqueOrThrow({ where: { id: log.id } });
    expect({ loc: kept.loc, deletedAt: kept.deletedAt }).toEqual({ loc: log.loc, deletedAt: null });
  });
});
