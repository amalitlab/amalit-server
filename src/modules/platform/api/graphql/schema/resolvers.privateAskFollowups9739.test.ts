/**
 * #9739 (follow-ups from the #9712 reviews of #9642, a question asked privately of one App member), the cleared slice:
 * (1) a refused private ask leaves no member memory behind: the member's holding is made in the ask's own transaction, so every
 *     refusal, before or after it would be made, leaves the memory count as it was (BLIND F8 = QA F1, BLIND delta R7);
 * (2) access that ends between the resolve and the write is judged again inside the write's transaction, the encryption of the
 *     member's memory included: a forced interleave holds the asker's own user anchor (one the outer checks never take), ends the
 *     access while the ask waits on it, and the ask is refused with nothing written (SECURITY F2, BLIND delta R6);
 * (3) the pins the reviews found missing: the asker predicate's rows (BLIND F6, delta R6), an asker on the App's list who cannot
 *     answer their own authorizing private question (BLIND delta N2), the member memory's empty, occupied, mirrored and
 *     not-personal cases (BLIND delta R3), and the refs an asker's amend carries (LOCAL F6).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors, type AuthorityAnchor } from '../../../../auth/lib/auth/authorityAnchors.js';
import { RUN_CLIENT_PREFIX } from '../../../../auth/lib/auth/runPrincipal.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { questionDataSchema } from '../../../lib/questions/codec.js';
import { mayReadPrivateQuestion } from '../../../lib/questions/privateQuestionAsker.js';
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
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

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
const dataOf = async (id: string) => questionDataSchema.parse((await db.node.findUniqueOrThrow({ where: { id } })).data);
const revOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).revSeq;
const answerAs = async (id: string, c: Context) => M.answerQuestion(null, { ref: id, input: { optionKey: 'yes' }, expectedRevision: await revOf(id) }, c);
const amendAs = async (id: string, c: Context, input: Record<string, unknown>) =>
  M.amendQuestion(null, { ref: id, input, expectedRevision: await revOf(id), reason: 'clearer' }, c);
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
    // Both the in-transaction right and the write's own check answer QUESTION_LOG_ENCRYPTED, so this pins the refusal, not which
    // of the two fired (#9806 BLIND F6); the PR's mutant run removes both to show the pin goes red.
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

describe('#9739 (2) two first asks at once: one makes the member\'s memory, the other asks into it (#9806 BLIND F2, SECURITY F3)', () => {
  it('both wait on the member\'s user anchor before either makes the memory: one memory, two questions, no error', async () => {
    // Held on Rupali's user anchor, so both asks have passed every check before their transaction and found no memory: each
    // goes the first-ask way. Released, one makes the memory; the other sees it under the locks and asks into it.
    // #9870 (BLIND delta F2): both asks are in `asks` before the wait, so a wait that fails still leaves both settled, never running
    // on into the next test's database.
    const asks: Array<Promise<string>> = [];
    try {
      await whileAnchorHeld({ kind: 'user', id: rupali.id }, async (pid) => {
        asks.push(codeOf(workerAsks(privately({ title: 'One' }))), codeOf(askAs(as(mia.id), privately({ title: 'Two' }))));
        await waitForLockWaitersBlockedBy(db, pid, 2);
      });
    } finally {
      await Promise.allSettled(asks);
    }
    expect(await Promise.all(asks)).toEqual(['NO_ERROR', 'NO_ERROR']);
    expect(await db.memory.count({ where: { appId, userId: rupali.id, appMemberHolding: true } })).toBe(1);
    const holding = (await holdingOf(rupali.id))!;
    expect((await db.node.findMany({ where: { memoryId: holding.id, role: 'question' }, select: { name: true } })).map((n) => n.name.replace(/^Q[A-Z]+: /, '')).sort()).toEqual(['One', 'Two']);
  });
});

describe('#9870 each re-check inside a private ask\'s transaction, alone (SECURITY F1, F2, LOCAL F1)', () => {
  // The transaction judges the ask three times after its anchors: `requirePrivateAskRight` as the entry's authorize callback (A), the
  // encryption and mirror check of `writePrivateAsk` (C) and the same right again in each write's door gate (B), after the log row's
  // lock. Any change that is already there when A runs is also seen by B, so a pin that holds A alone needs a state that is bad
  // when A runs and good again by the time B runs; a pin that holds B alone needs a state that goes bad after A and C. Both are
  // made with two held locks: the asker's user anchor (the ask waits on it before A) and the log row (the ask waits on it after C,
  // before B). A mutant that drops one re-check turns only its pin red; the PR lists them.

  /** Run `during` while a transaction holds a row lock taken by `lock`, and give it that transaction's backend pid. */
  async function whileRowHeld(lock: (tx: Prisma.TransactionClient) => Promise<unknown>, during: (holderPid: number) => Promise<void>): Promise<void> {
    await db.$transaction(async (tx) => {
      await lock(tx);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      await during(pid);
    }, { timeout: 30_000 });
  }

  /** Hold the member's log row exclusively, as a writer of the log would: the ask waits on it after its first two re-checks and before its door gates. */
  async function whileLogRowHeld(holdingId: string, during: (holderPid: number) => Promise<void>): Promise<void> {
    const log = await db.node.findUniqueOrThrow({ where: { loc_memoryId: { loc: 'questions', memoryId: holdingId } }, select: { id: true } });
    await whileRowHeld((tx) => tx.$queryRaw`SELECT id FROM nodes WHERE id = ${log.id} FOR UPDATE`, during);
  }

  /** Hold the App's main Agent's row exclusively: a first ask waits on it when it inserts the member's memory (a share lock on the Agent it names), after its first re-check. */
  const whileAgentRowHeld = (during: (holderPid: number) => Promise<void>) =>
    whileRowHeld((tx) => tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE`, during);

  /** Until the ask has settled (a refusal at its first re-check) or is waiting on what `holderPid` holds (it passed). */
  async function untilSettledOrBlockedBy(ask: Promise<string>, holderPid: number): Promise<void> {
    let settled = false;
    void ask.then(() => { settled = true; });
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (settled) return;
      const [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid))`;
      if (n > 0) return;
      if (Date.now() > deadline) throw new Error('the ask neither settled nor waited on the log row within 10s');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const dropMember = () => db.appMember.delete({ where: { appId_userId: { appId, userId: rupali.id } } });
  const restoreMember = () => db.appMember.create({ data: { appId, userId: rupali.id, role: 'member' } });

  it('SECURITY F1: the asker loses both roads to writing the log of the App while the ask waits: the write gate refuses, ahead of the membership check', async () => {
    // Both refuse with QUESTION_FORBIDDEN once the asker has lost both roads; the two differ in their words, and the write gate comes
    // first in `requirePrivateAskRight`. So the words show whether it is still there: without it the membership check answers.
    await askAs(as(mia.id));
    let ask!: Promise<unknown>;
    await whileAnchorHeld({ kind: 'user', id: holger.id }, async (pid) => {
      ask = workerAsks().then(() => 'NO_ERROR', (e: Error) => e.message);
      await waitForLockWaitersBlockedBy(db, pid);
      // Holger writes the shared log through his App membership or his organization's: both end, so the write gate refuses too.
      await db.appMember.delete({ where: { appId_userId: { appId, userId: holger.id } } });
      await db.orgMember.update({ where: { organizationId_userId: { organizationId: orgId, userId: holger.id } }, data: { deletedAt: new Date() } });
    });
    expect(await ask).toMatch(/^Asking or changing a question needs write access to its memory\./);
  });

  it('A alone: a member who is gone when the first re-check runs and back before the door gate runs: refused by the authorize callback', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    let ask!: Promise<string>;
    await whileLogRowHeld(holding.id, async (logPid) => {
      await whileAnchorHeld({ kind: 'user', id: holger.id }, async (pid) => {
        ask = codeOf(workerAsks());
        await waitForLockWaitersBlockedBy(db, pid);
        await dropMember();
      });
      await untilSettledOrBlockedBy(ask, logPid);
      await restoreMember();
    });
    expect(await ask).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await footprint()).toEqual(before);
  });

  it('A alone, a first ask: a member who is gone when the first re-check runs and back before the memory is made: refused by the authorize callback', async () => {
    const before = await footprint();
    let ask!: Promise<string>;
    await whileAgentRowHeld(async (agentPid) => {
      await whileAnchorHeld({ kind: 'user', id: holger.id }, async (pid) => {
        ask = codeOf(workerAsks());
        await waitForLockWaitersBlockedBy(db, pid);
        await dropMember();
      });
      await untilSettledOrBlockedBy(ask, agentPid);
      await restoreMember();
    });
    expect(await ask).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await footprint()).toEqual(before);
    expect(await holdingOf(rupali.id)).toBeNull();
  });

  it('B alone: a member who leaves after the first re-check and the memory check, while the ask waits on the log row: refused by the door gate', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    let ask!: Promise<string>;
    await whileLogRowHeld(holding.id, async (logPid) => {
      ask = codeOf(workerAsks());
      await waitForLockWaitersBlockedBy(db, logPid);
      await dropMember();
    });
    expect(await ask).toBe('QUESTION_ASSIGNEE_NOT_MEMBER');
    expect(await footprint()).toEqual(before);
  });

  // #10021 (SECURITY F1 of #9949): the holding's own checks in `requirePrivateAskRight`, one change each, made while the ask waits on
  // the anchor, after the holding was read and judged before the transaction. Measured by mutants (see the PR): the `class` change
  // is pinned by `isPrivateQuestionPlace` alone (C reads neither `class` nor `appMemberHolding`, and nothing else refuses it). A
  // soft-delete is refused FORBIDDEN by the write door's own memory access check even without `holding.deletedAt`, and an encryption
  // by C (and the FOR SHARE anchor) even without `isEncrypted`, so those two checks are second lines: the deletion test pins the
  // outcome, not the check, and the encryption check has no test of its own (it is the note below).

  it('#10021 the member\'s memory is deleted while the ask waits: refused, nothing written (the outcome; the write door refuses it too)', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { deletedAt: new Date() } }))).toBe('FORBIDDEN');
    expect(await footprint()).toEqual(before);
  });

  it('#10021 the member\'s memory stops being a personal memory while the ask waits: refused as unavailable, nothing written', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { class: 'private' } }))).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  // SECURITY F1 of #10023: the three terms that keep the ask inside the asker's App and the member's own memory. A member split
  // re-homes a live holding (`appMemberSplitExecutor`: `appId` and `appMemberHolding` set on the target); each row makes that one change.
  // `appId` and `userId` are each pinned by their own term (mutant red). `!holding.appMemberHolding` is a second line: `isPrivateQuestionPlace`
  // reads `appMemberHolding` too and refuses with the same code, so its row pins the outcome, not that term.

  it('#10021 the member\'s memory is re-homed to another App while the ask waits: refused as unavailable, nothing written', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const other = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Other', urn: 'other9739.example:other' } });
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { appId: other.id } }))).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  it('#10021 the member\'s memory is handed to another person while the ask waits: refused as unavailable, nothing written', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { userId: stranger.id } }))).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  it('#10021 the member\'s memory stops being their holding while the ask waits: refused as unavailable, nothing written (the outcome; the place check refuses it too)', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    const before = await footprint();
    expect(await askAcross(() => db.memory.update({ where: { id: holding.id }, data: { appMemberHolding: false } }))).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  // C, the encryption and mirror check of `writePrivateAsk`: neither change can land between A and C, because the ask holds the
  // memory's FOR SHARE anchor from before A to the end and an encryption or a mirror attach waits on it (§3.2, §5.4); one made
  // earlier is refused by A (encryption) or by C alone (a source, which A and the door gates never read: the case
  // 'a mirrored memory refuses it' above, whose refusal only C makes). So C's encryption half is a second line behind A and B that
  // no state can reach alone: it is kept, and no pin claims otherwise.

  it('control: with nothing changed while it waits on the anchor and on the log row, the same ask is accepted', async () => {
    await askAs(as(mia.id));
    const holding = (await holdingOf(rupali.id))!;
    let ask!: Promise<string>;
    await whileLogRowHeld(holding.id, async (logPid) => {
      await whileAnchorHeld({ kind: 'user', id: holger.id }, async (pid) => {
        ask = codeOf(workerAsks());
        await waitForLockWaitersBlockedBy(db, pid);
      });
      await untilSettledOrBlockedBy(ask, logPid);
    });
    expect(await ask).toBe('NO_ERROR');
  });
});

