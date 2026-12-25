/**
 * #8600: the cost of the Task Nodes page's access answers. The page asks one `effectiveAccess(user, resource) { canRead }`
 * per system memory it lists (32 in the measured case, about 113 statements each for a platform admin in 10 Apps, #7093).
 * The list form must answer the same 32 for at most a quarter of 32 x 113 statements, and the statements it adds per extra
 * resource must stay a small constant (the per-caller and per-subject lookups are made once per call, not per resource).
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
/** The statements one more system memory may add to a list call (measured: see the PR); a single call costs about 113. */
const PER_RESOURCE_MAX = 12;
const COST_TEST_TIMEOUT_MS = 120_000;
let admin: string;
const memUrns: string[] = [];
let logged: import('../../../../../generated/prisma/index.js').PrismaClient;
const events: string[] = [];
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
    memUrns.push(`hrn:mem:${m.urn}`);
  }
  const { PrismaClient } = await import('../../../../../generated/prisma/index.js');
  logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
  (logged as any).$on('query', (e: { query: string }) => { events.push(e.query.trim()); });
});
afterAll(async () => { await logged?.$disconnect(); });

const ctx = () => ({ db: logged, userId: admin, roles: ['ADMIN'], workerCredential: null } as unknown as Context);
async function op(query: string, variables: Record<string, unknown>): Promise<{ statements: number; data: unknown }> {
  let data: unknown;
  const statements = (await counted(async () => {
    const res = await server.executeOperation({ query, variables }, { contextValue: ctx() });
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(res.body.singleResult.errors).toBeUndefined();
    data = res.body.singleResult.data;
  })).length;
  return { statements, data };
}
const singleOp = (r: string) => op('query($u: ID!, $r: ID!) { effectiveAccess(user: $u, resource: $r) { canRead } }', { u: admin, r });
const listOp = (rs: string[]) => op('query($u: ID!, $r: [ID!]!) { effectiveAccesses(user: $u, resources: $r) { canRead } }', { u: admin, r: rs });

describe('#8600 the list form\'s statement count', () => {
  it('32 system memories cost at most a quarter of 32 single calls and at most 904 statements (32 x 113 / 4), with the same answers', async () => {
    let before = 0;
    const answers: unknown[] = [];
    for (const r of memUrns) {
      const one = await singleOp(r);
      before += one.statements;
      answers.push((one.data as { effectiveAccess: unknown }).effectiveAccess);
    }
    const after = await listOp(memUrns);
    console.log(`#8600 statements for 32 system memories: ${before} as 32 single calls, ${after.statements} as one list call`);
    expect((after.data as { effectiveAccesses: unknown[] }).effectiveAccesses).toEqual(answers);
    expect(after.statements).toBeLessThanOrEqual(904);
    expect(after.statements * 4).toBeLessThanOrEqual(before);
    // 33 operations of about 200 statements: far past the 5 s default on a shared runner. A timed-out test keeps running, and
    // its statements would land in the next test's counted windows (CI at 152ec731: 21.25 per resource), so the bound is wide.
  }, COST_TEST_TIMEOUT_MS);

  it('the statements grow by a small constant per resource, not by a single call\'s cost', async () => {
    const half = await listOp(memUrns.slice(0, 16));
    const whole = await listOp(memUrns);
    const perResource = (whole.statements - half.statements) / 16;
    console.log(`#8600 list call: ${half.statements} statements for 16, ${whole.statements} for 32 (${perResource} per extra resource)`);
    expect(perResource).toBeLessThanOrEqual(PER_RESOURCE_MAX);
  }, COST_TEST_TIMEOUT_MS);
});
