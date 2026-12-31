/**
 * #910 — in an app-class memory, chat extraction used to merge every member's
 * values into one flat `loc:'data'` bag, so member A's answer became member
 * B's prompt variable and routing operand. These pin the read rule built to
 * Vera's PROPOSAL on cor:acl:030:01 over the per-person layout
 * (`data.users[<userId>]`): a value about one person is only ever read for
 * that person.
 *
 * amalit-server#6332 A2: a turn no longer writes the `data` node (acceptance 1);
 * its values go to the chatbot's value store, pinned in
 * `resolvers.chatbotValueTurnWrite6332.test.ts`. The layout stays in the
 * `data` nodes the old path wrote, and the read filter over it stays until the
 * contract step, so these plant that layout and pin the filter. What pinned
 * the old write (the per-person fold, its lock, the memory-wide filing and the
 * #1328 authoring check on the node) went with the write.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, chatNodeByLocOrThrow } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { compileTemplate } from '../../../../core/lib/includes/template.js';
import { buildPrismaMemoryLayer } from '../../../../core/lib/edge-conditions/prisma-memory-layer.js';
import { drainNodeUsage } from '../../../../../shared/lib/pendingUsageWrites.js';

let org: { id: string; urn: string };
let alice: { id: string };
let bob: { id: string };
let outsider: { id: string };
let agent: { id: string };
let systemMemoryId: string;
let appId: string;

const ctxFor = (userId: string): Context => ({ workerCredential: null, db, roles: ['READER'], userId });

/** The scope stage's prompt, which every startChat/sendChatMessage compiles. */
const PROMPT = 'industry={{industry}};region={{region}};legacy={{legacyField}};listed={{listedField}};others={{users}}';

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-910', urn: 'org-910' } });
  alice = await db.user.create({ data: { githubId: 9101, githubUsername: 'alice-910', roles: ['READER'] } });
  bob = await db.user.create({ data: { githubId: 9102, githubUsername: 'bob-910', roles: ['READER'] } });
  outsider = await db.user.create({ data: { githubId: 9103, githubUsername: 'outsider-910', roles: ['READER'] } });
  const admin = await db.user.create({ data: { githubId: 9100, githubUsername: 'admin-910', roles: ['ADMIN'] } });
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
/** The `data` node as the old extraction path left it: planted, since a turn no longer writes it (#6332 A2). */
async function plant(chatId: string, data: Record<string, unknown>) {
  const chat = await chatNodeByLocOrThrow(db, chatId);
  await db.node.upsert({
    where: { loc_memoryId: { loc: 'data', memoryId: chat.memoryId } },
    update: { data: data as never },
    create: { id: generateId(), memoryId: chat.memoryId, loc: 'data', name: 'data', nodeType: 'info', data: data as never },
  });
  return chat.memoryId;
}
async function dataNodeOf(chatId: string) {
  const chat = await chatNodeByLocOrThrow(db, chatId);
  const node = await db.node.findFirst({ where: { memoryId: chat.memoryId, loc: 'data', deletedAt: null } });
  return { memoryId: chat.memoryId, data: (node?.data ?? null) as Record<string, unknown> | null };
}

