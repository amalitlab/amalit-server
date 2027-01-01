/**
 * #8600: the cost of the Task Nodes page's access answers. The page asks one `effectiveAccess(user, resource) { canRead }`
 * per system memory it lists (32 in #7093's case, a platform admin in 10 Apps). The list form must answer the same 32 for
 * at most a quarter of what the 32 single calls cost, measured here in the same run, and each extra resource may add only
 * that resource's own reads: the per-caller and per-subject lookups are made once per call, not once per resource.
 *
 * The counter is #5397's (resolvers.appUserMemoryClassesCost5267.test.ts): every statement between two awaited barrier
 * statements, without the pool's bare `SELECT 1` ping, so a late query event never lands in the next window.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const server = new ApolloServer({ typeDefs, resolvers });
/**
 * The reads one more system memory of an App already seen adds to a list call: its own rows, nothing about the caller or
 * the subject. (The first resource of each App also reads that App's attribution, its row and the subject's membership,
 * memoized for the rest of the call; the per-resource window below starts after every App has been seen.)
 */
const SYSTEM_MEMORY_READS = [
  'the memory by URN (resolving the ref)',
  'the memory row, for the caller\'s open check',
  'the memory row, for the audit',
  'the workers pointing at it (the open check\'s reach)',
  'the system memory row, for admission',
  'the system memory row, for the grant fold',
  'its Agent, for admission',
  'its Agent, for the grant fold',
  'its organization, for admission',
  'its organization, for the grant fold',
] as const;
/**
 * The reads one more organization-visible knowledge memory adds for an ordinary org member. The subject's memberships are
 * not among them (#8709): a call reads them once, whatever it lists.
 */
