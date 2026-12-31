/**
 * #9642, Xabat's condition 2 (acceptance 2, 3): a question asked privately of one member lives in that member's personal memory in
 * the App, and no surface but the question operations shows it to anyone but the member. Every read door below is probed, on GraphQL
 * and on MCP, as the asker (the worker that asked, and the person it works for), another member, the App's manager and a platform
 * admin: none of them sees the memory, the log, the question or its text. The control runs the same door as the member, who does
 * see it, so each probe reaches a real door.
 *
 * Doors with nothing to probe here: federation and sync (`fed`) and outbound webhooks carry no node of a personal memory; a question
 * event on a linked task carries ids and the code, never the text (recordOnLinkedTask); vector search reads the same access set as
 * keyword search (findNodes), probed here in keyword mode because a test database holds no embeddings.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { emitNodeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const NEEDLE = 'okapi9642';
const W1 = 'worker-9642s-one';
const server = new ApolloServer<Context>({ typeDefs, resolvers });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const u: Record<string, string> = {};
let appId: string;
let logId: string;

/** Who reads: the asker as its worker, the asker as himself, the others, and (control) the member. */
type Who = 'worker' | 'holger' | 'mia' | 'manager' | 'root' | 'rupali';
const ROLES: Partial<Record<Who, string[]>> = { root: ['ADMIN'] };
const userOf = (who: Who) => (who === 'worker' ? u.holger : u[who]);
const ctxOf = (who: Who): Context => ({ db, userId: userOf(who), roles: ROLES[who] ?? [], workerCredential: null }) as Context;
/** The worker's session sets the actor; the user behind it is Holger. Everyone else acts as themselves. */
const acting = <T>(who: Who, fn: () => Promise<T>): Promise<T> =>
  who === 'worker' ? runAsActor({ workerId: W1, agentId: null, userId: u.holger }, fn) : fn();

async function gql(who: Who, query: string, variables: Record<string, unknown> = {}) {
  const res = await acting(who, () => server.executeOperation({ query, variables }, { contextValue: ctxOf(who) }));
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as { data?: Record<string, any> | null; errors?: unknown[] };
}
const call = (who: Who, tool: string, args: Record<string, unknown>) =>
  acting(who, () => createTestableMcpServer({ userId: userOf(who), roles: ROLES[who] ?? [], clientId: `user:${userOf(who)}` } as never).callToolText(tool, args));

/** The asked question and the place it lives. */
interface Asked { questionId: string; logNodeId: string; edgeId: string; holdingId: string; holdingUrn: string; memUrn: string; nodeUrn: string }

async function askPrivately(): Promise<Asked> {
  const view = await acting('worker', () => M.askQuestion(null, {
    logRef: logId,
    input: { title: `Shall I move the ${NEEDLE} cage?`, background: `${NEEDLE} background`, yesno: true, recommendation: { key: 'yes', reason: 'ready' }, private: true, assignee: u.rupali },
  }, ctxOf('worker')));
  const node = await db.node.findUniqueOrThrow({ where: { id: view.row.id }, select: { id: true, loc: true, memoryId: true } });
  const holding = await db.memory.findUniqueOrThrow({ where: { id: node.memoryId }, select: { id: true, urn: true } });
  const log = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'questions', memoryId: holding.id } }, select: { id: true } });
  // An edge from the log to the question, so the edge doors have something of the memory to show the member.
  const edge = await db.edge.create({ data: { id: generateId(), memoryId: holding.id, sourceId: log.id, targetId: node.id, name: 'contains', loc: 'e9642' } as never });
  return { questionId: node.id, logNodeId: log.id, edgeId: edge.id, holdingId: holding.id, holdingUrn: holding.urn, memUrn: `hrn:mem:${holding.urn}`, nodeUrn: emitNodeUrnV2(holding.urn, node.loc) };
}

