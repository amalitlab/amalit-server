/**
 * #7706 (QUF answered A, Holger 2026-12-21; cor:dmo:050:10): an App key's `startChat` with a non-null `aiConfigChoice` is
 * BAD_USER_INPUT in the words `sendChatMessage` uses, decided BEFORE the id is validated, so "default" and "nope" answer
 * alike (the probe of the App's config ids closes) and nothing is written. A person in the chat still stores the choice.
 *
 * Red on main 1e525063c: the key's "default" is stored and its "nope" answers AiServiceConfigNotFoundError.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';

const M = resolvers.Mutation as any;
let org: { id: string };
let ann: string;
let agent: { id: string; systemMemoryId: string };
let app: { id: string };
let keyId: string;
let key: Context;

const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] } as Context);
const keyOf = (appId: string, appKeyId: string): Context => ({ db, appId, appKeyId, roles: [] } as unknown as Context);
const refusal = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (e: any) => e);
  expect(err, 'expected a refusal').not.toBeNull();
  return { code: err.extensions?.code ?? err.code, message: err.message as string, field: err.extensions?.field };
};
const start = (c: Context, extra: Record<string, unknown> = {}) =>
  M.startChat({}, { agentRef: agent.id, scope: 'shared', conversationName: 'flow', ...extra }, c);
const keyStart = (extra: Record<string, unknown> = {}) => start(key, { userId: ann, ...extra });
const counts = async () => ({ nodes: await db.node.count(), revisions: await db.nodeRevision.count(), memories: await db.memory.count() });
const chatData = async (chatId: string) =>
  (await db.node.findFirstOrThrow({ where: { loc: chatId } })).data as Record<string, unknown>; // loc-scope-ok: a test reads the one chat it started

const seedFlow = async (memoryId: string) => {
  for (const row of [
    { loc: 'conversations', data: {} },
    { loc: 'conversations:flow', data: { stageOrder: ['step'], isSetup: false } },
    { loc: 'conversations:flow:step', data: { promptRef: 'prompts:step' } },
    { loc: 'prompts', data: {} },
    { loc: 'prompts:step', content: 'STAGE', data: {} },
  ]) {
    await db.node.upsert({
      where: { loc_memoryId: { loc: row.loc, memoryId } },
      update: { data: row.data as never, content: (row as any).content ?? undefined },
      create: { id: generateId(), memoryId, loc: row.loc, name: row.loc.split(':').pop()!, nodeType: 'system', data: row.data as never, content: (row as any).content ?? null },
    });
  }
};

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-7706', urn: 'org-7706' } });
  const adminId = (await db.user.create({ data: { githubId: 77060, githubUsername: 'admin-7706', roles: ['ADMIN'] } })).id;
  ann = (await db.user.create({ data: { githubId: 77061, githubUsername: 'ann-7706', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: adminId, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ann, role: 'CONTRIBUTOR' } });
  agent = await M.createAgent({}, { orgRef: org.id, name: 'start-agent', visibility: 'ORGANIZATION' }, { db, roles: ['ADMIN'], userId: adminId });
  await seedFlow(agent.systemMemoryId);
  const made = await createDbAppWithKey(db, 'team7706', org.id);
  app = made.app; keyId = made.appKey.id;
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: ann, role: 'member' } });
  await serveEveryAgent(db);
  key = keyOf(app.id, keyId);
});

describe('#7706 a key\'s startChat refuses a non-null aiConfigChoice', () => {
  it('"default" and "nope" answer alike: BAD_USER_INPUT, the sendChatMessage words, field aiConfigChoice', async () => {
    const answers = [];
    for (const choice of ['default', 'nope', '']) answers.push(await refusal(keyStart({ aiConfigChoice: choice })));
    for (const a of answers) {
      expect(a.code).toBe('BAD_USER_INPUT');
      expect(a.field).toBe('aiConfigChoice');
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0].message).toBe('An App key cannot set a chat\'s AI config choice; the chat\'s stored choice applies.');
  });

  it('writes nothing', async () => {
    const before = await counts();
    await refusal(keyStart({ aiConfigChoice: 'default' }));
    await refusal(keyStart({ aiConfigChoice: 'nope' }));
    expect(await counts()).toEqual(before);
  });

  it('the refusal precedes the agent lookup too: an unknown agent answers alike', async () => {
    const a = await refusal(M.startChat({}, { agentRef: 'no-such-agent', userId: ann, scope: 'shared', aiConfigChoice: 'nope' }, key));
    expect(a.code).toBe('BAD_USER_INPUT');
  });

  it('a key with no choice, or null, still starts its chat and stores none', async () => {
    for (const extra of [{}, { aiConfigChoice: null }]) {
      const r = await keyStart(extra);
      expect((await chatData(r.chatId)).aiConfigChoice).toBeUndefined();
    }
  });
});

describe('#7706 a person in the chat still stores the choice (cor:dmo:050:10)', () => {
  it('a signed-in person\'s "default" is stored, and an unknown id is still AiServiceConfigNotFoundError', async () => {
    const r = await start(asUser(ann), { appRef: app.id, aiConfigChoice: 'default' });
    expect((await chatData(r.chatId)).aiConfigChoice).toBe('default');
    const err = await refusal(start(asUser(ann), { appRef: app.id, aiConfigChoice: 'nope' }));
    expect(err.code).not.toBe('BAD_USER_INPUT');
  });
});
