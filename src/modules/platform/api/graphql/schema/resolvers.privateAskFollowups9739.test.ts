/**
 * #9739 (follow-ups from the #9712 reviews of #9642, a question asked privately of one App member), the cleared slice:
 * (1) a refused private ask leaves no member memory behind: the member's holding is made in the ask's own transaction, so every
 *     refusal, before or after it would be made, leaves the memory count as it was (BLIND F8 = QA F1, BLIND delta R7);
 * (2) access that ends between the resolve and the write is judged again inside the write's transaction, the encryption of the
 *     member's memory included: a forced interleave holds the asker's own user anchor (one the outer checks never take), ends the
 *     access while the ask waits on it, and the ask is refused with nothing written (SECURITY F2, BLIND delta R6).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors, type AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { RUN_CLIENT_PREFIX } from '../../../../auth/lib/auth/runPrincipal.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let holger: { id: string };
let rupali: { id: string };
let mia: { id: string };
let stranger: { id: string };
let orgId: string;
let appId: string;
let agentId: string;
let logId: string;
const W1 = 'worker-9739-one';

const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], workerCredential: null, ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

/** Holger's worker, acting as that worker (its session binding sets the actor; the user behind it is Holger). */
const asWorker = <T>(fn: (c: Context) => Promise<T>): Promise<T> =>
  runAsActor({ workerId: W1, agentId: null, userId: holger.id }, () => fn(as(holger.id)));

const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message; }
};
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'May I run the migration on your box?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });
const privately = (extra: Record<string, unknown> = {}) => simple({ private: true, assignee: rupali.id, ...extra });
const askAs = (c: Context, input: Record<string, unknown> = privately()) => M.askQuestion(null, { logRef: logId, input }, c);
const workerAsks = (input: Record<string, unknown> = privately()) => asWorker((c) => askAs(c, input));
const holdingOf = (userId: string) => db.memory.findFirst({ where: { appId, userId, appMemberHolding: true, deletedAt: null } });

/** What a refusal must leave as it was: every memory, every node and every question. */
const footprint = async () => ({ memories: await db.memory.count(), nodes: await db.node.count(), questions: await db.node.count({ where: { role: 'question' } }) });

/**
 * Hold `anchor` exclusively, as a revoker would, and run `during` while it is held: the ask started in `during` passes every
 * check before its transaction and then waits on the anchor inside it, so a change made while it waits lands between the
 * resolve and the write (findings:race-pin-must-hold-an-anchor-the-outer-gate-skips).
 */
async function whileAnchorHeld(anchor: AuthorityAnchor, during: (holderPid: number) => Promise<void>): Promise<void> {
  await db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [anchor], 'exclusive');
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    await during(pid);
  }, { timeout: 30_000 });
}

/**
 * Start the worker's private ask, wait until it is blocked on Holger's user anchor (the last anchor the ask's transaction takes,
 * and one no check before it touches), then run `change` and let the ask go on. Returns the ask's outcome code.
 */
async function askAcross(change: () => Promise<unknown>, input: Record<string, unknown> = privately()): Promise<string> {
  let ask!: Promise<string>;
  await whileAnchorHeld({ kind: 'user', id: holger.id }, async (pid) => {
    ask = codeOf(workerAsks(input));
    await waitForLockWaitersBlockedBy(db, pid);
    await change();
  });
  return ask;
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Team Org', urn: 'team9739.example' } });
  orgId = org.id;
  const mk = (n: number, name: string) =>
    db.user.create({ data: { githubId: 973900 + n, githubUsername: `q-${name}`, handle: `q-${name}` } });
  holger = await mk(1, 'holger'); rupali = await mk(2, 'rupali'); mia = await mk(3, 'mia'); stranger = await mk(4, 'stranger');
  const manager = await mk(5, 'manager');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: manager.id, role: 'ADMIN' },
    ...[holger, rupali, mia, stranger].map((u) => ({ organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' as const })),
  ] });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Team agent', urn: 'team9739.example:agent' } });
  agentId = agent.id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'team9739.example:team', questionDefaultDeciders: [holger.id], mainAgentId: agent.id } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  const shared = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(manager.id));
  await db.memory.update({ where: { id: shared.id }, data: { appId, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [
    ...[holger, rupali, mia].map((u) => ({ appId, userId: u.id, role: 'member' })),
    { appId, userId: manager.id, role: 'owner' },
  ] });
  logId = (await M.createQuestionLog(null, { memoryRef: shared.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, as(manager.id))).row.id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: W1, appId, agentId, name: W1, slug: W1, heldByUserId: holger.id } });
});