/** What a door gives away: the memory's id or URN, the log's or the question's id, or the question's text. */
const revealsAny = (text: string, a: Asked) => [a.holdingId, a.holdingUrn, a.questionId, a.logNodeId, a.edgeId, NEEDLE].some((s) => text.includes(s));
const answered = (text: string) => !text.includes('"errors"');

type Probe = {
  name: string;
  run: (who: Who, a: Asked) => Promise<unknown>;
  /** What the door repeats from its own arguments, masked before the leak check. */
  echoes?: (a: Asked) => string[];
  /** What giving the question away looks like on this door (default {@link revealsAny}). */
  reveals?: (text: string, a: Asked) => boolean;
  /** Why the member's own read of this door shows nothing to compare with, when it does not. */
  noControl?: string;
};

const GQL: Probe[] = [
  { name: 'node(ref: the question id)', run: (w, a) => gql(w, 'query($r: ID!) { node(ref: $r) { id content } }', { r: a.questionId }), echoes: (a) => [a.questionId], reveals: (t) => t.includes(NEEDLE) },
  { name: 'node(ref: the question URN)', run: (w, a) => gql(w, 'query($r: ID!) { node(ref: $r) { id content } }', { r: a.nodeUrn }), echoes: (a) => [a.nodeUrn] },
  { name: 'nodeBatch(refs)', run: (w, a) => gql(w, 'query($r: ID!) { nodeBatch(refs: [$r]) { nodes { id content } } }', { r: a.questionId }), echoes: (a) => [a.questionId], reveals: (t) => !t.includes('"nodes":[]') && answered(t) },
  { name: 'nodeBatch(memory, locPrefix)', run: (w, a) => gql(w, 'query($m: ID!) { nodeBatch(memory: $m, locPrefix: "questions") { nodes { id content } } }', { m: a.holdingId }), echoes: (a) => [a.holdingId] },
  { name: 'findNodes(query) over every memory', run: (w) => gql(w, `query { findNodes(query: "${NEEDLE}", mode: keyword) { hits { node { id name } } } }`), echoes: () => [`"${NEEDLE}"`] },
  { name: 'findNodes(filter: the member\'s memory)', run: (w, a) => gql(w, 'query($m: ID!) { findNodes(filter: { memoryRefs: [$m] }) { hits { node { id name } } } }', { m: a.holdingId }), echoes: (a) => [a.holdingId] },
  { name: 'globalSearch', run: (w) => gql(w, `query { globalSearch(query: "${NEEDLE}") { total } }`), echoes: () => [`"${NEEDLE}"`], reveals: (t) => !t.includes('"total":0') },
  { name: 'memory(ref)', run: (w, a) => gql(w, 'query($m: ID!) { memory(ref: $m) { id name } }', { m: a.holdingId }), echoes: (a) => [a.holdingId], reveals: (t) => !t.includes('"memory":null') },
  { name: 'memories', run: (w) => gql(w, 'query { memories(limit: 200) { items { id urn } } }') },
  { name: 'memoryNodes (graph view)', run: (w, a) => gql(w, 'query($m: ID!) { memoryNodes(memoryRef: $m) { nodes { id } } }', { m: a.holdingId }), echoes: (a) => [a.holdingId] },
  { name: 'memoryEdges (graph view)', run: (w, a) => gql(w, 'query($m: ID!) { memoryEdges(memoryRef: $m) { total } }', { m: a.holdingId }), echoes: (a) => [a.holdingId], reveals: (t) => answered(t) && !t.includes('"total":0') },
  { name: 'edges(memoryRef)', run: (w, a) => gql(w, 'query($m: ID) { edges(filter: { memoryRef: $m }) { total } }', { m: a.holdingId }), echoes: (a) => [a.holdingId], reveals: (t) => answered(t) && !t.includes('"total":0') },
  { name: 'memoryLocSegments', run: (w, a) => gql(w, 'query($m: ID!) { memoryLocSegments(memoryRefs: [$m], parentLoc: "") { items { segment } } }', { m: a.holdingId }), echoes: (a) => [a.holdingId], reveals: (t) => t.includes('"segment"') },
  { name: 'nodeExport', run: (w, a) => gql(w, 'query($r: ID!) { nodeExport(ref: $r) { filename data } }', { r: a.questionId }), echoes: (a) => [a.questionId], reveals: answered },
  { name: 'nodeRevisions', run: (w, a) => gql(w, 'query($r: ID!) { nodeRevisions(nodeRef: $r) { revNo } }', { r: a.questionId }), echoes: (a) => [a.questionId], reveals: (t) => t.includes('"revNo"'), noControl: 'measured: nodeRevisions refuses the member too (FORBIDDEN) on a question node' },
  { name: 'resolveUrn', run: (w, a) => gql(w, 'query($u: String!) { resolveUrn(urn: $u) { id memoryId } }', { u: a.nodeUrn }), echoes: (a) => [a.nodeUrn] },
  { name: 'usageEvents(memoryRef)', run: (w, a) => gql(w, 'query($m: ID) { usageEvents(memoryRef: $m, limit: 200) { id nodeLoc memoryId actionArgs } }', { m: a.holdingId }), echoes: (a) => [a.holdingId], reveals: (t) => answered(t) && !t.includes('"usageEvents":[]'), noControl: 'a write by the question door records no usage event the member reads back here' },
  { name: 'usageEvents (no filter)', run: (w) => gql(w, 'query { usageEvents(limit: 200) { id nodeLoc memoryId actionArgs } }'), noControl: 'as above: nothing in the member\'s own list to compare with' },
];

