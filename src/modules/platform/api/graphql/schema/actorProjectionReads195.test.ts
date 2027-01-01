/**
 * hadron-internal#195: a projection that names an Agent, an App, a worker, a user or a session answers as that entity's own read does
 * (cor:acl:110:01 and :02; the worker kind cor:dmo:050:11; the session cor:acl:090:02). One row per caller and entity, through the
 * one helper the fields share (`loadCommentActor` for comments and questions, `loadActorRef` for a node's author, `actorMetaLine`
 * for MCP's `Created by` line) and through the real schema for one field.
 *
 * Harness control: every foreign caller below reads the PUBLIC memory the node sits in, asserted, so a null child cannot come from a
 * refused parent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { loadCommentActor } from '../../../../core/api/graphql/schema/resolvers.comments.js';
import { loadActorRef, nodeAttributionFieldResolvers } from '../../../../core/api/graphql/schema/resolvers.nodeAttribution.js';
import { gatedRequester } from '../../../../core/api/graphql/schema/actorRefGate.js';
import { resolveRevisionEditor } from '../../../../core/api/graphql/schema/resolvers.typeFields.js';
import { actorMetaLine } from '../../../../core/mcp/readProjection.js';
import { coreNeeds } from '../../../../core/needs.js';
import type { AuthContext } from '../../../../auth/middleware/auth.js';
import { grantSigningFieldResolvers } from './resolvers.grantSigning.js';
import { signingFieldResolvers } from '../../../../core/api/graphql/schema/resolvers.signing.js';

type Who = 'member' | 'outsider' | 'foreignKey' | 'anonymous' | 'run' | 'impersonation' | 'admin' | 'ownKey';
type Id = 'pubAgent' | 'orgAgent' | 'personalAgent' | 'retiredAgent' | 'orgApp' | 'userApp' | 'liveWorker' | 'userAppWorker' | 'deletedAppWorker';

const ids = {} as Record<Id | 'member' | 'outsider' | 'owner' | 'admin' | 'orgF' | 'orgH' | 'appF' | 'memory' | 'node' | 'sessionOfApp' | 'sessionNoApp', string>;
const ctxOf = {} as Record<Who, Context>;
let api: ApolloServer<Context>;

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const { org: orgH, graph } = await createDbOrgAndGraph(db, { orgName: `ap195h-${n}`, graphName: 'pub', visibility: 'PUBLIC' });
  const orgF = await db.organization.create({ data: { id: generateId(), name: 'f', urn: `ap195f-${n}` } });
  const user = (key: string, extra: object = {}) => db.user.create({ data: { id: generateId(), githubId: 195_000_000 + n * 10 + key.length, githubUsername: `${key}-${n}`, handle: `${key}-${n}`, name: key, roles: ['READER'], ...extra } });
  const member = await user('member');
  const outsider = await user('outsiderx');
  const owner = await user('ownerxxx');
  const admin = await db.user.create({ data: { id: generateId(), githubId: 195_900_000 + n, githubUsername: `adm-${n}`, handle: `adm-${n}`, name: 'adm', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgH.id, userId: member.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgF.id, userId: outsider.id, role: 'READER' } });
  const agent = (key: string, data: object) => db.agent.create({ data: { id: generateId(), urn: `ap195h-${n}:${key}`, name: key, ...data } });
  const pub = await agent('pub', { organizationId: orgH.id, visibility: 'PUBLIC' });
  const orgAgent = await agent('orgagent', { organizationId: orgH.id, visibility: 'ORGANIZATION' });
  const personal = await agent('personal', { ownerUserId: owner.id, visibility: 'PERSONAL' });
  const retired = await agent('retired', { organizationId: orgH.id, visibility: 'ORGANIZATION', deletedAt: new Date() });
  const appH = await db.app.create({ data: { id: generateId(), organizationId: orgH.id, name: 'AppH', urn: `ap195h-${n}:apph` } });
  const appU = await db.app.create({ data: { id: generateId(), ownerUserId: owner.id, name: 'AppU', urn: `ap195u-${n}:appu` } });
  const appF = await db.app.create({ data: { id: generateId(), organizationId: orgF.id, name: 'AppF', urn: `ap195f-${n}:appf` } });
  const appDel = await db.app.create({ data: { id: generateId(), organizationId: orgH.id, name: 'AppDel', urn: `ap195h-${n}:appdel`, deletedAt: new Date() } });
  const worker = (key: string, appId: string, agentId: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: key, slug: key } });
  const wLive = await worker('wlive', appH.id, orgAgent.id);
  const wUser = await worker('wuser', appU.id, personal.id);
  const wDel = await worker('wdel', appDel.id, orgAgent.id);
  const sApp = await db.session.create({ data: { id: generateId(), appId: appH.id, userId: owner.id, workerId: wLive.id, agentId: orgAgent.id, type: 'DEVELOPER', startedAt: new Date() } });
  // A session with no App, attributed to the owner: its readers are the owner and a platform admin, never an org co-member.
  const sNone = await db.session.create({ data: { id: generateId(), userId: owner.id, type: 'DEVELOPER', startedAt: new Date() } });
  const node = await db.node.create({ data: {
    id: generateId(), memoryId: graph.id, loc: 'authored', name: 'authored', ownerRepo: 'test/repo', tags: [],
    createdByAgentId: orgAgent.id, updatedByAgentId: orgAgent.id, createdByWorkerId: wLive.id, updatedByWorkerId: wLive.id,
  } });
  Object.assign(ids, {
    pubAgent: pub.id, orgAgent: orgAgent.id, personalAgent: personal.id, retiredAgent: retired.id, orgApp: appH.id, userApp: appU.id,
    liveWorker: wLive.id, userAppWorker: wUser.id, deletedAppWorker: wDel.id, member: member.id, outsider: outsider.id, owner: owner.id,
    admin: admin.id, orgF: orgF.id, orgH: orgH.id, appF: appF.id, memory: graph.id, node: node.id, sessionOfApp: sApp.id, sessionNoApp: sNone.id,
  });
  Object.assign(ctxOf, {
    member: { db, userId: member.id, roles: ['READER'] },
    outsider: { db, userId: outsider.id, roles: ['READER'] },
    foreignKey: { db, appId: appF.id },
    anonymous: { db },
    run: { db, userId: outsider.id, appId: appF.id, clientId: 'run:195', roles: ['READER'] },
    impersonation: { db, userId: outsider.id, roles: ['READER'], impersonation: { orgId: orgF.id } },
    admin: { db, userId: admin.id, roles: ['ADMIN'] },
    ownKey: { db, appId: appH.id },
  } as Record<Who, Context>);
  api = new ApolloServer<Context>({ typeDefs, resolvers });
  await api.start();
});
afterEach(async () => { await api.stop(); });

const kindOf = (id: Id): 'agent' | 'app' | 'worker' => (id.endsWith('Agent') ? 'agent' : id.endsWith('App') ? 'app' : 'worker');
const named = async (who: Who, id: Id): Promise<boolean> => (await loadCommentActor({ ...ctxOf[who] }, kindOf(id), ids[id])) !== null;

/** Who reads what, by the entity's own read (see the file header). A row is [who, ...the ids that ARE named]. */
const NAMED: Record<Who, Id[]> = {
  member: ['pubAgent', 'orgAgent', 'retiredAgent', 'orgApp', 'liveWorker', 'userAppWorker'],
  outsider: ['pubAgent', 'liveWorker', 'userAppWorker'],
  foreignKey: ['pubAgent'],
  anonymous: ['pubAgent'],
  run: ['pubAgent'],
  impersonation: ['pubAgent'],
  admin: ['pubAgent', 'orgAgent', 'personalAgent', 'retiredAgent', 'orgApp', 'liveWorker', 'userAppWorker'],
  ownKey: ['pubAgent', 'orgApp', 'liveWorker'],
};
const ALL: Id[] = ['pubAgent', 'orgAgent', 'personalAgent', 'retiredAgent', 'orgApp', 'userApp', 'liveWorker', 'userAppWorker', 'deletedAppWorker'];

