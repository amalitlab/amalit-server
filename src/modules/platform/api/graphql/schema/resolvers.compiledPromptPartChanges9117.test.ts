/**
 * #9117 (cor:agt:040:12): which recorded parts of each compiled boot prompt a compile run now would change. Every case
 * compiles for real, changes the graph, and reads the answer through the public schema.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSchema, defaultFieldResolver, graphql } from 'graphql';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { computeApprovalHash } from '../../../../core/lib/approvalHash.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { QueryCount3638 } from '../../../../../shared/test/diagnostics/queryCount3638.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { compileBootPrompt } from './compileBootPrompt.js';
import type { Context } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

let orgId: string;
const ctxOf = (userId: string, client: unknown = db): Context => ({ db: client, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'pc-org', urn: 'pc-org' } })).id;
});

const node = (memoryId: string, loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `secret name of ${loc}`, content, ...extra } });
const source = (memoryId: string, content: string) => node(memoryId, 'boot:source', content, { role: 'boot-prompt' });
/** A plain content change: the next revision, the old one kept as history. */
async function revise(id: string, content: string) {
  const before = await db.node.findUniqueOrThrow({ where: { id } });
  await db.nodeRevision.create({ data: { id: generateId(), nodeId: id, memoryId: before.memoryId, revNo: before.revSeq, content: before.content, name: before.name, loc: before.loc } });
  await db.node.update({ where: { id }, data: { content, revSeq: before.revSeq + 1 } });
}

async function agentWith(admin: string, slug: string) {
  const memory = await db.memory.create({ data: { id: generateId(), class: 'system', name: slug, urn: `pc-org:${slug}-sys`, organizationId: orgId } });
  const agent = await db.agent.create({ data: { id: generateId(), name: slug, urn: `pc-org:${slug}`, organizationId: orgId, systemMemoryId: memory.id } });
  return { agent, memory, compile: () => compileBootPrompt(ctxOf(admin), { kind: 'AGENT', agentId: agent.id }) };
}