const MCP: Probe[] = [
  { name: 'amalit_get_node', run: (w, a) => call(w, 'amalit_get_node', { urn: a.nodeUrn }), echoes: (a) => [a.nodeUrn], reveals: (t) => t.includes(NEEDLE) },
  { name: 'amalit_list_nodes', run: (w, a) => call(w, 'amalit_list_nodes', { memoryUrn: a.memUrn, depth: 2 }), echoes: (a) => [a.memUrn], reveals: (t) => t.includes('questions') && !t.includes('not found') },
  { name: 'amalit_find_nodes (every memory)', run: (w) => call(w, 'amalit_find_nodes', { query: NEEDLE, mode: 'keyword', allMemories: true }), echoes: () => [`"${NEEDLE}"`, `'${NEEDLE}'`], noControl: 'measured: the member\'s own all-memories MCP search, with no active App, does not reach her App holding; the memoryUrn and memoryUrns probes carry the control' },
  { name: 'amalit_find_nodes (memoryUrns)', run: (w, a) => call(w, 'amalit_find_nodes', { memoryUrns: [a.memUrn], query: NEEDLE, mode: 'keyword' }), echoes: (a) => [a.memUrn, `"${NEEDLE}"`, `'${NEEDLE}'`] },
  { name: 'amalit_find_nodes (the member\'s memory)', run: (w, a) => call(w, 'amalit_find_nodes', { memoryUrn: a.memUrn, query: NEEDLE, mode: 'keyword' }), echoes: (a) => [a.memUrn, `"${NEEDLE}"`, `'${NEEDLE}'`] },
  { name: 'amalit_search (global)', run: (w) => call(w, 'amalit_search', { query: NEEDLE, scope: 'global' }), echoes: () => [`"${NEEDLE}"`, `'${NEEDLE}'`] },
  { name: 'amalit_list_memories', run: (w) => call(w, 'amalit_list_memories', {}) },
  { name: 'amalit_list_recovery_nodes', run: (w, a) => call(w, 'amalit_list_recovery_nodes', { memoryRef: a.memUrn }), echoes: (a) => [a.memUrn], reveals: (t) => !/not found|denied|cannot/i.test(t), noControl: 'a memory with nothing deleted lists no recovery node' },
];

