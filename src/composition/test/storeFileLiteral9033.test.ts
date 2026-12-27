/**
 * amalit-server#9033 (cor:dmo:150:03, QYZ = A): the `reference` node `amalit_store_file` writes is one a run creates, so its text is
 * literal. The model's filename goes into that text outside code: shaped like an include tag or a data variable, it is only text.
 * The node is stamped `data.appRunId`, as run output is (#8314).
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb, createDbRunConsentPrincipal } from '../../shared/test/helpers.js';
import { activeMemoryWriteGrant } from '../../modules/platform/test/appGrants5404.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { appRunMutations } from '../../modules/platform/api/graphql/schema/resolvers.appRun.js';
import { mintAppRun } from '../../modules/platform/jobs/appRuns.js';
import { runContext } from '../../modules/platform/jobs/appRunDeps.js';
import { amalitStoreFile } from '../../modules/platform/lib/runner/tools/storeTools.js';
import { amalitUpdateNode } from '../../modules/platform/lib/runner/tools/nodeTools.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../mcp/server.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const NODE_Q = `query($ref: ID!) { node(ref: $ref) { name description nodeType content data } }`;
const URN = (loc: string) => `hrn:node:plain.test:flow:${loc}`;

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

type World = Awaited<ReturnType<typeof world>>;
const toolCtx = (w: World) => ({ log: () => {}, db, run: w.run, principal: runContext(db, w.run) });

async function readGraphql(ctx: Context, loc: string) {
  const res = await server.executeOperation({ query: NODE_Q, variables: { ref: URN(loc) } }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return (res.body.singleResult.data as { node: { name: string; description: string | null; nodeType: string; content: string; data: Record<string, unknown> } }).node;
}
async function readMcp(userId: string, loc: string): Promise<string> {
  const instance = createMcpServerInstance({ userId, roles: [], clientId: `user:${userId}` } as unknown as AuthContext as never, () => undefined, null);
  const client = new Client({ name: 't9033', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await instance.connect(remote);
  await client.connect(local);
  try {
    const result = await client.callTool({ name: 'amalit_get_node', arguments: { urn: URN(loc) } }) as { isError?: boolean; content: Array<{ text: string }> };
    const text = result.content.map((c) => c.text).join('\n');
    expect(result.isError ?? false, text).toBe(false);
    return text;
  } finally { await client.close(); await instance.close(); }
}
async function store(w: World, loc: string, filename: string, extra: Record<string, unknown> = {}) {
  const out = await amalitStoreFile.execute(toolCtx(w), { urn: URN(loc), filename, content: 'body', ...extra }) as { stored: boolean };
  expect(out.stored).toBe(true);
  return db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc, memoryId: w.memory.id } } });
}

// The store tool writes its bytes through the real S3 client; this answers every request with an empty 200.
const objectStore = createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(200).end()); });
beforeAll(async () => {
  await new Promise<void>((r) => objectStore.listen(0, '127.0.0.1', r));
  vi.stubEnv('ASSET_STORAGE_ENDPOINT', `http://127.0.0.1:${(objectStore.address() as AddressInfo).port}`);
  vi.stubEnv('ASSET_STORAGE_BUCKET', 'test');
  vi.stubEnv('ASSET_STORAGE_ACCESS_KEY_ID', 'test');
  vi.stubEnv('ASSET_STORAGE_SECRET_ACCESS_KEY', 'test');
});
afterAll(async () => {
  vi.unstubAllEnvs();
  objectStore.closeAllConnections();
  await new Promise((r) => objectStore.close(r));
});
beforeEach(async () => { await cleanDb(db); });

describe('the reference node of a stored file is literal (#9033)', () => {
  it.each([
    ['an include tag the run can read', '{{> b}}.md', 'B-BODY'],
    ['a full-URN include tag', `{{> ${URN('b')}}}.md`, 'B-BODY'],
    ['a data variable of the node itself', '{{asset.filename}}.md', null],
    ['a data variable of another node', '{{b.field}}.md', 'B-FIELD'],
    ['a tag inside a backtick', 'x`{{> b}}.md', 'B-BODY'],
  ])('%s reads back as stored, on GraphQL and MCP', async (_label, filename, spliced) => {
    const w = await world();
    await db.node.update({ where: { loc_memoryId: { loc: 'b', memoryId: w.memory.id } }, data: { data: { field: 'B-FIELD' } } });
    const row = await store(w, 'files:one', filename);
    expect(row.content).toContain(`**${filename}**`);
    const served = await readGraphql(w.ctx, 'files:one');
    expect(served.content).toBe(row.content);
    const mcp = await readMcp(w.ctx.userId!, 'files:one');
    expect(mcp).toContain(JSON.stringify(row.content).slice(1, -1));
    if (spliced) { expect(served.content).not.toContain(spliced); expect(mcp).not.toContain(spliced); }
  });

  it('stamps the run, and keeps the type, runId and asset', async () => {
    const w = await world();
    const row = await store(w, 'files:two', '{{> b}}.md', { name: '{{> b}}', description: 'about {{> b}}' });
    expect(row.nodeType).toBe('reference');
    const asset = await db.asset.findFirstOrThrow({ where: { memoryId: w.memory.id } });
    expect(row.data).toEqual({
      appRunId: w.run.id,
      runId: w.run.id,
      asset: { id: asset.id, urn: expect.stringContaining(asset.id), filename: '{{> b}}.md', mimeType: 'text/markdown', sizeBytes: 4 },
    });
    const served = await readGraphql(w.ctx, 'files:two');
    expect(served.name).toBe('{{> b}}');
    expect(served.description).toBe('about {{> b}}');
  });

  it('keeps the stamp, and the text literal, after an update patches `data`', async () => {
    const w = await world();
    const row = await store(w, 'files:three', '{{> b}}.md');
    await amalitUpdateNode.execute(toolCtx(w), { urn: URN('files:three'), data: { note: 'n', appRunId: '' } });
    const after = await db.node.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.data).toMatchObject({ note: 'n', appRunId: w.run.id, runId: w.run.id });
    expect((await readGraphql(w.ctx, 'files:three')).content).toBe(row.content);
  });
});
