import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { PrismaClient } from '../../../../../generated/prisma/index.js';
import type { Role } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { QueryCount3638 } from '../../../../../shared/test/diagnostics/queryCount3638.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { approveUserMergeConsent, beginUserMergeConsent, isMergeOrgSupport } from '../../../lib/userMergeConsent.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import type { ImpersonationContext } from '../../../lib/auth/impersonation.js';

// amalit-server#8394 (split from #8373, items 2 and 6; cor:api:010:02 'Who May Call It', Vera's FIT on the issue):
// (1) the three merge doors (begin, approve, execute) refuse every principal that is not a person acting as themselves
//     with FORBIDDEN, through one gate. The list is the law's, the same on all three doors.
// (2) org support asks the database for one org where the starter is ADMIN/OWNER and both accounts are live members.
//     Its answers are pinned as on main, and so is its cost: one statement, however many orgs the three belong to.
// These pins are green on main and stay green: the change is a refactor with unchanged refusals.

beforeEach(() => cleanDb(db));

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const forbidden = { extensions: { code: 'FORBIDDEN' } };

/** Runs a call in the request-actor scope a principal needs; most need none. */
type Scope = <T>(fn: () => Promise<T>) => Promise<T>;
const plain: Scope = (fn) => fn();
/** `prepare` writes the rows a principal stands on (for the account holder `holderId`) and returns its extra context. */
interface Principal { label: string; extra: Partial<AuthRequest>; scope?: Scope; prepare?: (holderId: string) => Promise<Partial<AuthRequest>> }

/** BLIND P3 (Andi): a session row bound to a worker the holder holds, so the pin does not rest on a dangling session id. */
async function workerSession(holderId: string): Promise<Partial<AuthRequest>> {
  const o = await db.organization.create({ data: { id: generateId(), name: 'M8394 Org', urn: `m8394-${generateId()}.test` } });
  const app = await db.app.create({ data: { organizationId: o.id, name: 'M8394 App', urn: `${o.urn}:app` } });
  const agent = await db.agent.create({ data: { organizationId: o.id, name: 'M8394 Agent', urn: `${o.urn}:agent` } });
  const worker = await db.worker.create({ data: { appId: app.id, agentId: agent.id, name: 'M8394 Worker', slug: 'm8394-worker',
    heldByUserId: holderId, signature: '', trailer: '' } });
  const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holderId, tool: 'vitest' } });
  return { sessionId: session.id };
}

/** A session row with NO worker, held by the account holder: the credential is bound to a real session, but not to a worker. */
async function workerlessSession(holderId: string): Promise<Partial<AuthRequest>> {
  const session = await db.session.create({ data: { id: generateId(), userId: holderId, tool: 'vitest' } });
  expect(session.workerId).toBeNull();
  return { sessionId: session.id };
}

/** The principal's whole context for the holder: its fixed extra, then whatever its rows add. */
const extraFor = async ({ extra, prepare }: Principal, holderId: string) => ({ ...extra, ...(await prepare?.(holderId)) });

const impersonation: ImpersonationContext = { sessionId: 'imp', actorUserId: 'admin', orgId: 'org', expiresAt: new Date(Date.now() + 60_000) };

/**
 * The principal classes cor:api:010:02 names (Vera's FIT on #8394), each carried by the right account holder, so only the
 * gate stands between it and the act. The first four keep `userId`: the shared person gate admits them, and the merge
 * doors refuse them all the same.
 */
const PRINCIPALS: Principal[] = [
  { label: 'a user API key', extra: { apiKeyId: 'm8394-key' } },
  { label: 'an OAuth client key', extra: { apiKeyId: 'm8394-oauth-key', oauthClientId: 'm8394-client', oauthScopes: ['read'] } as Partial<AuthRequest> },
  { label: 'an App key', extra: { appId: 'm8394-app', appKeyId: 'm8394-app-key' } as Partial<AuthRequest> },
  { label: 'a session-bound credential', extra: { sessionId: 'm8394-session' } },
  { label: 'a worker-bound session, with its session row', extra: {}, prepare: workerSession },
  { label: 'a session-bound credential on a real session row with no worker', extra: {}, prepare: workerlessSession },
  { label: 'an impersonation', extra: { impersonation } },
  { label: 'no user', extra: { userId: undefined } },
  { label: 'a refused session binding', extra: { sessionBindingRefused: true } as Partial<AuthRequest> },
  { label: 'a worker credential', extra: { workerCredential: { id: 'cred', sessionId: 'sess', workerId: 'worker' } } as Partial<AuthRequest> },
  { label: 'a bound MCP worker', extra: {}, scope: (fn) => runAsActor({ workerId: 'm8394-worker', agentId: 'm8394-agent' }, fn) },
  { label: 'an ambiguous MCP actor', extra: {}, scope: (fn) => runAsActor({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] }, fn) },
  { label: 'a run principal', extra: { clientId: 'run:m8394-run' } },
];