/** The probe's text with its own echoes masked, so only what the door adds is judged. */
function textOf(r: unknown, a: Asked, p: Probe): string {
  let text = typeof r === 'string' ? r : JSON.stringify(r);
  for (const e of p.echoes?.(a) ?? []) text = text.split(e).join('<asked>');
  return text;
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Surfaces Org', urn: 'surf9642.example' } });
  for (const [n, handle] of ['holger', 'rupali', 'mia', 'manager', 'root'].entries()) {
    u[handle] = (await db.user.create({ data: { githubId: 964290 + n, githubUsername: `s-${handle}`, handle: `s-${handle}`, roles: handle === 'root' ? ['ADMIN'] : [] } })).id;
  }
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: u.manager, role: 'ADMIN' },
    ...['holger', 'rupali', 'mia'].map((h) => ({ organizationId: org.id, userId: u[h], role: 'CONTRIBUTOR' as const })),
  ] });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Surfaces agent', urn: 'surf9642.example:agent' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'surf9642.example:team', questionDefaultDeciders: [u.holger], mainAgentId: agent.id } })).id;
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  const shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, ctxOf('manager'));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...['holger', 'rupali', 'mia'].map((h) => ({ appId, userId: u[h], role: 'member' })),
    { appId, userId: u.manager, role: 'owner' },
  ] });
  logId = (await M.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [u.holger] }, ctxOf('manager'))).row.id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: W1, appId, agentId: agent.id, name: W1, slug: W1, heldByUserId: u.holger } });
});

const OUTSIDERS: Who[] = ['worker', 'holger', 'mia', 'manager', 'root'];

describe('#9642 condition 2: no read surface but the question operations shows a private question to anyone but the member', () => {
  it('the asker does read it through the question operations (the probes below are not vacuous)', async () => {
    const a = await askPrivately();
    for (const who of ['worker', 'holger'] as const) {
      const got = await gql(who, 'query($r: ID!) { question(ref: $r) { code title private node { id } } }', { r: a.questionId });
      expect(got.errors, who).toBeUndefined();
      expect(got.data?.question, who).toMatchObject({ title: `Shall I move the ${NEEDLE} cage?`, private: true, node: null });
      expect(await call(who, 'amalit_get_question', { ref: a.questionId }), who).toContain(NEEDLE);
    }
  });

  for (const [surface, probes] of [['GraphQL', GQL], ['MCP', MCP]] as const) {
    for (const p of probes) {
      it(`${surface} ${p.name}`, async () => {
        const a = await askPrivately();
        const reveals = p.reveals ?? revealsAny;
        for (const who of OUTSIDERS) {
          const text = textOf(await p.run(who, a), a, p);
          expect(reveals(text, a), `${who}: ${text.slice(0, 600)}`).toBe(false);
          expect(revealsAny(text, a), `${who}: ${text.slice(0, 600)}`).toBe(false);
        }
        if (p.noControl) return;
        // The control: the member reads it through the same door.
        const own = textOf(await p.run('rupali', a), a, p);
        expect(reveals(own, a), `rupali: ${own.slice(0, 600)}`).toBe(true);
      });
    }
  }
});

