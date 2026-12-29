/**
 * #9214 (#8888 follow-up, BLIND F9): the Channel member list's per-row fields (`ChannelMember.user`, `.worker`,
 * `ChannelMemberWorker.agent`) are batched per request, and `callerWorkerId` reads the session once per request.
 *
 * - The cost is pinned by the Prisma operations the page's fields send (counted on a proxy of the request's client): the
 *   same at 40 rows and at 200.
 * - The answers are the per-row reads' answers, row for row: an anonymized user, an unlicensed derived Worker, an Agent the
 *   reader may not read.
 * - Nothing is shared across callers: the state belongs to the request's context, so a second caller (a context of its
 *   own) is judged afresh, and a context copy starts empty.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { workerDisplayName } from '../../../lib/workerDisplayName.js';

const ChannelF = resolvers.Channel as any;
const MemberF = resolvers.ChannelMember as any;
const WorkerF = resolvers.ChannelMemberWorker as any;
const Q = resolvers.Query as any;

type Row = { id: string };
let org: { id: string; urn: string };
let reader: Row, outsider: Row;
let app: Row, orgAgent: Row, privateAgent: Row, derivedAgent: Row;
let channel: { id: string };
const t = () => generateId().toLowerCase();

/** The request's client, counting each model operation it is asked for. */
function counted() {
  const ops: string[] = [];
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if (typeof prop !== 'string' || typeof v !== 'object' || v === null || prop.startsWith('$') || prop.startsWith('_')) return v;
      return new Proxy(v as object, {
        get(m, op) {
          const f = Reflect.get(m, op);
          return typeof f === 'function' ? (...a: unknown[]) => { ops.push(`${prop}.${String(op)}`); return f.apply(m, a); } : f;
        },
      });
    },
  });
  return { ops, proxy };
}
const ctxOf = (userId: string | undefined, extra: Record<string, unknown> = {}, client: unknown = db): Context =>
  ({ db: client, userId, roles: ['READER'], workerCredential: null, membershipReadsCache: new Map(), ...extra }) as Context;

/** What the page's fields answer for every row of the first page, the way a query would resolve them. */
async function resolvePage(ctx: Context, first: number) {
  const page = await ChannelF.members({ id: channel.id }, { first }, ctx);
  const rows = await Promise.all(
    page.items.map(async (m: any) => {
      const user = await MemberF.user(m, {}, ctx);
      const worker = await MemberF.worker(m, {}, ctx);
      const agent = worker ? await WorkerF.agent(worker, {}, ctx) : undefined;
      return { id: m.id, user, worker: worker && { id: worker.id, displayName: WorkerF.displayName(worker) }, agent: agent && { id: agent.id } };
    }),
  );
  return { page, rows };
}

/** The per-row reads this change replaced, as the reference answer for one page. */
async function perRow(ctx: Context, items: any[]) {
  const visible = new Map<string, Set<string>>();
  return Promise.all(
    items.map(async (m) => {
      let user = null;
      if (m.userId) {
        const u = await db.user.findUnique({ where: { id: m.userId }, select: { handle: true, name: true } });
        user = u ? { handle: u.handle, displayName: u.name?.trim() || u.handle } : null;
      }
      let worker = null;
      let agent: { id: string } | undefined;
      if (m.workerId) {
        const w = await db.worker.findUnique({
          where: { id: m.workerId },
          select: { id: true, name: true, slug: true, runBy: true, appId: true, agentId: true, app: { select: { urn: true } } },
        });
        const hidden = w ? (await import('../../../lib/workerLicenceVisibility.js')).unlicensedDerivedWorkerIds(db, w.appId) : null;
        if (w && hidden && !(await hidden).has(w.id)) {
          worker = { id: w.id, displayName: workerDisplayName(w, w.app.urn) };
          const a = await db.agent.findUnique({ where: { id: w.agentId } });
          const { readableNestedAgent } = await import('./resolvers.helpers.nestedAgent.js');
          const ok = await readableNestedAgent(ctx, a);
          agent = ok ? { id: ok.id } : undefined;
        }
      }
      void visible;
      return { id: m.id, user, worker, agent: worker ? agent ?? null : undefined };
    }),
  );
}

