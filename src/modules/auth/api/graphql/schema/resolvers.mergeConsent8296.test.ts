import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { requestActorStorage, runAsActor } from '../../../../../shared/lib/requestActor.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { orgMutations } from './resolvers.mutation.org.js';
import { transportRateIdentity } from '../../../lib/rateLimit/identity.js';
import { assertRateReadiness } from '../../../lib/rateLimit/index.js';
import { MERGE_CONSENT_LIVE_CAP } from '../../../lib/userMergeConsent.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../../../../../shared/test/rateWindow.js';

// amalit-server#8296: test pins for `beginMergeUsersConsent`, deferred from #8292's seats. Tests only; production is
// unchanged. Governing: cor:api:010:02 (who may call begin; its typed refusals), cor:dmo:050:12 (account merge is a
// person-only act), cor:api:260:01 (typed refusals; any other error is an internal error, never a refusal).

beforeEach(() => cleanDb(db));
afterEach(() => vi.restoreAllMocks());

const hash = (proof: string) => createHash('sha256').update(proof).digest('hex');
const forbidden = { extensions: { code: 'FORBIDDEN' } };

async function people(tag = 'm8296') {
  const source = await db.user.create({ data: { handle: `${tag}-source` } });
  const target = await db.user.create({ data: { handle: `${tag}-target` } });
  const admin = await db.user.create({ data: { handle: `${tag}-admin`, roles: ['ADMIN'] } });
  return { source, target, admin };
}

/** An ordinary person's unbound sign-in JWT context: no platform role. */
const person = (userId: string, extra: Partial<AuthRequest> = {}): AuthRequest =>
  ({ workerCredential: null, db, userId, roles: ['READER'], signInCredential: true, ...extra });
const begin = (ctx: AuthRequest, source: string, target: string) =>
  orgMutations.beginMergeUsersConsent({}, { source, target }, ctx);
const credentialBuckets = () => db.rateLimitBucket.count({ where: { fieldClass: 'CREDENTIALS' } });

// Item 1 (Axel BLIND F3 at e1da6f98). Only a ref error becomes FORBIDDEN for a caller who is no platform admin; a
// database fault is not a refusal (cor:api:260:01) and surfaces as itself.
// Red: the mutant whose catch turns every error into FORBIDDEN for a caller who is no platform admin.
describe('#8296 a database fault while resolving a ref is rethrown, never FORBIDDEN', () => {
  it('a holder whose user lookup fails with a driver fault gets that fault, not FORBIDDEN, and nothing is written', async () => {
    const p = await people();
    const fault = new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', { code: 'P1017', clientVersion: 'test' });
    vi.spyOn(db.user, 'findFirst').mockRejectedValue(fault);
    const err = await begin(person(p.source.id), p.source.id, p.target.id).then(() => null, (e: unknown) => e);
    vi.restoreAllMocks();
    expect(err).not.toMatchObject(forbidden);
    expect(err).toBe(fault);
    expect(await db.userMergeConsent.count()).toBe(0);
  });
});

// Item 2 (Axel BLIND F3). Begin takes FOR SHARE on the user rows in id order, then the requester's advisory lock (#1770),
// and upgrades no row lock, so the two holders of one pair can begin at the same moment. Each proof is bound to its own
// requester and the exact ordered pair; neither counts toward the other's cap (MERGE_CONSENT_LIMIT_REACHED is per
// requester). How many live proofs one pair may have is not spec law (Vera's FIT), so nothing here pins "exactly one".
// Red: the mutant that takes FOR UPDATE on the rows requester first, instead of FOR SHARE in id order, deadlocks (40P01).
describe('#8296 two holders beginning on the same ordered pair at once both succeed', () => {
  const ROUNDS = 20;

  it(`both begins resolve with a proof bound to its own requester, in each of ${ROUNDS} rounds, with no deadlock`, async () => {
    const failures: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const p = await people(`m8296-r${round}`);
      const results = await Promise.allSettled([
        begin(person(p.source.id), p.source.id, p.target.id),
        begin(person(p.target.id), p.source.id, p.target.id),
      ]);
      for (const r of results) if (r.status === 'rejected') failures.push(`round ${round}: ${String((r.reason as Error)?.message ?? r.reason)}`);
      if (results.some(r => r.status === 'rejected')) continue;
      const [bySource, byTarget] = results.map(r => (r as PromiseFulfilledResult<{ proof: string }>).value.proof);
      expect(bySource).not.toBe(byTarget);
      const s = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(bySource) } });
      const t = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(byTarget) } });
      expect(s).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.source.id, consumedAt: null });
      expect(t).toMatchObject({ sourceUserId: p.source.id, targetUserId: p.target.id, requestedBy: p.target.id, consumedAt: null });
      // #8312: counted per requester, never per pair: how many live proofs one pair may hold is not spec law.
      for (const requestedBy of [p.source.id, p.target.id])
        expect(await db.userMergeConsent.count({ where: { requestedBy, sourceUserId: p.source.id, targetUserId: p.target.id } })).toBe(1);
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('neither holder\'s proof counts toward the other\'s cap', async () => {
    const p = await people();
    for (let i = 0; i < MERGE_CONSENT_LIVE_CAP - 1; i++) await begin(person(p.source.id), p.source.id, p.target.id);
    // The source holder is one under its cap; the target holder has none. Both begin at once and both succeed.
    const [bySource, byTarget] = await Promise.all([
      begin(person(p.source.id), p.source.id, p.target.id),
      begin(person(p.target.id), p.source.id, p.target.id),
    ]);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(bySource.proof) } })).requestedBy).toBe(p.source.id);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: hash(byTarget.proof) } })).requestedBy).toBe(p.target.id);
    // The source holder is now at its own cap; the target holder's proof did not put it there, and does not hold the
    // target holder back.
    await expect(begin(person(p.source.id), p.source.id, p.target.id))
      .rejects.toMatchObject({ extensions: { code: 'MERGE_CONSENT_LIMIT_REACHED' } });
    await expect(begin(person(p.target.id), p.source.id, p.target.id)).resolves.toMatchObject({ proof: expect.any(String) });
    expect(await db.userMergeConsent.count({ where: { requestedBy: p.source.id } })).toBe(MERGE_CONSENT_LIVE_CAP);
    expect(await db.userMergeConsent.count({ where: { requestedBy: p.target.id } })).toBe(2);
  });
});