describe('hadron-internal#195 a named actor answers as its own read does', () => {
  for (const who of Object.keys(NAMED) as Who[]) {
    it(`${who}: names exactly ${NAMED[who].join(', ') || 'nothing'}`, async () => {
      const got: Id[] = [];
      for (const id of ALL) if (await named(who, id)) got.push(id);
      expect(got.sort()).toEqual([...NAMED[who]].sort());
    });
  }

  it('the node author fields go through the same helper, and a refused one is null whole, the id included', async () => {
    const node = { id: ids.node, memoryId: ids.memory, createdByAgentId: ids.orgAgent, updatedByAgentId: ids.orgAgent, createdByWorkerId: ids.liveWorker, updatedByWorkerId: ids.liveWorker };
    const N = nodeAttributionFieldResolvers.Node;
    for (const f of ['createdByAgent', 'updatedByAgent'] as const) {
      expect(await N[f](node, {}, ctxOf.outsider)).toBeNull();
      expect(await N[f](node, {}, ctxOf.anonymous)).toBeNull();
      expect(await N[f](node, {}, ctxOf.member)).toMatchObject({ id: ids.orgAgent, name: 'orgagent' });
    }
    for (const f of ['createdByWorker', 'updatedByWorker'] as const) {
      expect(await N[f](node, {}, ctxOf.anonymous)).toBeNull();
      expect(await N[f](node, {}, ctxOf.foreignKey)).toBeNull();
      expect(await N[f](node, {}, ctxOf.outsider)).toMatchObject({ id: ids.liveWorker });
      expect(await N[f](node, {}, ctxOf.ownKey)).toMatchObject({ id: ids.liveWorker });
    }
    const R = nodeAttributionFieldResolvers.NodeRevision;
    const rev = { editedByAgentId: ids.orgAgent, editedByWorkerId: ids.liveWorker };
    expect(await R.editedByAgent(rev, {}, ctxOf.outsider)).toBeNull();
    expect(await R.editedByAgent(rev, {}, ctxOf.member)).not.toBeNull();
    expect(await R.editedByWorker(rev, {}, ctxOf.anonymous)).toBeNull();
    expect(await R.editedByWorker(rev, {}, ctxOf.outsider)).not.toBeNull();
    expect(await loadActorRef(ctxOf.anonymous, 'agent', ids.pubAgent)).not.toBeNull();
  });

  it('the real schema: Node.createdByAgent and createdByWorker; harness control: each foreign caller reads the node', async () => {
    const q = `query($r:ID!){ node(ref:$r){ id createdByAgent{ id } createdByWorker{ id } } }`;
    for (const [who, agentSeen, workerSeen] of [['member', true, true], ['outsider', false, true], ['anonymous', false, false], ['foreignKey', false, false]] as const) {
      const r = await api.executeOperation({ query: q, variables: { r: ids.node } }, { contextValue: ctxOf[who] });
      if (r.body.kind !== 'single') throw new Error('unexpected body');
      const node = (r.body.singleResult.data as any)?.node;
      expect(node?.id, `${who} reads the parent`).toBe(ids.node);
      expect(!!node.createdByAgent, `${who} agent`).toBe(agentSeen);
      expect(!!node.createdByWorker, `${who} worker`).toBe(workerSeen);
    }
  });

  it('MCP `Created by` / `Last edited by`: the same reads, single path and batch path; no auth names nothing', async () => {
    const auth = (who: Who) => ({ userId: ctxOf[who].userId, appId: ctxOf[who].appId, roles: ctxOf[who].roles ?? [], clientId: ctxOf[who].clientId, impersonation: ctxOf[who].impersonation }) as unknown as AuthContext;
    expect(await actorMetaLine('Created by', ids.liveWorker, null, auth('member'))).toContain('worker wlive (');
    expect(await actorMetaLine('Created by', ids.liveWorker, null, auth('anonymous'))).toBe('');
    expect(await actorMetaLine('Created by', null, ids.orgAgent, auth('outsider'))).toBe('');
    expect(await actorMetaLine('Created by', null, ids.orgAgent, auth('member'))).toContain('agent orgagent (');
    expect(await actorMetaLine('Created by', null, ids.pubAgent, auth('anonymous'))).toContain('agent pub (');
    expect(await actorMetaLine('Created by', ids.liveWorker, null, undefined)).toBe('');
    // A batch's cache is one call's; a second batch with another caller is judged on its own.
    const one = {}; const two = {};
    expect(await actorMetaLine('Created by', null, ids.orgAgent, auth('member'), one)).not.toBe('');
    expect(await actorMetaLine('Created by', null, ids.orgAgent, auth('outsider'), two)).toBe('');
  });

  it('the cache is per caller: two callers in one process each get their own answer', async () => {
    const a = { ...ctxOf.member };
    const b = { ...ctxOf.outsider };
    expect(await loadCommentActor(a, 'agent', ids.orgAgent)).not.toBeNull();
    expect(await loadCommentActor(b, 'agent', ids.orgAgent)).toBeNull();
    expect(await loadCommentActor(a, 'agent', ids.orgAgent)).not.toBeNull();
  });

  it('a user is named to a signed-in caller or an App key, and to nobody anonymous', async () => {
    expect(await loadCommentActor({ ...ctxOf.outsider }, 'user', ids.member)).toMatchObject({ id: ids.member });
    expect(await loadCommentActor({ ...ctxOf.foreignKey }, 'user', ids.member)).toMatchObject({ id: ids.member });
    expect(await loadCommentActor({ ...ctxOf.anonymous }, 'user', ids.member)).toBeNull();
    expect(await resolveRevisionEditor({ ...ctxOf.anonymous }, [ids.member])).toBeNull();
    expect(await resolveRevisionEditor({ ...ctxOf.outsider }, [ids.member])).toMatchObject({ handle: expect.any(String) });
  });

  it('without a registered gate every worker field is null (core alone)', async () => {
    // Unfill only this slot (an empty answer is what an unfilled slot's default gives): clearing every core slot would also take
    // away the ones the Agent and App reads below rely on, and any slot a later change makes them read.
    const filled = coreNeeds.use('actorGates');
    coreNeeds.provide('actorGates', 'platform', () => null);
    const restore = () => coreNeeds.provide('actorGates', 'platform', filled);
    try {
      for (const who of ['member', 'admin', 'ownKey'] as Who[]) {
        expect(await loadCommentActor({ ...ctxOf[who] }, 'worker', ids.liveWorker)).toBeNull();
        expect(await loadActorRef({ ...ctxOf[who] }, 'worker', ids.liveWorker)).toBeNull();
      }
      expect(await gatedRequester({ ...ctxOf.admin }, { userId: null, appId: null, workerId: ids.liveWorker, sessionId: ids.sessionOfApp })).toEqual({ userId: null, appId: null, workerId: null, sessionId: null });
      // The node's worker fields and a signing request's requester, through the fields themselves.
      const node = { id: ids.node, memoryId: ids.memory, createdByWorkerId: ids.liveWorker, updatedByWorkerId: ids.liveWorker, createdByAgentId: ids.orgAgent };
      for (const f of ['createdByWorker', 'updatedByWorker'] as const) expect(await nodeAttributionFieldResolvers.Node[f](node, {}, { ...ctxOf.admin })).toBeNull();
      const row = { requesterUserId: ids.member, requesterAppId: ids.orgApp, requesterWorkerId: ids.liveWorker, requesterSessionId: ids.sessionOfApp };
      expect(await (signingFieldResolvers.SigningRequest.requestedBy as any)(row, {}, { ...ctxOf.admin })).toMatchObject({ workerId: null, sessionId: null, appId: ids.orgApp });
      // The Agent and the App kinds are core's own and still answer.
      expect(await loadCommentActor({ ...ctxOf.member }, 'agent', ids.orgAgent)).not.toBeNull();
      expect(await loadCommentActor({ ...ctxOf.member }, 'app', ids.orgApp)).not.toBeNull();
      expect(await nodeAttributionFieldResolvers.Node.createdByAgent(node, {}, { ...ctxOf.member })).not.toBeNull();
    } finally { restore(); }
  });
});

