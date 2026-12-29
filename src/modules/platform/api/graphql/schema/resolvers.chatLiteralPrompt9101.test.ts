/**
 * amalit-server#9101 item 1: a chat stage prompt that is itself a literal node (a `record`, a `chat-message`, a run-written
 * node) is placed as stored, as #9015 places an included one. An ordinary prompt still compiles as a template. Both
 * compile sites are pinned: `startChat` (the first prompt) and `sendChatMessage` (a rebuild).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { compileTemplate } from '../../../../core/lib/includes/template.js';
import { buildPrismaMemoryLayer } from '../../../../core/lib/edge-conditions/prisma-memory-layer.js';
import { computeRevisionStateHash } from '../../../../core/lib/nodeRevisionSnapshot.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { drainNodeUsage } from '../../../../../shared/lib/pendingUsageWrites.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey, isAuthenticatedDataEnvelope } from '../../../../core/lib/nodeCrypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

let org: { id: string; urn: string };
let alice: { id: string };
let bob: { id: string };
let outsider: { id: string };
let adminId: string;
let agent: { id: string };
let systemMemoryId: string;
let appId: string;

const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

/** The scope stage's prompt, which every startChat/sendChatMessage compiles. */
const PROMPT = 'industry={{industry}}; region={{region}}';

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-910', urn: 'org-910' } });
  alice = await db.user.create({ data: { githubId: 9101, githubUsername: 'alice-910', roles: ['READER'] } });
  bob = await db.user.create({ data: { githubId: 9102, githubUsername: 'bob-910', roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 9103, githubUsername: 'outsider-910', roles: ['READER'] } });
  const admin = await db.user.create({ data: { githubId: 9100, githubUsername: 'admin-910', roles: ['ADMIN'] } });
  adminId = admin.id;
  for (const u of [admin, alice, bob]) {
    await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: u === admin ? 'ADMIN' : 'CONTRIBUTOR' } });
  }
  const created = await resolvers.Mutation.createAgent(
    {}, { orgRef: org.id, name: 'intake-agent', visibility: 'ORGANIZATION' },
    { db, roles: ['ADMIN'], userId: admin.id },
  );
  agent = created;
  systemMemoryId = created.systemMemoryId!;
  const app = await db.app.create({
    data: {
      id: generateId(), name: 'intake-app', urn: `${org.urn}:intake-app`,
      organizationId: org.id, appAgents: { create: { agentId: agent.id } },
    },
  });
  appId = app.id;
  for (const u of [alice, bob]) {
    await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  }
  const nodes: Array<{ loc: string; data?: unknown; content?: string }> = [
    // `region` is declared memory-wide; `industry` is personal (unprefixed).
    { loc: 'config', data: { agentExtractionSpec: [{ field: 'memory.region' }] } },
    { loc: 'conversations' },
    {
      loc: 'conversations:intake',
      data: { stageOrder: ['scope'], isSetup: false, extractionSpec: [{ field: 'industry' }] },
    },
    { loc: 'conversations:intake:scope', data: { promptRef: 'prompts:intake:scope' } },
    { loc: 'prompts' },
    { loc: 'prompts:intake' },
    { loc: 'prompts:intake:scope', content: PROMPT },
  ];
  for (const n of nodes) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: n.loc, memoryId: systemMemoryId } },
      update: { data: (n.data ?? undefined) as never, content: n.content ?? undefined },
      create: {
        id: generateId(), memoryId: systemMemoryId, loc: n.loc,
        name: n.loc.split(':').pop()!, nodeType: 'system',
        data: (n.data ?? null) as never, content: n.content ?? null,
      },
    });
  }
  // #2712: chats are served the Agent's boot prompt; an Agent without one is refused.
  await serveEveryAgent(db);
});

async function startShared(userId: string) {
  return resolvers.Mutation.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: appId }, ctxFor(userId));
}
async function extract(userId: string, chatId: string, data: Record<string, unknown>) {
  return resolvers.Mutation.processChatResponse(
    {}, { chatId, toolResponse: { message: 'ok', data, next_stage: 'scope', onTrack: true } },
    ctxFor(userId),
  );
}
async function promptFor(userId: string, chatId: string) {
  const sent = await resolvers.Mutation.sendChatMessage({}, { chatId, userMessage: 'hi' }, ctxFor(userId));
  return sent.systemMessage as string;
}
async function dataNodeOf(chatId: string) {
  const chat = await chatNodeByLocOrThrow(db, chatId);
  const node = await db.node.findFirst({ where: { memoryId: chat.memoryId, loc: 'data', deletedAt: null } });
  return { memoryId: chat.memoryId, data: (node?.data ?? null) as Record<string, unknown> | null };
}


const LITERAL = 'industry={{industry}}; region={{region}} {{> missing:nowhere}}';

async function setPrompt(fields: { nodeType: string; data?: unknown }) {
  await db.node.update({
    where: { loc_memoryId: { loc: 'prompts:intake:scope', memoryId: systemMemoryId } },
    data: { content: LITERAL, nodeType: fields.nodeType, data: (fields.data ?? null) as never },
  });
}
const start = (userId: string) => resolvers.Mutation.startChat({}, { agentRef: agent.id, scope: 'shared', appRef: appId }, ctxFor(userId));

describe('#9101: a literal chat stage prompt is placed as stored', () => {
  it.each([
    ['a record', { nodeType: 'record' }],
    ['a chat-message', { nodeType: 'chat-message' }],
    ['a run-written node', { nodeType: 'info', data: { appRunId: 'run-1' } }],
  ])('%s: both compile sites serve its text unrendered', async (_n, fields) => {
    await setPrompt(fields);
    const first = await start(alice.id);
    expect(first.systemMessage).toContain(LITERAL);
    const sent = await resolvers.Mutation.sendChatMessage({}, { chatId: first.chatId, userMessage: 'hi' }, ctxFor(alice.id));
    expect(sent.systemMessage).toContain(LITERAL);
  });

  it('control: an ordinary prompt still compiles as a template at both sites', async () => {
    await setPrompt({ nodeType: 'system' });
    const first = await start(alice.id);
    expect(first.systemMessage).not.toContain('{{industry}}');
    expect(first.systemMessage).not.toContain('{{region}}');
    expect(first.systemMessage).toContain('industry=');
    const sent = await resolvers.Mutation.sendChatMessage({}, { chatId: first.chatId, userMessage: 'hi' }, ctxFor(alice.id));
    expect(sent.systemMessage).not.toContain('{{industry}}');
    expect(sent.systemMessage).not.toContain('{{region}}');
  });
});