/** An ordinary person's unbound sign-in JWT context: no platform role. */
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ db, userId, roles: ['READER'], signInCredential: true, ...extra } as AuthRequest);

async function pair() {
  const source = await db.user.create({ data: { handle: 'm8394-source' } });
  const target = await db.user.create({ data: { handle: 'm8394-target' } });
  return { source, target };
}

/** A consent the source holder started; `approved` has both accounts approve it with a fresh login. */
async function started({ approved }: { approved: boolean }) {
  const p = await pair();
  const { proof } = await beginUserMergeConsent(db, p.source.id, p.target.id, p.source.id, transportRateIdentity({ userId: p.source.id }));
  const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
  const login = { at: row.createdAt.getTime(), method: 'email' as const };
  if (approved) {
    await approveUserMergeConsent(person(p.source.id, { login }), proof, p.source.id, p.target.id);
    await approveUserMergeConsent(person(p.target.id, { login }), proof, p.source.id, p.target.id);
  }
  const before = await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } });
  const untouched = async () => {
    expect(await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).toEqual(before);
    expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).toBeNull();
  };
  return { ...p, proof, login, untouched };
}

describe('#8394 item 2: one gate, the same principal list on begin, approve and execute', () => {
  it.each(PRINCIPALS)('begin: the source holder through $label is refused FORBIDDEN and no consent is written', async (principal) => {
    const { scope = plain } = principal;
    const p = await pair();
    const extra = await extraFor(principal, p.source.id);
    await expect(scope(() => orgMutations.beginMergeUsersConsent({}, { source: p.source.id, target: p.target.id }, person(p.source.id, extra))))
      .rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
  });

  it.each(PRINCIPALS)('approve: the source holder through $label, with a fresh login, is refused FORBIDDEN and the consent is untouched', async (principal) => {
    const { scope = plain } = principal;
    const c = await started({ approved: false });
    const extra = await extraFor(principal, c.source.id);
    await expect(scope(() => orgMutations.approveMergeUsersConsent({}, { proof: c.proof, source: c.source.id, target: c.target.id },
      person(c.source.id, { login: c.login, ...extra })))).rejects.toMatchObject(forbidden);
    await c.untouched();
  });

  it.each(PRINCIPALS)('execute: the starter through $label, both approvals in, is refused FORBIDDEN and nothing moves', async (principal) => {
    const { scope = plain } = principal;
    const c = await started({ approved: true });
    const extra = await extraFor(principal, c.source.id);
    await expect(scope(() => orgMutations.mergeUsers({}, { input: { source: c.source.id, target: c.target.id, consentProof: c.proof } },
      person(c.source.id, extra)))).rejects.toMatchObject(forbidden);
    await c.untouched();
  });

  it('the person herself passes all three doors: begin, approve (both), execute', async () => {
    const p = await pair();
    const { proof } = await orgMutations.beginMergeUsersConsent({}, { source: p.source.id, target: p.target.id }, person(p.source.id));
    const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(proof) } });
    const login = { at: row.createdAt.getTime(), method: 'email' as const };
    await expect(orgMutations.approveMergeUsersConsent({}, { proof, source: p.source.id, target: p.target.id }, person(p.source.id, { login }))).resolves.toBe(true);
    await expect(orgMutations.approveMergeUsersConsent({}, { proof, source: p.source.id, target: p.target.id }, person(p.target.id, { login }))).resolves.toBe(true);
    await orgMutations.mergeUsers({}, { input: { source: p.source.id, target: p.target.id, consentProof: proof } }, person(p.source.id));
    expect((await db.user.findUniqueOrThrow({ where: { id: p.source.id } })).deletedAt).not.toBeNull();
  });
});

let orgSeq = 0;
/** An org whose members are the given users with the given org roles; `revoked` members have a deleted membership row. */
async function org(members: Array<[string, Role] | [string, Role, 'revoked']>, { deleted = false } = {}) {
  const id = `m8394-org-${++orgSeq}`;
  await db.organization.create({ data: { id, name: id, urn: `${id}.example`, deletedAt: deleted ? new Date() : null } });
  for (const [userId, role, revoked] of members) {
    await db.orgMember.create({ data: { organizationId: id, userId, role, deletedAt: revoked ? new Date() : null } });
  }
  return id;
}

