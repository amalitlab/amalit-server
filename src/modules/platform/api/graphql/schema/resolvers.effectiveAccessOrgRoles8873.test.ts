/**
 * #8873 (polish of #8862 / #8709): the pins the per-call membership read left open.
 *  - one call reads the audited subject's memberships ONCE on every resource kind it audits, not on a knowledge memory only
 *    (the single form of each kind, and one list over all of them);
 *  - under an impersonation (`restrictOrgId`) the subject's OTHER organizations grant nothing: not an Agent's org-grant
 *    through a second org of the subject, not a memory subscription of a second org;
 *  - a share on an org-set personal memory admits only a live member of THAT org, not a member of any org.
 * Each pin was run red against its mutant: the `restrictOrgId` filter removed in the Agent arm and in the subscription arm, the
 * share arm widened to any membership, and the per-call slot dropped so a kind reads again.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { computeEffectiveAccess, resolveResource } from '../../../lib/auth/effectiveAccess.js';

const server = new ApolloServer({ typeDefs, resolvers });
let admin: string;
let subject: string;
let orgA: string;
let orgB: string;
let agentId: string;
let knowledgeId: string;
let sharedId: string;
let configId: string;
/** `resolveResource` with the ref taken as the row's id, for the direct `computeEffectiveAccess` calls below. */
const resolveById = (kind: 'memory' | 'agent', id: string) => resolveResource(db, id, {
  parseType: () => kind,
  resolveMemoryRef: async (_db, ref) => ({ id: ref }), resolveAgentRef: async (_db, ref) => ({ id: ref }),
  resolveNodeRef: async () => { throw new Error('unused'); }, resolveAppRef: async () => { throw new Error('unused'); },
  resolveOrgRef: async () => { throw new Error('unused'); }, resolveUserRef: async () => { throw new Error('unused'); },
});
const R = {
  knowledge: 'hrn:mem:a8873.test:know',
  shared: 'hrn:mem:b8873.test:shared',
  app: 'hrn:app:a8873.test:app',
  agent: 'hrn:agent:a8873.test:agent',
  org: 'hrn:org:a8873.test',
};
let logged: import('../../../../../generated/prisma/index.js').PrismaClient;
const bound: { query: string; params: string }[] = [];
let seq = 0;
const seen: string[] = [];
async function barrier(): Promise<void> {
  const text = `SELECT ${870_000 + ++seq} AS barrier`;
  await logged.$queryRawUnsafe(text);
  const deadline = Date.now() + 30_000;
  while (!seen.includes(text)) { if (Date.now() > deadline) throw new Error('lost'); await new Promise((r) => setTimeout(r, 5)); }
}