async function fixture() {
  const admin = (await db.user.create({ data: { id: generateId(), name: 'admin' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  const a = await agentWith(admin, 'agent');
  const rule = await node(a.memory.id, 'rules:one', 'rule one');
  const pinned = await node(a.memory.id, 'rules:pinned', 'pinned at one');
  const src = await source(a.memory.id, 'You are.\n{{> rules:one }}\n{{> rules:pinned rev=1 }}');
  return { admin, ...a, rule, pinned, src };
}

const FIELDS = 'nodeId revNo change parts { order parent kind nodeId revNo change }';
type Part = { order: number; nodeId: string; kind: string; change: string };
type Answer = { nodeId: string; revNo: number | null; change: string; parts: Part[] };

async function ask(userId: string, nodeIds: string[], client: unknown = db) {
  const response = await graphql({
    schema: buildSchema(typeDefs), source: `query($ids:[ID!]!){ compiledPromptPartChanges(nodeRefs:$ids){ ${FIELDS} } }`,
    variableValues: { ids: nodeIds }, contextValue: ctxOf(userId, client),
    fieldResolver: (parent, args, context, info) => {
      const fields = resolvers[info.parentType.name as keyof typeof resolvers] as Record<string, Function> | undefined;
      const fn = fields?.[info.fieldName];
      return typeof fn === 'function' ? fn(parent, args, context, info) : defaultFieldResolver(parent, args, context, info);
    },
  });
  return { errors: response.errors, data: response.data?.compiledPromptPartChanges as Answer[] | undefined, json: JSON.stringify(response) };
}
const one = async (userId: string, id: string) => {
  const r = await ask(userId, [id]);
  expect(r.errors).toBeUndefined();
  return r.data![0]!;
};
const changes = (a: Answer) => Object.fromEntries(a.parts.map((p) => [p.nodeId, p.change]));

describe('compiledPromptPartChanges (#9117)', () => {
  it('a fresh compile is unchanged in every part; a newer source revision changes that part alone', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    expect(await one(f.admin, nodeId)).toMatchObject({ nodeId, revNo: 1, change: 'UNCHANGED' });
    await revise(f.src.id, 'You are now.\n{{> rules:one }}\n{{> rules:pinned rev=1 }}');
    const after = await one(f.admin, nodeId);
    expect(after.change).toBe('CHANGED');
    expect(changes(after)).toEqual({ [f.src.id]: 'CHANGED', [f.rule.id]: 'UNCHANGED', [f.pinned.id]: 'UNCHANGED' });
  });

  it('an include pinned to a revision is unchanged when its node has a newer one; an unpinned one is changed', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    await revise(f.pinned.id, 'pinned moved on');
    expect(await one(f.admin, nodeId)).toMatchObject({ change: 'UNCHANGED' });
    await revise(f.rule.id, 'rule two');
    expect(changes(await one(f.admin, nodeId))).toEqual({ [f.src.id]: 'UNCHANGED', [f.rule.id]: 'CHANGED', [f.pinned.id]: 'UNCHANGED' });
  });

  it('a retired include is changed', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    await db.node.update({ where: { id: f.rule.id }, data: { deletedAt: new Date() } });
    expect(changes(await one(f.admin, nodeId))[f.rule.id]).toBe('CHANGED');
  });

  it('an include the caller cannot read is unknown, and the prompt is not unchanged', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    const other = (await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other' } })).id;
    const hidden = await db.memory.create({ data: { id: generateId(), class: 'knowledge', name: 'hidden', urn: 'other:hidden', organizationId: other } });
    await db.node.update({ where: { id: f.rule.id }, data: { memoryId: hidden.id } });
    const answer = await one(f.admin, nodeId);
    expect(answer.change).toBe('UNKNOWN');
    expect(changes(answer)[f.rule.id]).toBe('UNKNOWN');
  });

  it('a prompt the caller cannot read has no entry, exactly like an id that names nothing or an ordinary node', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    const outsider = (await db.user.create({ data: { id: generateId(), name: 'outsider' } })).id;
    const denied = await ask(outsider, [nodeId]);
    const missing = await ask(outsider, [generateId()]);
    expect(denied.data).toEqual([]);
    expect(denied.json).toBe(missing.json);
    expect((await ask(f.admin, [f.rule.id, generateId()])).data).toEqual([]);
    expect((await ask(f.admin, [generateId(), nodeId, nodeId])).data!.map((a) => a.nodeId)).toEqual([nodeId]);
  });

  it('takes a node URN as it takes an id, and a URN that names nothing has no entry', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    const r = await ask(f.admin, ['hrn:node:pc-org:agent-sys:boot:compiled', 'hrn:node:pc-org:agent-sys:no:such']);
    expect(r.errors).toBeUndefined();
    expect(r.data!.map((a) => a.nodeId)).toEqual([nodeId]);
  });

  it('returns no source text and no node name', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    await revise(f.rule.id, 'rule two');
    const { json } = await ask(f.admin, [nodeId]);
    for (const text of ['You are', 'rule one', 'rule two', 'pinned at one', 'secret name']) expect(json).not.toContain(text);
  });

  it('a list over 50 is refused with its code and reads nothing', async () => {
    const f = await fixture();
    const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    const counter = new QueryCount3638();
    logged.$on('query', (event) => counter.record(event.query));
    try {
      await logged.$connect();
      counter.begin();
      const r = await ask(f.admin, Array.from({ length: 51 }, () => generateId()), logged);
      expect(counter.end().sqlCount).toBe(0);
      expect(r.errors?.[0]?.extensions?.code).toBe('BOOT_PROMPT_CHANGES_LIST_TOO_LARGE');
    } finally {
      await logged.$disconnect();
    }
  });

  it('records holding more than 5000 parts between them are refused with the same code', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    // Records are immutable, so the oversized one is a later revision's.
    const row = await db.compiledPromptRevision.findFirstOrThrow({ where: { compiledNodeId: nodeId } });
    await db.compiledPromptRevision.create({ data: {
      compiledNodeId: nodeId, compiledRevNo: 2, contentHash: row.contentHash, targetKind: row.targetKind,
      targetAgentId: row.targetAgentId, occurrenceCount: 5001, provenance: row.provenance as object,
    } });
    expect((await ask(f.admin, [nodeId])).errors?.[0]?.extensions?.code).toBe('BOOT_PROMPT_CHANGES_LIST_TOO_LARGE');
  });

  it('a compiled node with no usable record is unknown', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    await db.compiledPromptRevision.deleteMany({ where: { compiledNodeId: nodeId } });
    expect(await one(f.admin, nodeId)).toEqual({ nodeId, revNo: null, change: 'UNKNOWN', parts: [] });
  });

  it("an install node that now overrides an inherited include, and an App's own new source, are changes", async () => {
    const f = await fixture();
    const { app } = await createDbAppWithKey(db, 'pc-app', orgId);
    await createDbAppAgent(db, app.id, f.agent.id);
    const install = await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'install', urn: 'pc-org:install', organizationId: orgId, appId: app.id, installOfAgentId: f.agent.id, isInstallMemory: true },
    });
    const { nodeId } = await compileBootPrompt(ctxOf(f.admin), { kind: 'APP_AGENT', agentId: f.agent.id, appId: app.id });
    expect((await one(f.admin, nodeId)).change).toBe('UNCHANGED');
    await node(install.id, 'rules:one', 'the App says otherwise');
    expect(changes(await one(f.admin, nodeId))).toEqual({ [f.src.id]: 'UNCHANGED', [f.rule.id]: 'CHANGED', [f.pinned.id]: 'UNCHANGED' });
    await source(install.id, "the App's own");
    expect(changes(await one(f.admin, nodeId))[f.src.id]).toBe('CHANGED');
  });

  it('an approved-only include is changed once a newer revision is approved, not when it is only written', async () => {
    const f = await fixture();
    await db.node.update({ where: { id: f.src.id }, data: { content: '{{> rules:one approved }}' } });
    const approval = (content: string) => ({ approvedBy: f.admin, approvedAt: new Date(), approvalHash: computeApprovalHash({ title: f.rule.name, abstract: null, content }) });
    await db.node.update({ where: { id: f.rule.id }, data: { approvedRevNo: 1, ...approval('rule one') } });
    const { nodeId } = await f.compile();
    await revise(f.rule.id, 'rule two, not approved');
    // A real write carries the approval onto the revision it leaves in history.
    await db.nodeRevision.updateMany({ where: { nodeId: f.rule.id, revNo: 1 }, data: approval('rule one') });
    expect(changes(await one(f.admin, nodeId))[f.rule.id]).toBe('UNCHANGED');
    await db.node.update({ where: { id: f.rule.id }, data: { approvedRevNo: 2, ...approval('rule two, not approved') } });
    expect(changes(await one(f.admin, nodeId))[f.rule.id]).toBe('CHANGED');
  });

  it('a part whose includer text is no longer stored is unknown, never unchanged', async () => {
    const f = await fixture();
    const { nodeId } = await f.compile();
    await revise(f.src.id, 'You are.');
    await db.nodeRevision.deleteMany({ where: { nodeId: f.src.id } });
    expect(changes(await one(f.admin, nodeId))).toEqual({ [f.src.id]: 'CHANGED', [f.rule.id]: 'UNKNOWN', [f.pinned.id]: 'UNKNOWN' });
  });

  it('a URN include and a nested include are followed', async () => {
    const f = await fixture();
    const inner = await node(f.memory.id, 'rules:inner', 'inner');
    await db.node.update({ where: { id: f.rule.id }, data: { content: 'outer {{> rules:inner }}' } });
    await db.node.update({ where: { id: f.src.id }, data: { content: '{{> hrn:node:pc-org:agent-sys:rules:one }}' } });
    const { nodeId } = await f.compile();
    expect(changes(await one(f.admin, nodeId))).toEqual({ [f.src.id]: 'UNCHANGED', [f.rule.id]: 'UNCHANGED', [inner.id]: 'UNCHANGED' });
    await revise(inner.id, 'inner two');
    expect(changes(await one(f.admin, nodeId))[inner.id]).toBe('CHANGED');
  });

  it('a full list of 34 prompts takes as many queries as one of 2', async () => {
    const f = await fixture();
    const ids = [(await f.compile()).nodeId];
    for (let i = 1; i < 34; i++) {
      const a = await agentWith(f.admin, `agent-${i}`);
      await node(a.memory.id, 'rules:own', `own ${i}`);
      await source(a.memory.id, `Prompt ${i}\n{{> rules:own }}`);
      ids.push((await a.compile()).nodeId);
    }
    const logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    const counter = new QueryCount3638();
    logged.$on('query', (event) => counter.record(event.query));
    const count = async (list: string[]) => {
      counter.begin();
      const r = await ask(f.admin, list, logged);
      const { sqlCount } = counter.end();
      expect(r.errors).toBeUndefined();
      expect(r.data!.map((a) => a.change)).toEqual(list.map(() => 'UNCHANGED'));
      return sqlCount;
    };
    try {
      await logged.$connect();
      const two = await count(ids.slice(0, 2));
      expect(await count(ids)).toBe(two);
    } finally {
      await logged.$disconnect();
    }
  }, 120_000);
});