describe('hadron-internal#195 who asked for a signature: each part by its own read', () => {
  const requester = (who: Who, over: Partial<Record<'userId' | 'appId' | 'workerId' | 'sessionId', string | null>> = {}) =>
    gatedRequester({ ...ctxOf[who] }, { userId: ids.member, appId: ids.orgApp, workerId: ids.liveWorker, sessionId: ids.sessionOfApp, ...over });

  it('the requester account, the worker, the App and the session', async () => {
    expect(await requester('admin')).toEqual({ userId: ids.member, appId: ids.orgApp, workerId: ids.liveWorker, sessionId: ids.sessionOfApp });
    // The App's own key reads its own App's session; an org co-member reads it too (org membership, any role).
    expect((await requester('ownKey')).sessionId).toBe(ids.sessionOfApp);
    expect((await requester('member')).sessionId).toBe(ids.sessionOfApp);
    for (const who of ['outsider', 'foreignKey', 'anonymous', 'run', 'impersonation'] as Who[]) {
      expect((await requester(who)).sessionId, `${who} session`).toBeNull();
    }
    expect((await requester('anonymous'))).toEqual({ userId: null, appId: null, workerId: null, sessionId: null });
    expect((await requester('outsider'))).toMatchObject({ userId: ids.member, appId: null, workerId: ids.liveWorker });
    expect((await requester('foreignKey'))).toMatchObject({ userId: ids.member, appId: null, workerId: null });
  });

  it('a session with no App: its user and a platform admin read it, an org co-member does not', async () => {
    const own = { ...ctxOf.member, userId: ids.owner } as Context;
    expect((await gatedRequester(own, { userId: null, appId: null, workerId: null, sessionId: ids.sessionNoApp })).sessionId).toBe(ids.sessionNoApp);
    expect((await requester('admin', { sessionId: ids.sessionNoApp })).sessionId).toBe(ids.sessionNoApp);
    expect((await requester('member', { sessionId: ids.sessionNoApp })).sessionId).toBeNull();
  });

  it('both signing producers and both grant-signing producers go through it', async () => {
    const row = { requesterUserId: ids.member, requesterAppId: ids.orgApp, requesterWorkerId: ids.liveWorker, requesterSessionId: ids.sessionOfApp };
    const producers = [
      (c: Context) => (signingFieldResolvers.SigningRequest.requestedBy as any)(row, {}, c),
      (c: Context) => (grantSigningFieldResolvers.GrantSigningRequest.requestedBy as any)(row, {}, c),
      (c: Context) => (grantSigningFieldResolvers.GrantSigningSelection.requestedBy as any)(row, {}, c),
    ];
    for (const p of producers) {
      expect((await p({ ...ctxOf.outsider })).sessionId).toBeNull();
      expect((await p({ ...ctxOf.anonymous }))).toEqual({ userId: null, appId: null, workerId: null, sessionId: null });
      expect((await p({ ...ctxOf.member })).sessionId).toBe(ids.sessionOfApp);
    }
  });
});

