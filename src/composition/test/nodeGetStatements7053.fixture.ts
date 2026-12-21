/**
 * #7053 — the world and the requests behind one `amalit node get`: the four GraphQL documents the CLI sends (five
 * requests, the revision check twice), asked by a caller shaped like a team member, through the real credential path.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/index.js';

export const id = (name: string) => createHash('sha256').update(`7053:${name}`).digest('hex').slice(0, 32);
export const RAW_KEY = `hdr_user_${'7053'.repeat(16)}`;
export const NODE_URN = 'hrn:node:org7053:notes:docs:n1';
export const NODE_ID = id('node:n1');

export const RESOLVE_URN = 'query ResolveUrn($urn: String!) { resolveUrn(urn: $urn) { id kind memoryId } }';

export const LIVE_REVISIONS = `
query NodeLiveRevisionsContentChecked($refs: [ID!], $memory: ID, $locPrefix: String) {
  nodeBatch(refs: $refs, memory: $memory, locPrefix: $locPrefix) {
    truncated omitted unavailable
    nodes {
      id revision
      authorship { kind authoredAt taskRef taskRevision human { handle urn } }
      contentValidation { state latestReport { outcome nodeRevision reportedAt validationTaskRef validationTaskRevision authorCheck } }
      approvalStatus { state approval { revision approvedAt approvedBy { handle urn } approvedByInfo hash } }
    }
  }
}`;

export const GET_NODE = `
query GetNode($ref: ID!) {
  node(ref: $ref) {
    id urn eventCodeUrn portalUrl memoryId memory { urn } loc name description abstract abstractOriginHash nodeType role
    objectType tags content data properties seq isRunnable createdAt createdByUser { handle urn }
    createdByWorker { name urn } updatedByWorker { name urn } indexTruncated { omittedChunks } updatedAt
    outgoingEdges { id name loc isRunnable priority data target { id name loc memoryId } }
    incomingEdges { id name loc isRunnable priority data source { id loc memoryId } }
  }
}`;

export const COMMENT_SUMMARIES = `
query NodeCommentSummaries($refs: [ID!]!) {
  nodeBatch(refs: $refs) { truncated omitted unavailable nodes { id commentSummary { openThreads resolvedThreads comments } } }
}`;

/** The requests of one `amalit node get <urn>`, in the order the CLI sends them. */
export const NODE_GET: ReadonlyArray<{ name: string; query: string; variables: Record<string, unknown> }> = [
  { name: 'ResolveUrn', query: RESOLVE_URN, variables: { urn: NODE_URN } },
  { name: 'LiveRevisions (urn)', query: LIVE_REVISIONS, variables: { refs: [NODE_URN] } },
  { name: 'GetNode', query: GET_NODE, variables: { ref: NODE_ID } },
  { name: 'LiveRevisions (id)', query: LIVE_REVISIONS, variables: { refs: [NODE_ID] } },
  { name: 'CommentSummaries', query: COMMENT_SUMMARIES, variables: { refs: [NODE_ID] } },
];

/**
 * An org ADMIN who is a member of the team App. That App has two installed Agents: each has its own system memory, and
 * the first carries two knowledge items. The caller holds one Worker, with its working memory. A second App of the same
 * organization is reached by the org role alone.
 */