describe('#9739 (3) the asker predicate\'s missing rows (BLIND F6, delta R6)', () => {
  it('control: the worker that asked, and the person it works for, read the question', async () => {
    const q = await workerAsks();
    expect(await asWorker((c) => mayReadPrivateQuestion(c, q.row.id))).toBe(true);
    expect(await mayReadPrivateQuestion(as(holger.id), q.row.id)).toBe(true);
  });

  it('an App key that carries the asker\'s user id is no asker', async () => {
    const q = await askAs(as(holger.id));
    const viaKey = as(holger.id, { appKeyId: generateId() } as Partial<Context>);
    expect(await mayReadPrivateQuestion(viaKey, q.row.id)).toBe(false);
    expect(await Q.question(null, { ref: q.row.id }, viaKey)).toBeNull();
  });

  it('an Agent session of the asker is no asker', async () => {
    const q = await askAs(as(holger.id));
    const read = (fn: (c: Context) => Promise<unknown>) => runAsActor({ workerId: null, agentId, userId: holger.id }, () => fn(as(holger.id)));
    expect(await read((c) => mayReadPrivateQuestion(c, q.row.id))).toBe(false);
    expect(await read((c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
  });

  it('a connection bound to several actors that named none (an ambiguous actor) is no asker', async () => {
    const q = await askAs(as(holger.id));
    const read = (fn: (c: Context) => Promise<unknown>) =>
      runAsActor({ workerId: null, agentId: null, userId: holger.id, ambiguousSessionIds: ['s-one', 's-two'] }, () => fn(as(holger.id)));
    expect(await read((c) => mayReadPrivateQuestion(c, q.row.id))).toBe(false);
    expect(await read((c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
  });

  it('a worker of another App, held by the same person, is not the worker that asked', async () => {
    const q = await workerAsks();
    const other = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Other', urn: 'team9739.example:other', mainAgentId: agentId } });
    const W9 = 'worker-9739-other-app';
    await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: W9, appId: other.id, agentId, name: W9, slug: W9, heldByUserId: holger.id } });
    const read = (fn: (c: Context) => Promise<unknown>) => runAsActor({ workerId: W9, agentId: null, userId: holger.id }, () => fn(as(holger.id)));
    expect(await read((c) => mayReadPrivateQuestion(c, q.row.id))).toBe(false);
    expect(await read((c) => Q.question(null, { ref: q.row.id }, c))).toBeNull();
  });

  it('a merged identity: the account the asker was merged into is the asker; an unmerged account is not', async () => {
    const q = await askAs(as(holger.id));
    const survivor = await db.user.create({ data: { githubId: 973990, githubUsername: 'q-holger-new', handle: 'q-holger-new' } });
    await db.appMember.create({ data: { appId, userId: survivor.id, role: 'member' } });
    expect(await mayReadPrivateQuestion(as(survivor.id), q.row.id)).toBe(false);
    await db.userMerge.create({ data: { sourceUserId: holger.id, targetUserId: survivor.id } });
    expect(await mayReadPrivateQuestion(as(survivor.id), q.row.id)).toBe(true);
    expect((await Q.question(null, { ref: q.row.id }, as(survivor.id)))?.row.id).toBe(q.row.id);
  });

  it('the person a worker works for amends the worker\'s question as himself', async () => {
    const q = await workerAsks();
    expect(await codeOf(amendAs(q.row.id, as(holger.id), { title: 'May I run it tonight instead?' }))).toBe('NO_ERROR');
    expect((await dataOf(q.row.id)).title).toBe('May I run it tonight instead?');
  });
});

describe('#9739 (3) an asker on the App\'s list cannot answer their own authorizing private question (BLIND delta N2)', () => {
  it('Holger and his worker are refused as no decider; the member decides', async () => {
    await db.app.update({ where: { id: appId }, data: { questionDefaultDeciders: [holger.id, rupali.id] } });
    const q = await workerAsks(privately({ authorizes: true, grant: { kind: 'x' } }));
    expect((await dataOf(q.row.id)).deciders).toEqual([rupali.id]);
    expect(await codeOf(answerAs(q.row.id, as(holger.id)))).toBe('QUESTION_NOT_DECIDER');
    expect(await codeOf(asWorker((c) => answerAs(q.row.id, c)))).toBe('QUESTION_NOT_DECIDER');
    expect((await dataOf(q.row.id)).answers).toEqual([]);
    expect(await codeOf(answerAs(q.row.id, as(rupali.id)))).toBe('NO_ERROR');
  });
});

describe('#9739 (3) the member\'s memory: empty, occupied, mirrored, not personal (BLIND delta R3)', () => {
  /** Rupali's memory in the App, made as provisioning makes it, with nothing in it. */
  const makeHolding = (extra: Record<string, unknown> = {}) => db.memory.create({ data: {
    id: generateId(), name: 'Member memory (Team)', urn: `team9739.example:rupali-${generateId()}`, class: 'personal', userId: rupali.id, appId,
    userMemoryOfAgentId: agentId, organizationId: orgId, appMemberHolding: true, ...extra,
  } as never });

  it('an empty memory takes the question; the same memory with something at questions refuses it, writing nothing', async () => {
    const holding = await makeHolding();
    const q = await workerAsks();
    expect(q.row.memoryId).toBe(holding.id);
    expect(q.row.loc).toBe('questions:QA');
    await db.node.deleteMany({ where: { memoryId: holding.id } });
    await db.node.create({ data: { memoryId: holding.id, loc: 'questions', name: 'Her own notes' } as never });
    const before = await footprint();
    expect(await codeOf(workerAsks())).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  it('a mirrored memory (one with a source) refuses it, writing nothing', async () => {
    await makeHolding({ source: 'https://example.invalid/mirror.git' });
    const before = await footprint();
    expect(await codeOf(workerAsks())).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });

  it('a holding that is not personal (private, unencrypted) refuses it, writing nothing', async () => {
    await makeHolding({ class: 'private' });
    const before = await footprint();
    expect(await codeOf(workerAsks())).toBe('QUESTION_PRIVATE_UNAVAILABLE');
    expect(await footprint()).toEqual(before);
  });
});

describe('#9739 (3) the refs an asker\'s amend carries are kept as given, as for a shared question (LOCAL F6)', () => {
  it('sources and blocks naming the member\'s own node are stored as text and show nothing of that node', async () => {
    const q = await workerAsks();
    const secret = await db.node.create({ data: { memoryId: q.row.memoryId, loc: 'diary', name: 'diary', content: 'secret9739' } as never });
    const refs = { sources: [{ node: secret.id }], blocks: [{ ref: 'amalit-server#9739' }] };
    expect(await codeOf(asWorker((c) => amendAs(q.row.id, c, refs)))).toBe('NO_ERROR');
    const data = await dataOf(q.row.id);
    expect(data.sources).toEqual(refs.sources);
    expect(data.blocks).toEqual(refs.blocks);
    const view = await asWorker((c) => Q.question(null, { ref: q.row.id }, c));
    expect(view).not.toBeNull();
    expect(JSON.stringify(view.shown ?? view)).not.toContain('secret9739');
    // The sources as the asker is shown them, through the field resolver (#9806 BLIND F7): one entry, nothing of the node's content.
    const QF = (resolvers as unknown as { Question: Record<string, (v: unknown, a: unknown, c: Context) => unknown> }).Question;
    const shownSources = await asWorker(async (c) => QF.sources(view, {}, c)) as unknown[];
    expect(shownSources).toHaveLength(1);
    expect(JSON.stringify(shownSources)).not.toContain('secret9739');

    // The same amend of a shared question keeps them the same way.
    const shared = await M.askQuestion(null, { logRef: logId, input: simple() }, as(mia.id));
    expect(await codeOf(amendAs(shared.row.id, as(mia.id), refs))).toBe('NO_ERROR');
    const sharedData = await dataOf(shared.row.id);
    expect([sharedData.sources, sharedData.blocks]).toEqual([data.sources, data.blocks]);
  });
});