describe('hadron-internal#195 Question actors: each id goes with its gated ref', () => {
  const view = (userId: string | null) => ({ shown: { askedBy: { userId, workerId: ids.liveWorker, appId: ids.orgApp } } }) as any;
  const Q = () => (resolvers as any).Question.askedBy as (v: unknown, a: unknown, c: Context) => Promise<Record<string, unknown>>;

  it('askedBy: a refused worker, App or user is null whole, id included', async () => {
    expect(await Q()(view(ids.member), {}, { ...ctxOf.member })).toMatchObject({ userId: ids.member, workerId: ids.liveWorker, appId: ids.orgApp });
    expect(await Q()(view(ids.member), {}, { ...ctxOf.outsider })).toMatchObject({ userId: ids.member, workerId: ids.liveWorker, appId: null, app: null });
    expect(await Q()(view(ids.member), {}, { ...ctxOf.foreignKey })).toMatchObject({ userId: ids.member, workerId: null, appId: null, worker: null });
    expect(await Q()(view(ids.member), {}, { ...ctxOf.anonymous })).toEqual({ userId: null, workerId: null, appId: null, user: null, worker: null, app: null });
  });

  it('a deleted App is not named, as Query.app does not (its own key included)', async () => {
    const del = await db.app.findFirstOrThrow({ where: { name: 'AppDel' } });
    expect(await loadCommentActor({ ...ctxOf.member }, 'app', del.id)).toBeNull();
    expect(await loadCommentActor({ ...ctxOf.admin }, 'app', del.id)).toBeNull();
    expect(await loadCommentActor({ workerCredential: null, db, appId: del.id }, 'app', del.id)).toBeNull();
  });
});