export async function seedNodeGet(db: PrismaClient): Promise<void> {
  const org = id('org');
  const user = id('user');
  await db.user.create({ data: { id: user, handle: 'reader7053', name: 'Reader', email: 'reader7053@test.invalid', roles: ['READER'] } });
  await db.userApiKey.create({ data: {
    id: id('key'), userId: user, keyHash: createHash('sha256').update(RAW_KEY).digest('hex'), keyPreview: RAW_KEY.slice(-4),
    oauthScopes: [], label: 'test', issuedVia: 'portal', createdBy: user,
  } });
  await db.organization.create({ data: { id: org, urn: 'org7053', name: 'Org 7053' } });
  await db.orgMember.create({ data: { id: id('member'), organizationId: org, userId: user, role: 'ADMIN' } });
  const memory = (name: string, data: Record<string, unknown> = {}) => db.memory.create({ data: {
    id: id(`memory:${name}`), organizationId: org, urn: `org7053:${name}`, name, class: 'knowledge', visibility: 'ORGANIZATION', ...data,
  } as never });
  for (const name of ['notes', 'item1', 'item2']) await memory(name);
  for (const app of ['team', 'other']) {
    await db.app.create({ data: { id: id(`app:${app}`), organizationId: org, urn: `org7053:${app}`, name: app } });
    await memory(`${app}-space`, { class: 'app', visibility: null, appId: id(`app:${app}`) });
  }
  await db.appMember.create({ data: { appId: id('app:team'), userId: user, role: 'member' } });
  for (const agent of ['first', 'second']) {
    await memory(`${agent}-system`, { class: 'system', visibility: null });
    await db.agent.create({ data: {
      id: id(`agent:${agent}`), organizationId: org, urn: `org7053:${agent}`, name: agent, systemMemoryId: id(`memory:${agent}-system`),
    } });
    await db.appAgent.create({ data: { appId: id('app:team'), agentId: id(`agent:${agent}`), createdAt: new Date(agent === 'first' ? 1 : 2) } });
  }
  for (const item of ['item1', 'item2']) {
    await db.agentMemoryItem.create({ data: { id: id(`link:${item}`), agentId: id('agent:first'), memoryId: id(`memory:${item}`), role: 'read-write' } });
  }
  await memory('worker', { class: 'app', visibility: null, appId: id('app:team') });
  await db.worker.create({ data: {
    id: id('worker'), appId: id('app:team'), agentId: id('agent:first'), name: 'Wanda', slug: 'wanda', signature: 's', trailer: 't', memoryId: id('memory:worker'),
    heldByUserId: user, heldAt: new Date(),
  } });
  await db.node.create({ data: { id: NODE_ID, memoryId: id('memory:notes'), loc: 'docs:n1', name: 'N1', content: 'A small node.' } });
}

/** Brings the node to `count` outgoing edges, each to its own node of the same memory. */
export async function addEdges(db: PrismaClient, count: number): Promise<void> {
  for (let i = await db.edge.count({ where: { sourceId: NODE_ID } }); i < count; i++) {
    const target = id(`target:${i}`);
    await db.node.create({ data: { id: target, memoryId: id('memory:notes'), loc: `docs:target${i}`, name: `T${i}` } });
    await db.edge.create({ data: { id: id(`edge:${i}`), memoryId: id('memory:notes'), loc: `docs:n1:to${i}`, sourceId: NODE_ID, targetId: target, name: `to ${i}` } });
  }
}

/** Brings the node to `count` open comment threads, each by another author. */
export async function addComments(db: PrismaClient, count: number): Promise<void> {
  for (let i = await db.commentMeta.count({ where: { targetNodeId: NODE_ID } }); i < count; i++) {
    const comment = id(`comment:${i}`);
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: comment, memoryId: id('memory:notes'), loc: `comment-${i}`, name: 'Comment', nodeType: 'comment', content: 'x' } });
      await tx.commentMeta.create({ data: { nodeId: comment, targetNodeId: NODE_ID, threadState: 'OPEN', authorKey: `u:author${i}` } });
      await tx.edge.create({ data: {
        memoryId: id('memory:notes'), sourceId: comment, targetId: NODE_ID, loc: `comment-${i}-anchor`,
        name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64),
      } });
    });
  }
}

/** A branch of `depth` nodes, each below the one before it. */
export async function addDeepNode(db: PrismaClient, depth: number): Promise<{ top: string; deepest: string }> {
  const ids = Array.from({ length: depth }, (_, i) => id(`deep:${i}`));
  for (const [i, node] of ids.entries()) {
    const loc = Array.from({ length: i + 1 }, (_, n) => `l${n}`).join(':');
    await db.node.create({ data: { id: node, memoryId: id('memory:notes'), loc, name: loc, content: 'x' } });
  }
  return { top: ids[0]!, deepest: ids.at(-1)! };
}

const APP_ONLY_URN = 'hrn:node:org7053:team-space:docs:n1';
/** A node in the team App's own memory, which no organization role reaches: only the App fold does. */
export async function addAppOnlyNode(db: PrismaClient): Promise<void> {
  await db.node.create({ data: { id: id('node:app-only'), memoryId: id('memory:team-space'), loc: 'docs:n1', name: 'N1', content: 'A small node.' } });
}
/** The same request, asked about that node. */
export const appOnly = (variables: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(JSON.stringify(variables).replaceAll(NODE_URN, APP_ONLY_URN).replaceAll(NODE_ID, id('node:app-only')));