beforeAll(async () => {
  await cleanDb(db);
  orgA = (await db.organization.create({ data: { name: 'A', urn: 'a8873.test' } })).id;
  orgB = (await db.organization.create({ data: { name: 'B', urn: 'b8873.test' } })).id;
  admin = (await db.user.create({ data: { handle: 'adm8873', roles: ['ADMIN'] } })).id;
  subject = (await db.user.create({ data: { handle: 'sub8873', roles: ['READER'] } })).id;
  // The subject is in BOTH organizations; the impersonation below is scoped to A.
  await db.orgMember.create({ data: { organizationId: orgA, userId: subject, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgB, userId: subject, role: 'ADMIN' } });
  knowledgeId = (await db.memory.create({ data: { name: 'know', urn: 'a8873.test:know', organizationId: orgA, class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  await db.app.create({ data: { name: 'app', urn: 'a8873.test:app', organizationId: orgA } });
  const sys = await db.memory.create({ data: { name: 'sys', urn: 'a8873.test:sys', organizationId: orgA, class: 'system' } });
  agentId = (await db.agent.create({ data: { name: 'agent', urn: 'a8873.test:agent', organizationId: orgA, systemMemoryId: sys.id } })).id;
  configId = (await db.aiServiceConfig.create({ data: { name: 'cfg', organizationId: orgA, provider: 'anthropic', model: 'm' } })).id;
  // A personal memory of org B, shared to the subject: the grantee must be a live member of B (they are in A and B here;
  // the share test below uses a subject who is in A only).
  const owner = (await db.user.create({ data: { handle: 'own8873', roles: ['READER'] } })).id;
  sharedId = (await db.memory.create({ data: { name: 'shared', urn: 'b8873.test:shared', organizationId: orgB, class: 'personal', userId: owner } })).id;
  const { PrismaClient } = await import('../../../../../generated/prisma/index.js');
  logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  (logged as any).$on('query', (e: { query: string; params: string }) => { seen.push(e.query.trim()); bound.push(e); });
});
afterAll(async () => { await logged?.$disconnect(); });

const adminCtx = () => ({ db: logged, userId: admin, roles: ['ADMIN'], workerCredential: null } as unknown as Context);
async function run(query: string, variables: Record<string, unknown>): Promise<void> {
  const res = await server.executeOperation({ query, variables }, { contextValue: adminCtx() });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  expect(res.body.singleResult.errors).toBeUndefined();
}
/** The statements one call made against `org_members` that bind the audited subject's id. */
async function subjectMembershipReads(fn: () => Promise<void>): Promise<number> {
  bound.length = 0;
  await fn();
  await barrier();
  return bound.filter((e) => /FROM "public"\."org_members"/.test(e.query) && e.params.includes(subject)).length;
}

describe('#8873 item 4: one call reads the subject\'s memberships once, on every kind it audits', () => {
  const kinds: [string, () => string][] = [
    ['an organization-visible knowledge memory', () => R.knowledge],
    ['an App', () => R.app],
    ['an Agent', () => R.agent],
    ['an AI service configuration', () => configId],
    ['an organization', () => R.org],
  ];
  for (const [label, ref] of kinds) {
    it(`the single form of ${label}: one read`, async () => {
      expect(await subjectMembershipReads(() => run('query($u: ID!, $r: ID!) { effectiveAccess(user: $u, resource: $r) { canRead } }', { u: subject, r: ref() }))).toBe(1);
    });
  }
  it('one list over all five kinds, each twice: still one read', async () => {
    const refs = kinds.flatMap(([, ref]) => [ref(), ref()]);
    expect(await subjectMembershipReads(() => run('query($u: ID!, $r: [ID!]!) { effectiveAccesses(user: $u, resources: $r) { canRead } }', { u: subject, r: refs }))).toBe(1);
  });
});

describe('#8873 item 5: under an impersonation scoped to org A, the subject\'s org B grants nothing', () => {
  const asSubject = { id: '', roles: ['READER'] as ('READER')[] };
  const sourcesOf = async (kind: 'memory' | 'agent', id: string, restrictOrgId: string | undefined) => {
    const resolved = await resolveById(kind, id);
    if (!resolved) throw new Error(`unresolvable ${kind} ${id}`);
    const out = await computeEffectiveAccess(db, { ...asSubject, id: subject }, resolved, { restrictOrgId });
    return out.grants.map((g) => `${g.source}:${g.via ?? ''}`).sort();
  };

  it('an Agent granted to org B (and not to A): the org-grant shows without the scope, and not under the scope', async () => {
    await db.agentOrgGrant.create({ data: { agentId, orgId: orgB, activatedAt: new Date() } });
    expect(await sourcesOf('agent', agentId, undefined)).toContain('AGENT_SUBSCRIPTION:b8873.test');
    expect((await sourcesOf('agent', agentId, orgA)).filter((s) => s.startsWith('AGENT_SUBSCRIPTION'))).toEqual([]);
    // The scoped org's own grant still shows: the filter narrows, it does not blind the arm.
    await db.agentOrgGrant.create({ data: { agentId, orgId: orgA, activatedAt: new Date() } });
    expect((await sourcesOf('agent', agentId, orgA)).filter((s) => s.startsWith('AGENT_SUBSCRIPTION'))).toEqual(['AGENT_SUBSCRIPTION:a8873.test']);
  });

  it('a memory subscribed to by org B (and not by A): the subscription shows without the scope, and not under it', async () => {
    await db.memorySubscription.create({ data: { memoryId: knowledgeId, organizationId: orgB, role: 'READER' } });
    expect(await sourcesOf('memory', knowledgeId, undefined)).toContain('MEMORY_SUBSCRIPTION:b8873.test');
    expect((await sourcesOf('memory', knowledgeId, orgA)).filter((s) => s.startsWith('MEMORY_SUBSCRIPTION'))).toEqual([]);
  });
});

describe('#8873 item 6: a share on an org-set personal memory admits only a live member of that org', () => {
  it('a subject in org A only, shared a memory of org B: no share grant; in B as well: the grant', async () => {
    const lone = (await db.user.create({ data: { handle: 'lone8873', roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgA, userId: lone, role: 'READER' } });
    const owner = (await db.memory.findUniqueOrThrow({ where: { id: sharedId }, select: { userId: true } })).userId!;
    await db.memoryShare.create({ data: { memoryId: sharedId, granteeId: lone, grantorId: owner, role: 'reader' } });
    const resolved = await resolveById('memory', sharedId);
    if (!resolved) throw new Error('unresolvable');
    const sources = async () => (await computeEffectiveAccess(db, { id: lone, roles: ['READER'] }, resolved)).grants.map((g) => g.source);
    expect(await sources()).not.toContain('MEMORY_SHARE');
    await db.orgMember.create({ data: { organizationId: orgB, userId: lone, role: 'READER' } });
    expect(await sources()).toContain('MEMORY_SHARE');
  });
});
