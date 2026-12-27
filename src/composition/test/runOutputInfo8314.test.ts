/**
 * amalit-server#8314 (slice b of #909; cor:dmo:020:04): a headless run's output and the nodes a run creates are `info`, the
 * work product of the run, and stay literal: an include-shaped string in either is text, never spliced. The stamp that keeps
 * them literal is `data.appRunId` (no new node type); a plain `info` node still resolves includes.
 * Existing `record` rows are left as they are (QYY = leave).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../shared/test/helpers.js';
import { activeMemoryWriteGrant } from '../../modules/platform/test/appGrants5404.js';
import { generateId } from '../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { appRunMutations } from '../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { mintAppRun } from '../../modules/platform/jobs/appRuns.js';
import { makeProdRunDeps, runContext } from '../../modules/platform/jobs/appRunDeps.js';
import { amalitCreateNode, amalitUpdateNode } from '../../modules/platform/lib/runner/tools/nodeTools.js';
import { isIncludeLiteralNode } from '../../modules/core/lib/includes/spliceIncludes.js';
import { ensureChannelWithRoot } from '../../modules/platform/lib/channels.js';
import { censusRawChatVectors } from '../../modules/platform/jobs/purgeRawChatVectors.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const NODE_Q = `query($ref: ID!, $raw: Boolean) { node(ref: $ref, raw: $raw) { nodeType content data } }`;
const INCLUDE_SHAPED = 'quoted {{> b}} and {{> hrn:node:plain.test:flow:b}}';

async function world() {
  const user = await db.user.create({ data: { handle: 'ro-owner' } });
  const org = await db.organization.create({ data: { name: 'Ro', urn: 'plain.test' } });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'ADMIN' } });
  const app = await db.app.create({ data: { name: 'Ro', urn: 'plain.test:app', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
  const agent = await db.agent.create({ data: { name: 'Ro agent', urn: 'plain.test:agent', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'Test boot prompt.');
  const memory = await db.memory.create({ data: { name: 'Flow', urn: 'plain.test:flow', class: 'knowledge', organizationId: org.id } });
  // The run writes where the App holds a signed memory.write grant (#5404), as the Agent's read-write item reaches it.
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: memory.id, role: 'read-write' } });
  const grantor = await createDbRunConsentPrincipal(db, org.id, app.id);
  await db.orgMember.update({ where: { organizationId_userId: { organizationId: org.id, userId: grantor.userId } }, data: { role: 'ADMIN' } });
  await activeMemoryWriteGrant(app.id, memory.id, { issuerUserId: grantor.userId });
  await db.node.create({ data: { memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, content: 'approved' } });
  await db.node.create({ data: { memoryId: memory.id, loc: 'b', name: 'b', content: 'B-BODY' } });
  const ctx = { workerCredential: null, db, userId: user.id, roles: [] } as Context;
  const schedule = await appRunMutations.createAgentSchedule({}, { input: { appRef: app.id, name: 'Ro', cron: '* * * * *', entryNodeUrn: 'hrn:node:plain.test:flow:entry', runAsSelf: true } }, ctx);
  const run = await mintAppRun(db, { appId: app.id, owner: { organizationId: org.id }, agentId: agent.id, userId: user.id, triggerKind: 'SCHEDULE', triggerId: schedule.id, entryNodeUrn: schedule.entryNodeUrn });
  return { ctx, run, memory };
}
const read = async (ctx: Context, loc: string, raw = false) => {
  const res = await server.executeOperation({ query: NODE_Q, variables: { ref: `hrn:node:plain.test:flow:${loc}`, raw } }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return (res.body.singleResult.data as { node: { nodeType: string; content: string; data: Record<string, unknown> } | null }).node;
};

beforeEach(async () => { await cleanDb(db); });

describe('the literal stamp', () => {
  it('a node is literal by its type or by a run\'s stamp, and by nothing else', () => {
    expect(isIncludeLiteralNode({ nodeType: 'record' })).toBe(true);
    expect(isIncludeLiteralNode({ nodeType: 'chat-message' })).toBe(true);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: { appRunId: 'run1' } })).toBe(true);
    expect(isIncludeLiteralNode({ nodeType: 'info' })).toBe(false);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: {} })).toBe(false);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: { appRunId: '' } })).toBe(false);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: { appRunId: 7 } })).toBe(false);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: [{ appRunId: 'run1' }] })).toBe(false);
    expect(isIncludeLiteralNode({ nodeType: 'info', data: null })).toBe(false);
  });
});

describe('headless run output', () => {
  it('is written as info, stamped with the run, and an include-shaped string in it is text', async () => {
    const w = await world();
    const deps = makeProdRunDeps(db);
    const id = await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', INCLUDE_SHAPED);
    expect(id).toBeTruthy();
    const row = await db.node.findUniqueOrThrow({ where: { id: id! } });
    expect(row.nodeType).toBe('info');
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    const served = await read(w.ctx, row.loc);
    expect(served?.nodeType).toBe('info');
    expect(served?.content).toBe(INCLUDE_SHAPED); // not "quoted B-BODY and B-BODY"
    expect(served?.content).not.toContain('B-BODY');
  });

  it('control: an ordinary info node with the same text still resolves its includes', async () => {
    const w = await world();
    await db.node.create({ data: { memoryId: w.memory.id, loc: 'plain', name: 'plain', nodeType: 'info', content: INCLUDE_SHAPED } });
    expect((await read(w.ctx, 'plain'))?.content).toContain('B-BODY');
  });

  it('a run writing onto an EXISTING plain info node (writeTo) makes that node the run\'s output: info, stamped, literal', async () => {
    const w = await world();
    const deps = makeProdRunDeps(db);
    await db.node.create({ data: { memoryId: w.memory.id, loc: 'out:existing', name: 'existing', nodeType: 'info', content: 'was {{> b}}' } });
    expect((await read(w.ctx, 'out:existing'))?.content).toContain('B-BODY'); // a template before the run writes it
    await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: 'hrn:node:plain.test:flow:out:existing' } } } });
    const id = await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'now {{> b}}');
    const row = await db.node.findUniqueOrThrow({ where: { id: id! } });
    expect(row.loc).toBe('out:existing');
    expect(row.nodeType).toBe('info');
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    expect((await read(w.ctx, 'out:existing'))?.content).toBe('now {{> b}}');
  });

  it('a run writing onto an existing legacy RECORD target keeps it a record (existing rows stay), stamped, and literal', async () => {
    const w = await world();
    const deps = makeProdRunDeps(db);
    await db.node.create({ data: { memoryId: w.memory.id, loc: 'out:legacy', name: 'legacy', nodeType: 'record', content: 'old' } });
    await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: 'hrn:node:plain.test:flow:out:legacy' } } } });
    const id = await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'now {{> b}}');
    const row = await db.node.findUniqueOrThrow({ where: { id: id! } });
    expect(row.loc).toBe('out:legacy');
    expect(row.nodeType).toBe('record');
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    expect((await read(w.ctx, 'out:legacy'))?.content).toBe('now {{> b}}');
  });

  it('a later write of the same target by a run keeps the stamp (the new run\'s)', async () => {
    const w = await world();
    const deps = makeProdRunDeps(db);
    await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: 'hrn:node:plain.test:flow:out:latest' } } } });
    await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'first {{> b}}');
    const id = await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'second {{> b}}');
    const row = await db.node.findUniqueOrThrow({ where: { id: id! } });
    expect(row.loc).toBe('out:latest');
    expect(row.nodeType).toBe('info');
    expect((await read(w.ctx, 'out:latest'))?.content).toBe('second {{> b}}');
  });
});

describe('a node a run creates', () => {
  const toolCtx = (w: Awaited<ReturnType<typeof world>>) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });

  it('is info by default, stamped with the run, and an include-shaped string in it is text', async () => {
    const w = await world();
    const out = await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made', name: 'made', content: INCLUDE_SHAPED }) as { created: boolean };
    expect(out.created).toBe(true);
    const row = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'made', memoryId: w.memory.id } } });
    expect(row.nodeType).toBe('info');
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    expect((await read(w.ctx, 'made'))?.content).toBe(INCLUDE_SHAPED);
  });

  it('keeps the model\'s own data, and the model cannot name another run in the stamp', async () => {
    const w = await world();
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made2', name: 'made2', content: INCLUDE_SHAPED, data: { topic: 'x', appRunId: 'someone-else' } });
    const row = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'made2', memoryId: w.memory.id } } });
    expect(row.data).toEqual({ topic: 'x', appRunId: w.run.id });
  });

  it.each([['a string', 'x {{> b}}'], ['an array', [{ appRunId: 'r' }]], ['a number', 7], ['a boolean', true]])(
    'data that is %s is refused and nothing is written (never stored unstamped, where its body would be a template)', async (_n, data) => {
      const w = await world();
      await expect(amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:baddata', name: 'baddata', content: INCLUDE_SHAPED, data })).rejects.toThrow(/"data" must be a plain object/);
      expect(await db.node.count({ where: { memoryId: w.memory.id, loc: 'baddata' } })).toBe(0);
    });

  it('data: null is no data, as an absent one is: the node is still stamped and literal', async () => {
    const w = await world();
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:nulldata', name: 'nulldata', content: INCLUDE_SHAPED, data: null });
    const row = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'nulldata', memoryId: w.memory.id } } });
    expect(row.data).toEqual({ appRunId: w.run.id });
    expect((await read(w.ctx, 'nulldata'))?.content).toBe(INCLUDE_SHAPED);
  });

  it.each([['an empty string', ''], ['a number', 7], ['an object', { x: 1 }]])('an update that sets the stamp key to %s leaves the run\'s id there', async (_n, v) => {
    const w = await world();
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made4', name: 'made4', content: 'v1' });
    await amalitUpdateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made4', content: INCLUDE_SHAPED, data: { appRunId: v } });
    const row = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'made4', memoryId: w.memory.id } } });
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    expect((await read(w.ctx, 'made4'))?.content).toBe(INCLUDE_SHAPED);
  });

  it('a patch of the node\'s data by a later update does not remove the stamp', async () => {
    const w = await world();
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made3', name: 'made3', content: 'v1' });
    await amalitUpdateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:made3', content: INCLUDE_SHAPED, data: { appRunId: null, note: 'n' } });
    const row = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'made3', memoryId: w.memory.id } } });
    expect((row.data as Record<string, unknown>).appRunId).toBe(w.run.id);
    expect((await read(w.ctx, 'made3'))?.content).toBe(INCLUDE_SHAPED);
  });

  it('the default type changes what seq means outside a Channel: info accepts an explicit seq, an explicit record refuses it', async () => {
    const w = await world();
    const made = await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:seqinfo', name: 'seqinfo', content: 'x', seq: 3 }) as { created: boolean };
    expect(made.created).toBe(true);
    expect((await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'seqinfo', memoryId: w.memory.id } } })).seq).toBe(3);
    await expect(amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:seqrec', name: 'seqrec', content: 'x', seq: 3, nodeType: 'record' })).rejects.toThrow(/SEQ_PROTECTED|protected/i);
  });

  it('the model may still choose another type, and then that type decides', async () => {
    const w = await world();
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:rec', name: 'rec', content: 'x', nodeType: 'record' });
    expect((await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'rec', memoryId: w.memory.id } } })).nodeType).toBe('record');
  });
});

// #9013 item 2 and #9016 item 3 (the Channel part): one pin. A run's `amalit_create_node` cannot append to a Channel, whatever the
// type: the Channel's addresses are its own operations' (LOC_PROTECTED), so the `info` default of #8314 reaches no Channel and
// changes nothing there. (The tool text's advice to pass `nodeType record` for a Channel is not how a message is posted; see
// the issue filed with this pin.)
describe('a run appending a chat message to a Channel (#9013, #9016)', () => {
  const toolCtx = (w: Awaited<ReturnType<typeof world>>) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });
  const codeOf = (e: unknown) => (e as { code?: string; extensions?: { code?: string } }).code ?? (e as { extensions?: { code?: string } }).extensions?.code;

  it.each([['the info default', undefined], ['an explicit record', 'record'], ['an explicit chat-message', 'chat-message']])(
    'amalit_create_node with %s in a Channel is refused LOC_PROTECTED, with or without a seq, and writes nothing', async (_label, nodeType) => {
      const w = await world();
      await ensureChannelWithRoot(db, { memoryId: w.memory.id, loc: 'chats:ops', name: 'ops', createdBy: null } as never);
      const before = await db.node.count({ where: { memoryId: w.memory.id } });
      for (const [i, extra] of [[1, { seq: 1 }], [2, {}]] as const) {
        const err = await amalitCreateNode.execute(toolCtx(w), {
          urn: `hrn:node:plain.test:flow:chats:ops:messages:00${i}-r`, name: `00${i}`, content: 'hello', ...(nodeType ? { nodeType } : {}), ...extra,
        }).then(() => null, (e: unknown) => e);
        expect(err, `${i}`).not.toBeNull();
        expect(codeOf(err) ?? (err as Error).message).toMatch(/LOC_PROTECTED/);
      }
      expect(await db.node.count({ where: { memoryId: w.memory.id } })).toBe(before);
      expect(await db.node.count({ where: { memoryId: w.memory.id, loc: { startsWith: 'chats:ops:messages:' } } })).toBe(0);
    });
});

// #9016 item 4: the raw-chat-vector census (purgeRawChatVectors.ts; `CENSUS_EXCLUDED_TYPES` holds `record`) counts nodes that carry
// a vector. Run output goes to `runs:<id>` or an author-chosen `writeTo`, not to a raw turn loc (`:messages:<atom>`), so a run's
// `info` output moves no figure even once it is embedded. Run here against the test database, a copy: every row the run wrote gets a
// vector, and the census is compared whole. The control embeds an `info` row at a turn loc, which the census does count.
const DIM = 768;
const unit = `[${Array.from({ length: DIM }, (_, i) => (i === 0 ? 1 : 0)).join(',')}]`;
async function embed(nodeId: string, memoryId: string) {
  await db.$executeRawUnsafe(
    `INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
     VALUES ($1, $2, $3, 'chunk', 'test', 'stub', ${DIM}, 0, 0, 10, 'x', '${unit}'::vector, now())`, generateId(), nodeId, memoryId);
}

describe('the raw-chat census does not move for a run\'s output (#9016)', () => {
  const toolCtx = (w: Awaited<ReturnType<typeof world>>) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });

  it('headless output (default loc and writeTo) and an in-run create, all embedded, leave every figure as it was', async () => {
    const w = await world();
    const deps = makeProdRunDeps(db);
    const before = await censusRawChatVectors(db);
    await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'first result');
    await db.node.update({ where: { loc_memoryId: { loc: 'entry', memoryId: w.memory.id } }, data: { data: { output: { writeTo: 'hrn:node:plain.test:flow:out:latest' } } } });
    await deps.writeOutput(w.run, 'hrn:node:plain.test:flow:entry', 'second result');
    await amalitCreateNode.execute(toolCtx(w), { urn: 'hrn:node:plain.test:flow:runs:made', name: 'made', content: 'x' });
    const written = await db.node.findMany({ where: { memoryId: w.memory.id, nodeType: 'info', data: { path: ['appRunId'], equals: w.run.id } }, select: { id: true, loc: true } });
    expect(written.length).toBeGreaterThanOrEqual(3);
    expect(written.some((n) => n.loc.includes(':messages:'))).toBe(false);
    for (const n of written) await embed(n.id, w.memory.id);
    expect(await censusRawChatVectors(db)).toEqual(before);
  });

  it('control: an embedded info row at a raw turn loc does move the census, so the comparison can see a change', async () => {
    const w = await world();
    const before = await censusRawChatVectors(db);
    const row = await db.node.create({ data: { memoryId: w.memory.id, loc: 'x:messages:t1', name: 't1', nodeType: 'info', content: 'turn' } });
    await embed(row.id, w.memory.id);
    expect(await censusRawChatVectors(db)).not.toEqual(before);
  });
});