describe('#9739 (1) a refused private ask leaves no member memory behind (BLIND F8, QA F1)', () => {
  // Every refusal a first private ask can meet, each with the member having no memory in the App yet. The ones after
  // `QUESTION_TIER_TOO_LOW` are judged only once the place is known, where the holding used to exist already.
  const cases: Array<{ code: string; ask: () => Promise<unknown> }> = [
    { code: 'QUESTION_PRIVATE_ASKER_REFUSED', ask: () => askAs({ db, userId: null, appId, appKeyId: generateId(), roles: [], workerCredential: null } as unknown as Context) },
    { code: 'QUESTION_PRIVATE_ASKER_REFUSED', ask: () => askAs({ db, userId: null, appId, clientId: `${RUN_CLIENT_PREFIX}${generateId()}`, roles: [], workerCredential: null } as unknown as Context) },
    { code: 'QUESTION_INVALID', ask: () => workerAsks(privately({ taskRef: generateId() })) },
    { code: 'QUESTION_INVALID', ask: () => workerAsks(privately({ deciders: [rupali.id] })) },
    { code: 'QUESTION_FORBIDDEN', ask: () => askAs(as(stranger.id)) },
    { code: 'QUESTION_ASSIGNEE_NOT_MEMBER', ask: () => workerAsks(privately({ assignee: stranger.id })) },
    { code: 'QUESTION_AUTHORIZING_NOT_ADDRESSABLE', ask: () => workerAsks(privately({ authorizes: true, grant: { kind: 'x' } })) },
    { code: 'QUESTION_TIER_TOO_LOW', ask: () => workerAsks(privately({ authorizes: true, tier: 'answered', assignee: holger.id })) },
    { code: 'QUESTION_RECOMMENDATION_MISSING', ask: () => workerAsks(privately({ recommendation: undefined })) },
    { code: 'QUESTION_INVALID', ask: () => workerAsks(privately({ recommendation: { key: 'maybe', reason: 'neither' } })) },
    { code: 'QUESTION_INVALID', ask: () => workerAsks(privately({ defaultAction: 'go ahead' })) },
  ];
  it.each(cases.map((c, i) => [i, c.code, c] as const))('refusal %i, %s: refused, and the memory count is unchanged', async (_i, code, c) => {
    const before = await footprint();
    expect(await codeOf(c.ask())).toBe(code);
    expect(await footprint()).toEqual(before);
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('an App with no main Agent cannot make the memory: QUESTION_PRIVATE_UNAVAILABLE, and nothing is made', async () => {
    await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
    const before = await footprint();
    expect(await codeOf(workerAsks())).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  it('control: the same ask, accepted, makes the member\'s memory, its log and the question', async () => {
    const before = await footprint();
    const q = await workerAsks();
    expect((await holdingOf(rupali.id))?.id).toBe(q.row.memoryId);
    expect(await footprint()).toEqual({ memories: before.memories + 1, nodes: before.nodes + 2, questions: before.questions + 1 });
  });
});

describe('#9739 (2) access that ends between the resolve and the write (SECURITY F2, BLIND delta R6)', () => {
  it('the asker leaves the App while a first ask waits: refused, and no memory, log or question is made', async () => {
    const before = await footprint();
    expect(await askAcross(() => db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } }))).toBe('QUESTION_FORBIDDEN');
    expect(await footprint()).toEqual(before);
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('the asker leaves the App while a later ask waits: refused, and nothing is written in the member\'s memory', async () => {
    await askAs(as(mia.id));
    const before = await footprint();
    expect(await askAcross(() => db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } }))).toBe('QUESTION_FORBIDDEN');
    expect(await footprint()).toEqual(before);
  });

  it('the member leaves the App while the ask waits: refused, nothing written', async () => {
    await askAs(as(mia.id));
    const before = await footprint();
    expect(await askAcross(() => db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } }))).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await footprint()).toEqual(before);
  });

  it('the member\'s memory is encrypted while the ask waits: refused as encrypted, nothing written', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { isEncrypted: true } }))).toBe('QUESTION_LOG_ENCRYPTED');
    expect(await footprint()).toEqual(before);
  });

  it('control: with nothing changed while it waits, the same interleaved ask is accepted', async () => {
    await askAs(as(mia.id));
    const before = await footprint();
    expect(await askAcross(async () => undefined)).toBe('NO_ERROR');
    expect((await footprint()).questions).toBe(before.questions + 1);
  });
});