describe('#9642 condition 2, writes and the question tools: the asker changes nothing else, nobody else reaches the question', () => {
  /** The question and the log, as they stand: no write below may move them, and nothing new may appear in the memory. */
  const snapshot = async (a: Asked) => JSON.stringify(await db.node.findMany({
    where: { memoryId: a.holdingId }, orderBy: { loc: 'asc' }, select: { id: true, loc: true, revSeq: true, deletedAt: true, description: true },
  })) + JSON.stringify(await db.edge.findMany({ where: { memoryId: a.holdingId }, select: { id: true } }));

  const WRITES: Array<{ name: string; run: (who: Who, a: Asked) => Promise<unknown> }> = [
    { name: 'GraphQL updateNode', run: (w, a) => gql(w, 'mutation($r: String) { updateNode(input: { ref: $r, description: "x" }) { id } }', { r: a.questionId }) },
    { name: 'GraphQL deleteNode', run: (w, a) => gql(w, 'mutation($r: ID!) { deleteNode(nodeRef: $r) }', { r: a.questionId }) },
    { name: 'GraphQL restoreNode', run: (w, a) => gql(w, 'mutation($r: ID!) { restoreNode(nodeRef: $r) { id } }', { r: a.questionId }) },
    { name: 'GraphQL createNode under the log', run: (w, a) => gql(w, 'mutation($m: String) { createNode(input: { memoryRef: $m, loc: "questions:QX", name: "x" }) { id } }', { m: a.holdingId }) },
    { name: 'GraphQL createEdge', run: (w, a) => gql(w, 'mutation($s: ID!, $t: ID!) { createEdge(sourceRef: $s, targetRef: $t, name: "x") { id } }', { s: a.logNodeId, t: a.questionId }) },
    { name: 'MCP amalit_update_node', run: (w, a) => call(w, 'amalit_update_node', { urn: a.nodeUrn, description: 'x' }) },
    { name: 'MCP amalit_delete_node', run: (w, a) => call(w, 'amalit_delete_node', { urn: a.nodeUrn }) },
    { name: 'MCP amalit_create_node', run: (w, a) => call(w, 'amalit_create_node', { urn: `hrn:node:${a.holdingUrn}:questions:QX`, name: 'x' }) },
  ];
  for (const wr of WRITES) {
    it(`${wr.name}: refused for the asker and every outsider, and the memory is unchanged`, async () => {
      const a = await askPrivately();
      const before = await snapshot(a);
      for (const who of OUTSIDERS) {
        const r = await wr.run(who, a);
        const text = typeof r === 'string' ? r : JSON.stringify(r);
        expect(text.includes(NEEDLE), `${who}: ${text.slice(0, 400)}`).toBe(false);
      }
      expect(await snapshot(a)).toBe(before);
    });
  }

  it('MCP question tools: everyone but the member and the asker gets what a missing question gets; the asker cannot answer', async () => {
    const a = await askPrivately();
    const rev = (await db.node.findUniqueOrThrow({ where: { id: a.questionId } })).revSeq;
    const missing = generateId();
    const tools = (ref: string) => [
      ['amalit_get_question', { ref }],
      ['amalit_amend_question', { ref, expectedRevision: rev, reason: 'r', title: 'x' }],
      ['amalit_withdraw_question', { ref, expectedRevision: rev, reason: 'r' }],
      ['amalit_answer_question', { ref, expectedRevision: rev, optionKey: 'yes' }],
    ] as const;
    for (const who of ['mia', 'manager', 'root'] as const) {
      for (const [tool, args] of tools(a.questionId)) {
        const got = (await call(who, tool, args)).split(a.questionId).join('<ref>');
        const none = (await call(who, tool, { ...args, ref: missing })).split(missing).join('<ref>');
        expect(got, `${who} ${tool}`).toBe(none);
      }
    }
    for (const who of ['worker', 'holger'] as const) {
      const text = await call(who, 'amalit_answer_question', { ref: a.questionId, expectedRevision: rev, optionKey: 'yes' });
      expect(text, who).toMatch(/question_not_decider|QUESTION_NOT_DECIDER/i);
    }
    expect(await snapshot(a)).toContain(`"revSeq":${rev}`);
  });

  it('every Question field the asker selects answers without error, and none hands over the memory as an object', async () => {
    const a = await askPrivately();
    const got = await gql('worker', `query($r: ID!) { question(ref: $r) { id urn portalUrl code n logId title state taskId deciderIds assigneeId effectiveAssigneeId
      viewerIsDecider viewerMayAnswer askedAt revSeq private node { id } evidence { __typename } askedBy { __typename } deciders { id } } }`, { r: a.questionId });
    expect(got.errors).toBeUndefined();
    expect(got.data?.question).toMatchObject({ logId: a.logNodeId, taskId: null, private: true, node: null, viewerIsDecider: false, viewerMayAnswer: false });
  });
});