describe('hadron-internal#195 the previous session and the handoff author', () => {
  it('Worker continuity: previousSession and the author session id go only to a caller who may read the session', async () => {
    const ended = new Date();
    await db.session.update({ where: { id: ids.sessionOfApp }, data: { endedAt: ended } });
    // An App member who is not an org member sees the continuity (App participation) and fails the session read.
    const participant = await db.user.create({ data: { id: generateId(), githubId: 195_777_000 + Math.floor(Math.random() * 999), githubUsername: `part-${ids.node.slice(-6)}`, handle: `part-${ids.node.slice(-6)}`, name: 'p', roles: ['READER'] } });
    await db.appMember.create({ data: { appId: ids.orgApp, userId: participant.id, role: 'member' } });
    const c = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
    const q = `query($r:ID!){ worker(ref:$r){ continuity { status previousSession { id } } } }`;
    const read = async (who: Context) => {
      const r = await api.executeOperation({ query: q, variables: { r: ids.liveWorker } }, { contextValue: who });
      if (r.body.kind !== 'single') throw new Error('unexpected body');
      return r.body.singleResult;
    };
    // An org CONTRIBUTOR is a participant and an org member: the session read admits them. The App's own key too.
    const contributor = await db.user.create({ data: { id: generateId(), githubId: 195_778_000 + Math.floor(Math.random() * 999), githubUsername: `con-${ids.node.slice(-6)}`, handle: `con-${ids.node.slice(-6)}`, name: 'c', roles: ['READER'] } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: ids.orgH, userId: contributor.id, role: 'CONTRIBUTOR' } });
    const asParticipant = await read(c(participant.id));
    const asContributor = await read(c(contributor.id));
    const asKey = await read({ workerCredential: null, db, appId: ids.orgApp });
    for (const r of [asContributor, asKey]) {
      expect(r.errors).toBeUndefined();
      expect((r.data as any)?.worker?.continuity?.previousSession?.id).toBe(ids.sessionOfApp);
    }
    expect(asParticipant.errors).toBeUndefined();
    const cont = (asParticipant.data as any)?.worker?.continuity;
    expect(cont, 'the participant reaches the continuity').not.toBeNull();
    expect(cont.previousSession).toBeNull();
    // The status is computed from the unmasked row, so it does not change with the mask.
    expect(cont.status).toBe((asContributor.data as any).worker.continuity.status);

    // The handoff author's session id: the same read.
    const author = (resolvers as any).WorkerContinuity.handoffAuthor;
    const parent = { handoff: {}, handoffWorkerId: ids.liveWorker, handoffEnvelopeSessionId: ids.sessionOfApp };
    expect((await author(parent, {}, c(participant.id))).sessionId).toBeNull();
    expect((await author(parent, {}, c(contributor.id))).sessionId).toBe(ids.sessionOfApp);
    expect((await author(parent, {}, { db, appId: ids.orgApp })).sessionId).toBe(ids.sessionOfApp);
  });
});