describe('#910 — the per-person layout is read per person', () => {
  it('#5019: a chat message and its reply are not judged by NODE_CONTENT_MAX_BYTES', async () => {
    vi.stubEnv('NODE_CONTENT_MAX_BYTES', '5');
    try {
      const { chatId } = await startShared(alice.id);
      await resolvers.Mutation.sendChatMessage({}, { chatId, userMessage: 'x'.repeat(2000) }, ctxFor(alice.id));
      await extract(alice.id, chatId, { industry: 'y'.repeat(2000) });
    } finally { vi.unstubAllEnvs(); }
  });

  it("separate chats: A's value never reaches B's prompt; each sees only their own", async () => {
    const a = await startShared(alice.id);
    const b = await startShared(bob.id);
    await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' } } });
    expect(await promptFor(bob.id, b.chatId)).not.toContain('A-construction');
    expect(await promptFor(alice.id, a.chatId)).toContain('industry=A-construction;');

    await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' }, [bob.id]: { industry: 'B-farming' } } });
    const bobPrompt = await promptFor(bob.id, b.chatId);
    const alicePrompt = await promptFor(alice.id, a.chatId);
    expect(bobPrompt).toContain('industry=B-farming;');
    expect(bobPrompt).not.toContain('A-construction');
    expect(alicePrompt).toContain('industry=A-construction;');
    expect(alicePrompt).not.toContain('B-farming');
    // A new chat compiles its first prompt through startChat, not send.
    const bobFresh = await startShared(bob.id);
    expect(bobFresh.systemMessage).toContain('industry=B-farming;');
    expect(bobFresh.systemMessage).not.toContain('A-construction');
  });

  it('one shared chat, alternating speakers: each speaker reads only their own value', async () => {
    const chat = await startShared(alice.id);
    await plant(chat.chatId, { users: { [alice.id]: { industry: 'A-construction' }, [bob.id]: { industry: 'B-farming' } } });
    const alicePrompt = await promptFor(alice.id, chat.chatId);
    const bobPrompt = await promptFor(bob.id, chat.chatId);
    expect(alicePrompt).toContain('industry=A-construction;');
    expect(alicePrompt).not.toContain('B-farming');
    expect(bobPrompt).toContain('industry=B-farming;');
    expect(bobPrompt).not.toContain('A-construction');
  });

  it('declared memory-wide values reach everyone', async () => {
    const a = await startShared(alice.id);
    const b = await startShared(bob.id);
    await plant(a.chatId, { region: 'EU' });
    expect(await promptFor(bob.id, b.chatId)).toContain('region=EU;');
    expect(await promptFor(alice.id, a.chatId)).toContain('region=EU;');
  });

  it('a legacy unqualified value is preserved but read for nobody; a classified one is shared; a turn leaves both', async () => {
    const a = await startShared(alice.id);
    const b = await startShared(bob.id);
    await plant(a.chatId, { legacyField: 'LEGACY-someone', listedField: 'LISTED', memoryWideKeys: ['listedField'] });
    for (const [userId, chatId] of [[alice.id, a.chatId], [bob.id, b.chatId]] as const) {
      const prompt = await promptFor(userId, chatId);
      expect(prompt).not.toContain('LEGACY-someone');
      expect(prompt).toContain('listed=LISTED;');
    }
    await extract(bob.id, b.chatId, { industry: 'B-farming' });
    // #6332 A2: the turn wrote no bucket into the node.
    expect((await dataNodeOf(a.chatId)).data).toEqual({ legacyField: 'LEGACY-someone', listedField: 'LISTED', memoryWideKeys: ['listedField'] });
  });

  it('the storage map is never a prompt variable, so no template can address another member', async () => {
    const a = await startShared(alice.id);
    const memoryId = await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' } } });
    const probe = await compileTemplate(
      `{{#users}}{{${alice.id}.industry}}{{/users}}|{{users.${alice.id}.industry}}`,
      null, memoryId, db, {}, bob.id,
    );
    expect(probe).toBe('|');
  });

  it('a cross-node {{data.…}} reference reads the same filtered view, never the raw bag', async () => {
    const a = await startShared(alice.id);
    const memoryId = await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' } }, legacyField: 'LEGACY-someone' });
    const tpl = `{{data.users.${alice.id}.industry}}|{{data.legacyField}}|{{data.industry}}`;
    expect(await compileTemplate(tpl, null, memoryId, db, {}, bob.id)).toBe('||');
    expect(await compileTemplate(tpl, null, memoryId, db, {})).toBe('||');
    expect(await compileTemplate(tpl, null, memoryId, db, {}, alice.id)).toBe('||A-construction');
  });

  it('a field listed in memoryWideKeys is read memory-wide', async () => {
    const a = await startShared(alice.id);
    const memoryId = await plant(a.chatId, { tier: 'NEW', memoryWideKeys: ['tier'] });
    expect(await compileTemplate('t={{tier}}', null, memoryId, db, {}, bob.id)).toBe('t=NEW');
    expect(await compileTemplate('t={{tier}}', null, memoryId, db, {}, alice.id)).toBe('t=NEW');
  });

  it('a read with no attributable person reads no personal value', async () => {
    const a = await startShared(alice.id);
    const memoryId = await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' } } });
    expect(await compileTemplate('i={{industry}}', null, memoryId, db, {})).toBe('i=');
  });

  it('participation is unchanged: a non-creator member takes part, an outsider is still refused', async () => {
    const chat = await startShared(alice.id);
    await expect(extract(bob.id, chat.chatId, { industry: 'B-farming' })).resolves.toBeDefined();
    await expect(extract(outsider.id, chat.chatId, { industry: 'X' })).rejects.toThrow();
    await expect(promptFor(outsider.id, chat.chatId)).rejects.toThrow();
    expect((await dataNodeOf(chat.chatId)).data).toBeNull();
  });
});

