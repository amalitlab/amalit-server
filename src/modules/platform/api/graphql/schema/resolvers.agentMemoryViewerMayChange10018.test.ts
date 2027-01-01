/**
 * hadron-server#10018 (for amalit-portal#3805): `AgentMemoryItem.viewerMayChange`, read from the gate `updateAgentMemoryRole`
 * checks (hrn:node:hadronmemory.com:specs:cor:dmo:050:09).
 *
 * - The matrix: every caller x every item, the field and the mutation on the SAME fixtures, through the schema the server
 *   serves. Field true <=> the mutation accepts; field false <=> it refuses. An item the caller cannot read is not in the answer.
 * - Boolean!, false and never null or an error for a caller who can read the item and not change it.
 * - The cost: what the field adds to a list does not grow with the list.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { startServedSchema } from '../../../../../composition/test/servedSchema.js';
import { QueryCount3638 } from '../../../../../shared/test/diagnostics/queryCount3638.js';

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const M = resolvers.Mutation as Any;
let served: Awaited<ReturnType<typeof startServedSchema>>;
beforeAll(async () => { served = await startServedSchema(); });
afterAll(async () => { await served?.stop(); });

let orgA: string; let orgB: string; let orgC: string;
let admin: string; let contributor: string; let reader: string; let stranger: string; let ended: string; let platformAdmin: string; let bAdmin: string;
const mk = async (data: Record<string, unknown>) => (await db.memory.create({ data: { id: generateId(), name: 'Synthetic', urn: `m${generateId()}`, ...data } as never })).id;
const user = async () => (await db.user.create({ data: { id: generateId(), handle: `u${generateId()}` } })).id;
const agentOf = async (visibility: string) => (await db.agent.create({ data: { id: generateId(), organizationId: orgA, name: 'Synthetic', urn: `a${generateId()}`, visibility } as never })).id;
const link = (agentId: string, memoryId: string) => db.agentMemoryItem.create({ data: { agentId, memoryId, role: 'read' } });
const ctxOf = (userId: string | undefined, extra: Record<string, unknown> = {}): Context => ({ workerCredential: null, db, roles: [], ...(userId ? { userId } : {}), ...extra }) as Context;

const QUERY = 'query($id: ID!) { agent(ref: $id) { memoryItems { memory { id } retrieval viewerMayChange } } }';
async function fieldAnswers(agentId: string, ctx: Context): Promise<Map<string, unknown>> {
  const out = await served.run(QUERY, ctx, { id: agentId });
  expect(out.errors, JSON.stringify(out.errors)).toBeUndefined();
  const items = (out.data as Any)?.agent?.memoryItems ?? [];
  return new Map(items.map((i: Any) => [i.memory.id, i.viewerMayChange]));
}
async function mutationAccepts(agentId: string, memoryId: string, ctx: Context): Promise<boolean> {
  try {
    await M.updateAgentMemoryRole({}, { agentRef: agentId, memoryRef: memoryId, retrieval: true }, ctx);
    return true;
  } catch { return false; }
}

const agents: Record<string, string> = {};
const memories: Record<string, string> = {};

beforeEach(async () => {
  await cleanDb(db);
  const org = async () => (await db.organization.create({ data: { id: generateId(), name: 'Synthetic', urn: `o${generateId()}` } })).id;
  [orgA, orgB, orgC] = [await org(), await org(), await org()];
  [admin, contributor, reader, stranger, ended, platformAdmin, bAdmin] = [await user(), await user(), await user(), await user(), await user(), await user(), await user()];
  await db.orgMember.createMany({ data: [
    { organizationId: orgA, userId: admin, role: 'ADMIN' },
    { organizationId: orgA, userId: contributor, role: 'CONTRIBUTOR' },
    { organizationId: orgA, userId: reader, role: 'READER' },
    { organizationId: orgA, userId: ended, role: 'ADMIN', deletedAt: new Date() },
    // The Agent's admin also reads the foreign organization's memories, so a foreign link can be judged on tenancy and not concealed.
    { organizationId: orgB, userId: admin, role: 'READER' },
    { organizationId: orgB, userId: bAdmin, role: 'ADMIN' },
  ] as never });
  await db.user.update({ where: { id: platformAdmin }, data: { roles: ['ADMIN'] } as never }).catch(() => undefined);
  memories.own = await mk({ organizationId: orgA, class: 'knowledge', visibility: 'ORGANIZATION' });
  memories.ownGroup = await mk({ organizationId: orgA, class: 'group', visibility: 'GROUP' });
  memories.ownPublic = await mk({ organizationId: orgA, class: 'knowledge', visibility: 'PUBLIC' });
  memories.foreignPublic = await mk({ organizationId: orgB, class: 'knowledge', visibility: 'PUBLIC' });
  memories.foreignReadable = await mk({ organizationId: orgB, class: 'knowledge', visibility: 'ORGANIZATION' });
  memories.foreignSubscribed = await mk({ organizationId: orgB, class: 'knowledge', visibility: 'ORGANIZATION' });
  await db.memorySubscription.create({ data: { id: generateId(), memoryId: memories.foreignSubscribed, organizationId: orgA, role: 'READER' } as never });
  memories.foreignHidden = await mk({ organizationId: orgC, class: 'knowledge', visibility: 'ORGANIZATION' });
  // Listed to the admin (the record gate admits them) and refused by the attach gate: an App-scoped memory an org member may open
  // but does not hold content-read on (#653), and a class that has no audience to grant (a legacy personal link).
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgA, name: 'Synthetic', urn: `app${generateId()}` } });
  memories.appScoped = await mk({ organizationId: orgA, class: 'knowledge', visibility: 'ORGANIZATION', appId: app.id });
  memories.personal = await mk({ class: 'personal', userId: admin, ownerUserId: admin });
  agents.org = await agentOf('ORGANIZATION');
  agents.public = await agentOf('PUBLIC');
  for (const m of Object.values(memories)) await link(agents.org, m);
  // A PUBLIC Agent holds read-only PUBLIC knowledge; a link to non-public covered knowledge is the legacy shape the congruence rule refuses to keep.
  await link(agents.public, memories.ownPublic);
  await link(agents.public, memories.own);
});

const callers = (): Array<[string, Context]> => [
  ['the Agent admin', ctxOf(admin)],
  ['an org contributor', ctxOf(contributor)],
  ['an org reader', ctxOf(reader)],
  ['a stranger', ctxOf(stranger)],
  ['an ended membership (deletedAt)', ctxOf(ended)],
  ['a platform administrator', ctxOf(platformAdmin, { roles: ['ADMIN'] })],
  ['the foreign organization admin', ctxOf(bAdmin)],
  ['the admin through an App key', ctxOf(admin, { appId: generateId(), appKeyId: generateId() })],
  ['an App key with no person', ctxOf(undefined, { appId: generateId(), appKeyId: generateId() })],
  ['anonymous', ctxOf(undefined)],
];

describe('#10018: viewerMayChange is the mutation\'s own answer, row by row', () => {
  for (const agentKey of ['org', 'public'] as const) {
    it(`agent ${agentKey}: for every caller and every item the field is true exactly when updateAgentMemoryRole accepts`, async () => {
      const rows: string[] = [];
      let accepted = 0; let refused = 0;
      for (const [name, ctx] of callers()) {
        const answers = await fieldAnswers(agents[agentKey], ctx);
        for (const [memoryId, answer] of answers) {
          expect(typeof answer, `${name} ${memoryId}`).toBe('boolean');
          const mutation = await mutationAccepts(agents[agentKey], memoryId, ctx);
          if (answer !== mutation) rows.push(`${name}: memory ${Object.keys(memories).find((k) => memories[k] === memoryId) ?? memoryId}: field ${String(answer)}, mutation ${mutation ? 'accepts' : 'refuses'}`);
          if (mutation) accepted += 1; else refused += 1;
        }
      }
      expect(rows).toEqual([]);
      // The matrix holds both answers, so a field that is always true or always false fails it.
      if (agentKey === 'org') { expect(accepted).toBeGreaterThan(0); expect(refused).toBeGreaterThan(0); }
    });
  }

  it('what the Agent admin is told, item by item (the gate\'s own reasons)', async () => {
    const answers = await fieldAnswers(agents.org, ctxOf(admin));
    const by = (k: string) => answers.get(memories[k]);
    expect(by('own')).toBe(true);
    expect(by('ownPublic')).toBe(true);
    expect(by('foreignPublic')).toBe(true); // PUBLIC foreign knowledge is a read audience
    expect(by('foreignSubscribed')).toBe(true); // a live subscription counts as read, up to its role
    expect(by('foreignReadable')).toBe(false); // another tenant's, with no subscription: the tenancy refusal
    expect(by('appScoped')).toBe(false); // listed (the record gate admits it) but not held on content-read: the attach gate refuses it
    expect(by('personal')).toBe(false); // a class with no audience to grant (UNSUPPORTED_MEMORY_CLASS)
    expect(answers.has(memories.foreignHidden)).toBe(false); // not readable by the caller: the item is not in the answer
  });

  it('one list over two Agents: the right on each Agent is judged for that Agent (admin of one, reader of the other)', async () => {
    // The caller administers the first Agent's organization and only reads the second's.
    const other = (await db.agent.create({ data: { id: generateId(), organizationId: orgB, name: 'Synthetic', urn: `a${generateId()}`, visibility: 'ORGANIZATION' } as never })).id;
    const foreignOwn = await mk({ organizationId: orgB, class: 'knowledge', visibility: 'ORGANIZATION' });
    await link(other, foreignOwn);
    const out = await served.run('{ agents(limit: 50) { items { id memoryItems { memory { id } viewerMayChange } } } }', ctxOf(admin));
    expect(out.errors, JSON.stringify(out.errors)).toBeUndefined();
    const byAgent = new Map<string, Map<string, unknown>>(((out.data as Any).agents.items as Any[]).map((a) => [a.id, new Map((a.memoryItems as Any[]).map((i) => [i.memory.id, i.viewerMayChange]))]));
    expect(byAgent.get(agents.org)?.get(memories.own)).toBe(true);
    expect(byAgent.get(other)?.get(foreignOwn)).toBe(false);
    expect(await mutationAccepts(other, foreignOwn, ctxOf(admin))).toBe(false);
  });

  it('a caller who can read the item and may not change it gets false, never null or an error', async () => {
    for (const ctx of [ctxOf(contributor), ctxOf(reader)]) {
      const answers = await fieldAnswers(agents.org, ctx);
      expect(answers.get(memories.own)).toBe(false);
    }
  });

  it('an ended membership never authorizes: true while the membership lives, not reachable and refused once it ends', async () => {
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgA, userId: ended } }, data: { deletedAt: null } });
    expect((await fieldAnswers(agents.org, ctxOf(ended))).get(memories.own)).toBe(true);
    expect(await mutationAccepts(agents.org, memories.own, ctxOf(ended))).toBe(true);
    await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgA, userId: ended } }, data: { deletedAt: new Date() } });
    // The ended member no longer reads the Agent, so the item is not in the answer at all, and the mutation refuses.
    expect((await fieldAnswers(agents.org, ctxOf(ended))).has(memories.own)).toBe(false);
    expect(await mutationAccepts(agents.org, memories.own, ctxOf(ended))).toBe(false);
  });

  it('a PUBLIC Agent: PUBLIC knowledge may be changed, non-public covered knowledge may not (the PUBLIC-Agent rule)', async () => {
    const answers = await fieldAnswers(agents.public, ctxOf(admin));
    expect(answers.get(memories.ownPublic)).toBe(true);
    expect(answers.get(memories.own)).toBe(false);
  });

  it('a worker session\'s credential is false: the mutation is not on its surface', async () => {
    const answers = await fieldAnswers(agents.org, ctxOf(admin, { workerCredential: { id: generateId() } }));
    for (const [, answer] of answers) expect(answer).toBe(false);
  });

  it('a fault that is not a refusal is an error, not a false', async () => {
    // Only the subscription read the field's own gate makes (a foreign, non-PUBLIC item) fails; the list itself reads as before.
    const faulty = new Proxy(db, { get: (t, p) => p === 'memory' ? new Proxy(t.memory, { get: (m, k) => k === 'findMany'
      ? (args: Any) => (args?.select?.subscriptions ? Promise.reject(new Error('database fault')) : (m as Any).findMany(args))
      : (m as Any)[k]?.bind?.(m) ?? (m as Any)[k] }) : (t as Any)[p] });
    const out = await served.run('query($id: ID!) { agent(ref: $id) { memoryItems { viewerMayChange } } }', ctxOf(admin, { db: faulty }), { id: agents.org });
    expect(out.errors).toBeDefined();
  });

  it('the schema description names the rule and the mutation it reads', async () => {
    const out = await served.run('{ __type(name: "AgentMemoryItem") { fields { name type { kind ofType { name } } description } } }', ctxOf(admin));
    const field = ((out.data as Any).__type.fields as Any[]).find((f) => f.name === 'viewerMayChange');
    expect(field.type).toEqual({ kind: 'NON_NULL', ofType: { name: 'Boolean' } });
    expect(field.description).toContain('cor:dmo:050:09');
    expect(field.description).toContain('updateAgentMemoryRole');
  });
});

describe('#10018: what the field adds to a list does not grow with the list', () => {
  const FENCE = 'viewer_may_change_fence_10018';
  let logged: PrismaClient;
  const counter = new QueryCount3638();
  let fenceSeen: (() => void) | undefined;
  beforeAll(() => {
    logged = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    (logged as Any).$on('query', (event: { query: string }) => {
      if (event.query.includes(FENCE)) fenceSeen?.(); else counter.record(event.query);
    });
  });
  afterAll(async () => { await logged?.$disconnect(); });

  async function statements(agentId: string, query: string): Promise<number> {
    const ctx = ctxOf(admin, { db: logged });
    counter.begin();
    const out = await served.run(query, ctx, { id: agentId });
    const fence = new Promise<void>((done) => { fenceSeen = done; });
    await logged.$queryRawUnsafe(`SELECT 1 /* ${FENCE} */`);
    await fence;
    const { sqlCount } = counter.end();
    expect(out.errors, JSON.stringify(out.errors)).toBeUndefined();
    return sqlCount;
  }
  const WITH = 'query($id: ID!) { agent(ref: $id) { memoryItems { memory { id } viewerMayChange } } }';
  const WITHOUT = 'query($id: ID!) { agent(ref: $id) { memoryItems { memory { id } } } }';

  async function grow(agentId: string, n: number) {
    for (let i = 0; i < n; i += 1) {
      await link(agentId, await mk({ organizationId: orgA, class: 'knowledge', visibility: 'ORGANIZATION' }));
      await link(agentId, await mk({ organizationId: orgB, class: 'knowledge', visibility: 'PUBLIC' }));
      // Foreign and not PUBLIC: judged on a live subscription of the Agent's organization.
      const subscribed = await mk({ organizationId: orgB, class: 'knowledge', visibility: 'ORGANIZATION' });
      await db.memorySubscription.create({ data: { id: generateId(), memoryId: subscribed, organizationId: orgA, role: 'READER' } as never });
      await link(agentId, subscribed);
    }
  }

  it('the statements the field adds are the same at 3 x 8 and 3 x 25 items', async () => {
    const agentId = await agentOf('ORGANIZATION');
    await grow(agentId, 8);
    const small = { without: await statements(agentId, WITHOUT), with: await statements(agentId, WITH) };
    await grow(agentId, 17);
    const large = { without: await statements(agentId, WITHOUT), with: await statements(agentId, WITH) };
    const items = await db.agentMemoryItem.count({ where: { agentId } });
    expect(items).toBe(75);
    expect(large.with - large.without).toBe(small.with - small.without);
    console.info(`#10018 statements: 24 items ${small.without} -> ${small.with}; 75 items ${large.without} -> ${large.with}`);
  }, 120000);
});