async function trio() {
  const p = await pair();
  const support = await db.user.create({ data: { handle: 'm8394-support' } });
  return { ...p, support };
}

describe('#8394 item 1: org support, answers as on main', () => {
  it.each(['ADMIN', 'OWNER'] as const)('a two-sided org %s is admitted', async (role) => {
    const t = await trio();
    await org([[t.support.id, role], [t.source.id, 'READER'], [t.target.id, 'READER']]);
    expect(await isMergeOrgSupport(db, t.support.id, t.source.id, t.target.id)).toBe(true);
  });

  it.each([
    ['a one-sided org admin (the target is in another org of hers)', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'ADMIN'], [t.source.id, 'READER']]);
      await org([[t.support.id, 'ADMIN'], [t.target.id, 'READER']]);
    }],
    ['an org CONTRIBUTOR of an org both accounts are in', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'CONTRIBUTOR'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
    }],
    ['an org ADMIN whose own membership is revoked', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'ADMIN', 'revoked'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
    }],
    ['a caller in none of the orgs, while another user is ADMIN of an org both accounts are in (LOCAL P2, Antonio)', async (t: Awaited<ReturnType<typeof trio>>) => {
      const admin = await db.user.create({ data: { handle: 'm8394-other-admin' } });
      await org([[admin.id, 'OWNER'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
    }],
    ['a caller who is ADMIN only of an unrelated org, while another user is ADMIN of the accounts\' org', async (t: Awaited<ReturnType<typeof trio>>) => {
      const admin = await db.user.create({ data: { handle: 'm8394-other-admin' } });
      await org([[admin.id, 'ADMIN'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
      await org([[t.support.id, 'OWNER']]);
    }],
    ['an org ADMIN where the target\'s membership is revoked', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'ADMIN'], [t.source.id, 'READER'], [t.target.id, 'READER', 'revoked']]);
    }],
    ['an org ADMIN where the source\'s membership is revoked', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'ADMIN'], [t.source.id, 'READER', 'revoked'], [t.target.id, 'READER']]);
    }],
    ['an org ADMIN of a deleted org both accounts are in', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'OWNER'], [t.source.id, 'READER'], [t.target.id, 'READER']], { deleted: true });
    }],
    ['the accounts sharing an org the admin is only a READER of, while she admins another org of one of them', async (t: Awaited<ReturnType<typeof trio>>) => {
      await org([[t.support.id, 'READER'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
      await org([[t.support.id, 'OWNER'], [t.source.id, 'READER']]);
    }],
  ] as const)('%s is refused', async (_label, build) => {
    const t = await trio();
    await build(t);
    expect(await isMergeOrgSupport(db, t.support.id, t.source.id, t.target.id)).toBe(false);
  });
});

/** A client that reports each statement, so the counter sees what the predicate sends (QueryCount3638). */
const loggedClient = () => new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
let logged: ReturnType<typeof loggedClient>;
const counter = new QueryCount3638();
beforeAll(() => {
  logged = loggedClient();
  logged.$on('query', (e) => { counter.record(e.query); sent.push(e.query); });
});
afterAll(async () => { await logged.$disconnect(); });

/** What the predicate sends: the statement count (QueryCount3638) and the statements themselves. */
const sent: string[] = [];
const statements = async (fn: () => Promise<unknown>) => {
  sent.length = 0;
  counter.begin();
  let count = -1;
  try { await fn(); } finally { count = counter.end().sqlCount; }
  return count;
};

describe('#8394 item 1: org support costs one statement, however many orgs the three belong to', () => {
  it.each([true, false])('with 40 orgs each (admitted: %s), the predicate sends one statement, which asks for one row', async (admitted) => {
    const t = await trio();
    for (let i = 0; i < 40; i++) {
      await org([[t.support.id, 'ADMIN'], [t.source.id, 'READER']]);
      await org([[t.target.id, 'READER'], [t.support.id, 'CONTRIBUTOR']]);
    }
    if (admitted) await org([[t.support.id, 'OWNER'], [t.source.id, 'READER'], [t.target.id, 'READER']]);
    let answer: boolean | undefined;
    expect(await statements(async () => { answer = await isMergeOrgSupport(logged, t.support.id, t.source.id, t.target.id); })).toBe(1);
    expect(answer).toBe(admitted);
    // BLIND P2 (Andi): one statement is also what the old load-every-membership findMany sent; what changed is that the
    // database is asked for one org, not every membership of the three. The statement asks for one row.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/\bLIMIT\b/i);
  });
});