async function addRows(users: number, workers: number) {
  const tag = t();
  const made = await Promise.all(
    Array.from({ length: users }, (_, i) => db.user.create({ data: { handle: `u${i}-${tag}`, name: i % 7 === 0 ? `  Name ${i}  ` : null } })),
  );
  await db.channelMember.createMany({ data: made.map((u) => ({ id: generateId(), channelId: channel.id, userId: u.id })) });
  for (let i = 0; i < workers; i++) {
    // Every third Worker is the derived install whose licence is revoked (hidden), every fifth casts the private Agent.
    const agentId = i % 3 === 0 ? derivedAgent.id : i % 5 === 0 ? privateAgent.id : orgAgent.id;
    const w = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: `W${i}-${tag}`, slug: `w${i}-${tag}`, ...(i % 3 === 0 ? { viaImportOfAgentId: orgAgent.id } : {}) },
    });
    await db.channelMember.create({ data: { channelId: channel.id, workerId: w.id } });
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const tag = t();
  org = await db.organization.create({ data: { name: 'lo', urn: `lo-${tag}.example` } });
  reader = await db.user.create({ data: { handle: `lo-reader-${tag}` } });
  outsider = await db.user.create({ data: { handle: `lo-out-${tag}` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  const agent = (name: string, visibility: 'ORGANIZATION') =>
    db.agent.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}`, visibility } });
  orgAgent = await agent('alpha', 'ORGANIZATION');
  // Not readable by a plain org member: private to the org's agent owner.
  privateAgent = await db.agent.create({ data: { name: 'hidden', urn: `lo-hidden-${t()}.example:hidden`, visibility: 'PERSONAL', ownerUserId: outsider.id } });
  derivedAgent = await agent('beta', 'ORGANIZATION');
  app = await db.app.create({ data: { organizationId: org.id, name: 'lo-app', urn: `${org.urn}:lo-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: orgAgent.id } });
  await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: derivedAgent.id, activatedAt: new Date(), revokedAt: new Date() } });
  await db.agentImport.create({
    data: { parentAgentId: orgAgent.id, importedAgentId: derivedAgent.id, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: derivedAgent.id },
  });
  const memory = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:hall`, name: 'hall', class: 'knowledge' as never, visibility: 'ORGANIZATION' } });
  channel = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:hall', name: 'hall', createdBy: reader.id })).channel;
});

describe('Channel member list fields are batched per request (#9214)', () => {
  it('sends the same operations for 40 rows as for 200', async () => {
    await addRows(30, 10);
    const small = counted();
    await resolvePage(ctxOf(reader.id, {}, small.proxy), 200);
    await addRows(130, 20);
    const big = counted();
    const { page } = await resolvePage(ctxOf(reader.id, {}, big.proxy), 200);
    expect(page.items.length).toBeGreaterThan(170); // 190 rows less the hidden derived Workers
    const fields = (ops: string[]) => ops.filter((o) => /^(user|worker|agent)\.find/.test(o)).sort();
    // The page's own reads (the channel, the host memory) are the same too, and the per-row fields are one read each.
    expect(fields(big.ops)).toEqual(fields(small.ops));
    expect(fields(big.ops).filter((o) => o === 'user.findMany').length).toBe(1);
    expect(fields(big.ops).filter((o) => o === 'user.findUnique' || o === 'worker.findUnique' || o === 'agent.findUnique')).toEqual([]);
    expect(big.ops.length).toBe(small.ops.length);
  });

  it('answers row for row what the per-row reads answered', async () => {
    await addRows(40, 30);
    // An anonymized person: the row stays, shown by its handle.
    await db.user.updateMany({ where: { handle: { startsWith: 'u0-' } }, data: { name: '   ' } });
    const ctx = ctxOf(reader.id);
    const { page, rows } = await resolvePage(ctx, 200);
    const expected = await perRow(ctxOf(reader.id), page.items);
    const slim = (rs: any[]) => rs.map((r) => ({ id: r.id, user: r.user, worker: r.worker, agent: r.worker ? r.agent ?? null : undefined }));
    expect(slim(rows)).toEqual(expected);
    // The fixture exercises each outcome: a hidden Worker is absent from the page, a private Agent is null, others show.
    expect(rows.some((r: any) => r.user)).toBe(true);
    expect(rows.some((r: any) => r.worker && r.agent)).toBe(true);
    expect(rows.some((r: any) => r.worker && !r.agent)).toBe(true);
  });

  it('shares nothing across callers: each request judges the Agent afresh', async () => {
    await addRows(0, 6);
    const asReader = ctxOf(reader.id);
    const asOutsider = ctxOf(outsider.id);
    const first = await resolvePage(asReader, 50);
    const hiddenForReader = first.rows.filter((r: any) => r.worker && !r.agent).length;
    expect(hiddenForReader).toBeGreaterThan(0);
    // The owner of the private Agent reads it, in a context of their own, after the reader's loaders ran.
    const worker = await db.worker.findFirstOrThrow({ where: { agentId: privateAgent.id } });
    expect(await WorkerF.agent({ agentId: privateAgent.id, id: worker.id }, {}, asOutsider)).toMatchObject({ id: privateAgent.id });
    expect(await WorkerF.agent({ agentId: privateAgent.id, id: worker.id }, {}, asReader)).toBeNull();
    // A copy of the context (as a transaction's) loses the query memo and the loaders' answers: it reads the row itself.
    const { withoutRequestCaches } = await import('../../../../auth/lib/auth/authRequest.js');
    const counter = counted();
    const copy = withoutRequestCaches(ctxOf(reader.id, {}, counter.proxy));
    await WorkerF.agent({ agentId: orgAgent.id, id: worker.id }, {}, copy as never);
    expect(counter.ops.filter((o) => o === 'agent.findUnique').length).toBe(1);
    expect(counter.ops.filter((o) => o === 'agent.findMany').length).toBe(0);
  });

  it('reads the caller\'s session once per request, and again for another request', async () => {
    const wk = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: orgAgent.id, name: 'Me', slug: `me-${t()}` } });
    await db.channelMember.create({ data: { channelId: channel.id, workerId: wk.id } });
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId: app.id, userId: reader.id, workerId: wk.id, agentId: orgAgent.id } });
    const c = counted();
    const ctx = ctxOf(reader.id, { sessionId }, c.proxy);
    const mine = () => Q.myChannelMembership({}, { channelRef: channel.id }, ctx);
    const first = await mine();
    await mine();
    await mine();
    // The Worker caller's own row, not its holder's.
    expect(first).toMatchObject({ workerId: wk.id });
    expect(c.ops.filter((o) => o === 'session.findUnique').length).toBe(1);
    const other = counted();
    await Q.myChannelMembership({}, { channelRef: channel.id }, ctxOf(reader.id, { sessionId }, other.proxy));
    expect(other.ops.filter((o) => o === 'session.findUnique').length).toBe(1);
  });

  it('the licence filter still decides a Worker row the field is asked for directly', async () => {
    await addRows(0, 4); // i=0 and i=3 are derived installs with a revoked licence; i=1 and i=2 are licensed
    const hidden = await db.worker.findFirstOrThrow({ where: { agentId: derivedAgent.id, viaImportOfAgentId: orgAgent.id } });
    const shown = await db.worker.findFirstOrThrow({ where: { agentId: orgAgent.id } });
    const ctx = ctxOf(reader.id);
    expect(await MemberF.worker({ workerId: hidden.id }, {}, ctx)).toBeNull();
    expect(await MemberF.worker({ workerId: shown.id }, {}, ctx)).toMatchObject({ id: shown.id });
    expect(await MemberF.worker({ workerId: 'no-such-worker' }, {}, ctx)).toBeNull();
  });

  it('a batch that failed is not remembered: the next ask sends it again', async () => {
    const u = await db.user.create({ data: { handle: `retry-${t()}`, name: 'Retry' } });
    const c = counted();
    let fail = true;
    const flaky = new Proxy(c.proxy, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop !== 'user') return v;
        return new Proxy(v as object, {
          get(m, op) {
            if (op === 'findMany' && fail) return () => { fail = false; return Promise.reject(new Error('transient')); };
            return Reflect.get(m, op);
          },
        });
      },
    });
    const ctx = ctxOf(reader.id, {}, flaky);
    await expect(MemberF.user({ userId: u.id }, {}, ctx)).rejects.toThrow('transient');
    expect(await MemberF.user({ userId: u.id }, {}, ctx)).toEqual({ handle: expect.stringContaining('retry-'), displayName: 'Retry' });
  });

  it('in a mutation (no query memo on the context) each row reads the database as before, so a change in the same request shows', async () => {
    await addRows(3, 0);
    const c = counted();
    const ctx = ctxOf(reader.id, { membershipReadsCache: undefined }, c.proxy);
    const m = await db.channelMember.findFirstOrThrow({ where: { channelId: channel.id, userId: { not: null } } });
    const before = await MemberF.user({ userId: m.userId }, {}, ctx);
    await db.user.update({ where: { id: m.userId! }, data: { name: 'Renamed' } });
    const after = await MemberF.user({ userId: m.userId }, {}, ctx);
    expect(after).toEqual({ handle: before.handle, displayName: 'Renamed' });
    expect(c.ops.filter((o) => o === 'user.findUnique').length).toBe(2);
    expect(c.ops.filter((o) => o === 'user.findMany').length).toBe(0);
  });

  it('in a mutation the Worker licence filter and the Agent read gate still decide each row', async () => {
    await addRows(0, 6);
    const hidden = await db.worker.findFirstOrThrow({ where: { agentId: derivedAgent.id, viaImportOfAgentId: orgAgent.id } });
    const shown = await db.worker.findFirstOrThrow({ where: { agentId: orgAgent.id } });
    const personal = await db.worker.findFirstOrThrow({ where: { agentId: privateAgent.id } });
    const ctx = ctxOf(reader.id, { membershipReadsCache: undefined });
    expect(await MemberF.worker({ workerId: hidden.id }, {}, ctx)).toBeNull();
    expect(await MemberF.worker({ workerId: shown.id }, {}, ctx)).toMatchObject({ id: shown.id });
    expect(await WorkerF.agent({ agentId: privateAgent.id, id: personal.id }, {}, ctx)).toBeNull();
    expect(await WorkerF.agent({ agentId: orgAgent.id, id: shown.id }, {}, ctx)).toMatchObject({ id: orgAgent.id });
    expect(await WorkerF.agent({ agentId: privateAgent.id, id: personal.id }, {}, ctxOf(outsider.id, { membershipReadsCache: undefined }))).toMatchObject({ id: privateAgent.id });
  });
});