// Item 3 (Edgar LOCAL delta F1 at b0c44bdb). A REGRESSION PIN OF TODAY'S ORDER, not spec law: cor:api:010:02 does not
// say when a refused begin spends budget (Vera's FIT), and a later change to that rule may rightly turn this red. Today a
// platform admin is charged once, inside the consent transaction, and only on a write; a miss spends nothing.
// Red: the mutant that charges every caller before the refs resolve and passes `{ charged: true }` to the library.
describe('#8296 a platform admin\'s missing-ref begin spends no CREDENTIALS budget (today\'s order)', () => {
  it('an admin naming a missing account gets the ref error and leaves no CREDENTIALS bucket', async () => {
    const p = await people();
    await assertRateReadiness(db);
    await withinOneRateWindow(db, 'CREDENTIALS');
    const admin = person(p.admin.id, { roles: ['ADMIN'], limiterIdentity: transportRateIdentity({ workerCredential: null, userId: p.admin.id }, '203.0.113.96') });
    await expect(begin(admin, p.source.id, 'hrn:user:no-such-person')).rejects.toBeInstanceOf(UserNotFoundError);
    expect(await credentialBuckets()).toBe(0);
    expect(await db.userMergeConsent.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

// Item 4 (seats at a664f510: Edgar LOCAL F1, Riana SECURITY F1, Axel BLIND F2). Account merge is a person-only act
// (cor:dmo:050:12): the shared person gate refuses every non-person shape it names, and it runs BEFORE the CREDENTIALS
// charge, so a refused shape spends nothing. The worker shapes are the ones resolvers.personOnlyActs3277.test.ts builds.
// Red: the mutant that moves requirePersonAsThemselves after admitRate (it passes #8292's pins). The session-row-bound
// shape is also refused by the door's own first line (any `sessionId`), so that mutant cannot turn its row red: it is
// pinned for the refusal, and stays green under the mutant by design.
describe('#8296 every non-person shape is refused before the charge', () => {
  beforeEach(() => assertRateReadiness(db));

  async function workerSession(holderId: string) {
    const org = await db.organization.create({ data: { id: generateId(), name: 'M8296 Org', urn: 'm8296.test' } });
    const app = await db.app.create({ data: { organizationId: org.id, name: 'M8296 App', urn: 'm8296.test:app' } });
    const agent = await db.agent.create({ data: { organizationId: org.id, name: 'M8296 Agent', urn: 'm8296.test:agent' } });
    const worker = await db.worker.create({ data: { appId: app.id, agentId: agent.id, name: 'M8296 Worker', slug: 'm8296-worker',
      heldByUserId: holderId, signature: '', trailer: '' } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: holderId, tool: 'vitest' } });
    return { agent, worker, session };
  }

  type Shape = (holderId: string, call: (ctx: AuthRequest) => Promise<unknown>) => Promise<unknown>;
  const SHAPES: [string, Shape][] = [
    ['a bound MCP worker', async (id, call) => {
      const w = await workerSession(id);
      return runAsActor({ workerId: w.worker.id, agentId: w.agent.id }, () => call(person(id)));
    }],
    ['an ambiguous MCP actor', (id, call) =>
      requestActorStorage.run({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] }, () => call(person(id)))],
    ['a session-row-bound session', async (id, call) => call(person(id, { sessionId: (await workerSession(id)).session.id }))],
    ['a refused session binding', (id, call) => call(person(id, { sessionBindingRefused: true } as Partial<AuthRequest>))],
    ['a run principal', (id, call) => call(person(id, { clientId: 'run:m8296-run' }))],
    ['a worker credential', (id, call) =>
      call(person(id, { workerCredential: { id: 'cred', sessionId: 'sess', workerId: 'worker' } } as Partial<AuthRequest>))],
  ];

  it.each(SHAPES)('a holder through %s is refused FORBIDDEN, writes no request and leaves no CREDENTIALS bucket', async (_label, shape) => {
    const p = await people();
    await withinOneRateWindow(db, 'CREDENTIALS');
    const limiterIdentity = transportRateIdentity({ workerCredential: null, userId: p.source.id }, '203.0.113.97');
    await expect(shape(p.source.id, ctx => begin({ ...ctx, limiterIdentity }, p.source.id, p.target.id))).rejects.toMatchObject(forbidden);
    expect(await db.userMergeConsent.count()).toBe(0);
    expect(await credentialBuckets()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('the same holder as a person is charged: the bucket assertion above can see a charge', async () => {
    const p = await people();
    await withinOneRateWindow(db, 'CREDENTIALS');
    const limiterIdentity = transportRateIdentity({ workerCredential: null, userId: p.source.id }, '203.0.113.97');
    await begin(person(p.source.id, { limiterIdentity }), p.source.id, p.target.id);
    expect(await credentialBuckets()).toBeGreaterThan(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