const KNOWLEDGE_MEMORY_READS = [
  'the memory by URN (resolving the ref)',
  'the memory row, for the caller\'s open check',
  'the memory row, for the audit',
  'the workers pointing at it (the open check\'s reach)',
  'its organization',
  'the subject\'s organizations\' subscriptions to it',
  'the subject\'s principal grants on it',
] as const;
const COST_TEST_TIMEOUT_MS = 120_000;
let admin: string;
let member: string;
const memUrns: string[] = [];
/** The App of the Agent behind each of `memUrns`, in the same order. */
const memAppIds: string[] = [];
const knowUrns: string[] = [];
let logged: import('../../../../../generated/prisma/index.js').PrismaClient;
const events: string[] = [];
const bound: { query: string; params: string }[] = [];
let seq = 0;
/** #5397's barrier: a unique statement, awaited until its own query event has arrived. */
async function barrier(): Promise<number> {
  const text = `SELECT ${900_000 + ++seq} AS barrier`;
  await logged.$queryRawUnsafe(text);
  const deadline = Date.now() + 30_000;
  while (!events.includes(text)) { if (Date.now() > deadline) throw new Error('lost'); await new Promise((r) => setTimeout(r, 5)); }
  return events.indexOf(text);
}
async function counted(fn: () => Promise<unknown>): Promise<string[]> {
  const from = await barrier(); await fn(); const to = await barrier();
  return events.slice(from + 1, to).filter((q) => q !== 'SELECT 1');
}
beforeAll(async () => {
  await cleanDb(db);
  admin = (await db.user.create({ data: { handle: 'adm8600', roles: ['ADMIN'] } })).id;
  const org = await db.organization.create({ data: { name: 'O', urn: 'o8600.test' } });
  // The platform admin of #7093's measurement: an org member who takes part in 10 Apps, over 32 installed Agents' system memories.
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'CONTRIBUTOR' } });
  const apps: string[] = [];
  for (let i = 0; i < 10; i++) {
    const app = await db.app.create({ data: { name: `a${i}`, urn: `o8600.test:a${i}`, organizationId: org.id } });
    await db.appMember.create({ data: { appId: app.id, userId: admin, role: 'member' } });
    apps.push(app.id);
  }
  for (let i = 0; i < 32; i++) {
    const m = await db.memory.create({ data: { name: `s${i}`, urn: `o8600.test:s${i}`, organizationId: org.id, class: 'system' } });
    const ag = await db.agent.create({ data: { name: `g${i}`, urn: `o8600.test:g${i}`, organizationId: org.id, systemMemoryId: m.id } });
    await db.appAgent.create({ data: { appId: apps[i % 10]!, agentId: ag.id } });
    memAppIds.push(apps[i % 10]!);
    memUrns.push(`hrn:mem:${m.urn}`);
  }
  // An ordinary org member's page of 32 organization-visible knowledge memories: no system-memory fold at all.
  member = (await db.user.create({ data: { handle: 'mem8600', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
  for (let i = 0; i < 32; i++) {
    const m = await db.memory.create({ data: { name: `k${i}`, urn: `o8600.test:k${i}`, organizationId: org.id, class: 'knowledge', visibility: 'ORGANIZATION' } });
    knowUrns.push(`hrn:mem:${m.urn}`);
  }
  const { PrismaClient } = await import('../../../../../generated/prisma/index.js');
  logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  (logged as any).$on('query', (e: { query: string; params: string }) => { events.push(e.query.trim()); bound.push(e); });
});
afterAll(async () => { await logged?.$disconnect(); });

const adminCtx = () => ({ db: logged, userId: admin, roles: ['ADMIN'], workerCredential: null } as unknown as Context);
const memberCtx = () => ({ db: logged, userId: member, roles: ['READER'], workerCredential: null } as unknown as Context);
async function op(query: string, variables: Record<string, unknown>, ctx: () => Context = adminCtx): Promise<{ statements: number; data: unknown }> {
  let data: unknown;
  const statements = (await counted(async () => {
    const res = await server.executeOperation({ query, variables }, { contextValue: ctx() });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(res.body.singleResult.errors).toBeUndefined();
    data = res.body.singleResult.data;
  })).length;
  return { statements, data };
}
const singleOp = (r: string, u = admin, c = adminCtx) => op('query($u: ID!, $r: ID!) { effectiveAccess(user: $u, resource: $r) { canRead } }', { u, r }, c);
const listOp = (rs: string[], u = admin, c = adminCtx) => op('query($u: ID!, $r: [ID!]!) { effectiveAccesses(user: $u, resources: $r) { canRead } }', { u, r: rs }, c);

/** The single calls' total and answers, then the one list call's: the same answers, for at most `1 / divisor` of the total. */
async function expectShare(refs: string[], u: string, c: () => Context, divisor: number): Promise<void> {
  let before = 0;
  const answers: unknown[] = [];
  for (const r of refs) {
    const one = await singleOp(r, u, c);
    before += one.statements;
    answers.push((one.data as { effectiveAccess: unknown }).effectiveAccess);
  }
  const after = await listOp(refs, u, c);
  console.log(`#8600 statements for ${refs.length} resources: ${before} as single calls, ${after.statements} as one list call`);
  expect((after.data as { effectiveAccesses: unknown[] }).effectiveAccesses).toEqual(answers);
  expect(after.statements * divisor).toBeLessThanOrEqual(before);
}

/** What the list call adds per resource between its first 16 and all 32 (every App already seen in the first 16). */
async function perExtraResource(refs: string[], u: string, c: () => Context): Promise<number> {
  const half = await listOp(refs.slice(0, 16), u, c);
  const whole = await listOp(refs, u, c);
  const per = (whole.statements - half.statements) / 16;
  console.log(`#8600 list call: ${half.statements} statements for 16, ${whole.statements} for 32 (${per} per extra resource)`);
  return per;
}

// Each test runs dozens of operations of up to about 200 statements: far past the 5 s default on a shared runner. A test that
// times out keeps running, and its statements would land in the next test's counted windows, so the timeout is wide.
describe('#8600 the list form\'s statement count', () => {
  it('32 system memories, a platform admin in 10 Apps: the same answers for at most a quarter of 32 single calls', async () => {
    await expectShare(memUrns, admin, adminCtx, 4);
  }, COST_TEST_TIMEOUT_MS);

  it('a system memory adds only its own reads, none about the caller or the subject', async () => {
    // `perExtraResource` compares 16 resources with 32: an App first seen in the second half would add its own reads.
    expect(new Set(memAppIds.slice(0, 16))).toEqual(new Set(memAppIds));
    expect(await perExtraResource(memUrns, admin, adminCtx)).toBeLessThanOrEqual(SYSTEM_MEMORY_READS.length);
  }, COST_TEST_TIMEOUT_MS);

  // A knowledge memory's single call is small (no system-memory fold), so the list shares only the subject and caller reads.
  it('32 knowledge memories, an ordinary org member: the same answers, never more than the 32 single calls', async () => {
    await expectShare(knowUrns, member, memberCtx, 1);
  }, COST_TEST_TIMEOUT_MS);

  it('a knowledge memory adds at most the reads listed for it', async () => {
    expect(await perExtraResource(knowUrns, member, memberCtx)).toBeLessThanOrEqual(KNOWLEDGE_MEMORY_READS.length);
  }, COST_TEST_TIMEOUT_MS);

  // #8709: a cross-subject audit, so the caller gate's reads (the caller's memberships) and the audit's (the subject's) are
  // told apart by whose user id each statement binds.
  it('one call reads the audited subject\'s memberships once: the single form, and a list of 32', async () => {
    const reads = async (fn: () => Promise<unknown>) => {
      bound.length = 0;
      await fn();
      await barrier();
      return bound.filter((e) => /FROM "public"\."org_members"/.test(e.query) && e.params.includes(member)).length;
    };
    expect(await reads(() => singleOp(knowUrns[0]!, member, adminCtx))).toBe(1);
    expect(await reads(() => listOp(knowUrns, member, adminCtx))).toBe(1);
  }, COST_TEST_TIMEOUT_MS);
});