describe('#910 — routing reads the same per-person view', () => {
  it("a condition operand is the reader's own value, a declared default, or nothing", async () => {
    const a = await startShared(alice.id);
    const memoryId = await plant(a.chatId, { users: { [alice.id]: { industry: 'A-construction' } }, region: 'EU' });

    const asBob = await buildPrismaMemoryLayer(db, 'user-memory', memoryId, '', bob.id);
    expect(await asBob.read('industry')).toEqual({ ok: true, value: undefined });
    expect(await asBob.read(`users.${alice.id}.industry`)).toEqual({ ok: true, value: undefined });
    expect(await asBob.read('region')).toEqual({ ok: true, value: 'EU' });

    const asAlice = await buildPrismaMemoryLayer(db, 'user-memory', memoryId, '', alice.id);
    expect(await asAlice.read('industry')).toEqual({ ok: true, value: 'A-construction' });

    // A source at or under `data` repeats the root as an ancestor; every
    // occurrence reads the filtered view.
    await db.node.update({
      where: { loc_memoryId: { loc: 'data', memoryId } },
      data: { data: { ...(await dataNodeOf(a.chatId)).data, legacyField: 'LEGACY-someone' } as never },
    });
    for (const sourceLoc of ['data', 'data:child']) {
      for (const person of [bob.id, null]) {
        const layer = await buildPrismaMemoryLayer(db, 'user-memory', memoryId, sourceLoc, person);
        expect(await layer.read(`users.${alice.id}.industry`)).toEqual({ ok: true, value: undefined });
        expect(await layer.read('industry')).toEqual({ ok: true, value: undefined });
        expect(await layer.read('legacyField')).toEqual({ ok: true, value: undefined });
        expect(await layer.read('region')).toEqual({ ok: true, value: 'EU' });
      }
    }

    // The runner has no person: memory-wide values only.
    const asNobody = await buildPrismaMemoryLayer(db, 'edge-memory', memoryId, '');
    expect(await asNobody.read('industry')).toEqual({ ok: true, value: undefined });
    expect(await asNobody.read('region')).toEqual({ ok: true, value: 'EU' });
  });
});

describe('#910 — the default data node is always the compiled memory\'s own (Cooper on #1990)', () => {
  it("another readable memory's data node never stands in for the chat memory's own", async () => {
    // A team-readable knowledge memory with its own `data` node, created
    // FIRST so an unscoped findFirst over the caller's readable set finds it.
    const team = await db.memory.create({
      data: {
        id: generateId(), name: 'team-910', urn: `${org.urn}:team-910`,
        organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION',
      } as never,
    });
    await db.node.create({
      data: { id: generateId(), memoryId: team.id, loc: 'data', name: 'data', nodeType: 'info', data: { industry: 'TEAM-motto' } },
    });
    for (const [user, value] of [[alice, 'A-own'], [bob, 'B-own']] as const) {
      const chat = await resolvers.Mutation.startChat({}, { agentRef: agent.id, appRef: appId }, ctxFor(user.id));
      await plant(chat.chatId, { industry: value });
      const prompt = await promptFor(user.id, chat.chatId);
      expect(prompt).toContain(`industry=${value};`);
      expect(prompt).not.toContain('TEAM-motto');
    }
  });

  it('a {{data.…}} reference also reads the compiled memory\'s own node', async () => {
    const other = await db.memory.create({
      data: {
        id: generateId(), name: 'other-910', urn: `${org.urn}:other-910`,
        organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION',
      } as never,
    });
    const own = await db.memory.create({
      data: {
        id: generateId(), name: 'own-910', urn: `${org.urn}:own-910`,
        organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION',
      } as never,
    });
    for (const [m, v] of [[other, 'OTHER'], [own, 'OWN']] as const) {
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'data', name: 'data', nodeType: 'info', data: { x: v } } });
    }
    const filter = { memoryId: { in: [other.id, own.id] } };
    expect(await compileTemplate('{{x}}|{{data.x}}', null, own.id, db, filter)).toBe('OWN|OWN');
    // The access filter still gates: an unreadable own memory yields nothing.
    expect(await compileTemplate('{{x}}|{{data.x}}', null, own.id, db, { memoryId: { in: [other.id] } })).toBe('|');
  });
});

describe('#910 — single-human hosts keep the flat bag', () => {
  it('a personal-memory chat reads its flat bag back whole', async () => {
    const chat = await resolvers.Mutation.startChat({}, { agentRef: agent.id, appRef: appId }, ctxFor(alice.id));
    const memoryId = await plant(chat.chatId, { industry: 'A-construction', users: 'literal' });
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    expect(memory.class).not.toBe('app');
    expect(await promptFor(alice.id, chat.chatId)).toContain('industry=A-construction;');
    const layer = await buildPrismaMemoryLayer(db, 'user-memory', memoryId, '');
    expect(await layer.read('industry')).toEqual({ ok: true, value: 'A-construction' });
  });
});

describe('#1328 / #6332 A2 — a data node a rule governs', () => {
  it('a turn that extracts needs no claim on the node and leaves it, its stamp and its history as they were', async () => {
    const chat = await startShared(alice.id);
    const memoryId = await plant(chat.chatId, { region: 'EU' });
    const task = await db.node.create({
      data: { id: generateId(), memoryId, loc: 'author-task', name: 'Author task', isRunnable: true, content: 'how' },
    });
    const config = await db.memoryConfig.upsert({ where: { memoryId }, update: {}, create: { id: generateId(), memoryId } });
    await db.nodeRoleRule.create({
      data: { id: generateId(), configId: config.id, role: 'guide', authorTaskId: task.id, authorTaskRequired: true },
    });
    const where = { loc_memoryId: { loc: 'data', memoryId } };
    await db.node.update({ where, data: { role: 'guide', authorshipKind: 'TASK', authoredByTask: task.id, authoredByRevision: task.revSeq, authoredAt: new Date() } });
    const before = await db.node.findUniqueOrThrow({ where });

    await expect(extract(alice.id, chat.chatId, { region: 'US', industry: 'A-construction' })).resolves.toBeDefined();
    await drainNodeUsage(db);
    expect(await db.node.findUniqueOrThrow({ where })).toEqual(before);
    expect(await db.nodeRevision.count({ where: { nodeId: before.id } })).toBe(0);
    expect(await db.usageEvent.count({ where: { type: 'write', nodeId: before.id } })).toBe(0);
  });
});
