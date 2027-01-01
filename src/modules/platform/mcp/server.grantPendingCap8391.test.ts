/**
 * #8391 (slice of #8370; hrn:node:hadronmemory.com:specs:cor:acl:140:01, :05): at most 50 live
 * PENDING grants per requester and 500 per App. The grant past either cap is refused `GRANT_LIMIT_REACHED` before anything is written,
 * with one fixed text that names no count and no other requester. Install-written grants (`requested_by_agent_id`) are neither counted
 * nor refused. Only live pending grants count, so a withdrawal (or a revocation, signature, expiry or departure) frees a slot.
 *
 * The requester is the one the withdraw door matches (resolvers.grantManage.ts): a worker by its worker id, a person by their user id on
 * a request no worker made, and a run-made grant by its holder agent (every run of the agent is one requester). Counted within the App.
 *
 * Every arm is pinned: GraphQL `createGrant` (worker and manager), MCP `amalit_create_grant` (manager), the run tool, and the shared
 * writer (`createPendingGrant`, which `issueSecretReadClient` reaches too). The boundary pin holds the cap lock on a second connection
 * and proves the count is taken under it: a row committed while the ask waits is counted.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey, type AuthContext } from '../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { createPendingGrant, GrantCreateRefusal, PENDING_GRANT_CAP_LOCK } from '../lib/grants/create.js';
import { dropTestActions, seedReadableNodes, seedWorld, type World } from '../test/grantFixtures3668.js';
import { runContext } from '../jobs/appRunDeps.js';
import { amalitCreateGrant } from '../../../composition/lib/runner/tools/index.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const PER_REQUESTER = 50;
const PER_APP = 500;
const LIMIT_TEXT = 'Too many grants are waiting to be signed. Withdraw one you no longer need, or wait for one to be signed, before asking again.';

let http: Server;
let base: string;
beforeAll(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

let w: World;
/** seeded: the node every pre-seeded row names; asked: the node every ask names (so no ask is identical to a seeded row, #8390). */
let seeded: string; let asked: string;
let managerId: string; let memberId: string;
let managerKey: string; let memberKey: string;
let workerSession: string;
let holderWorkerId: string;

async function keyFor(userId: string): Promise<string> {
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  return k;
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  [seeded, asked] = await seedReadableNodes(w.orgId, 2);
  await upsertPlatformActions(db);
  memberId = w.userId; managerId = w.user2Id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: memberId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: memberId, workerId: w.workerId, agentId: w.agentId } })).id;
  holderWorkerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId: w.agentId, name: 'p', slug: `p-${generateId().slice(0, 6)}` } })).id;
  [managerKey, memberKey] = await Promise.all([keyFor(managerId), keyFor(memberId)]);
});

type Requester =
  | { worker: string; user: string }
  | { person: string }
  | { run: string }
  | { agent: string };

/** The SQL expressions for a withdrawn row's `revoked_at` and `withdrawn_at`; `seed` and the #9289 pin both take them from here. */
const withdrawnInstants = (): readonly [string, string] => {
  const instant = "(now() AT TIME ZONE 'UTC')";
  return [instant, instant];
};
type SeedState = 'pending' | 'withdrawn' | 'revoked' | 'expired' | 'active' | 'departed' | 'startsLater' | 'expiresLater' | 'expiredJustNow';
/**
 * Insert `n` grants in this App through the insert guard (or, for a state no create can make, with the guard off for this transaction
 * only). Each names `seeded`, so none is identical to an ask. `state`: pending (default), withdrawn, revoked, expired, active, departed;
 * and the terms #8449 pins: startsLater (a start in the future) and expiresLater (an expiry an hour ahead), both still pending, and
 * expiredJustNow (an expiry one second past), which is no longer pending.
 *
 * SERIAL-RUN ASSUMPTION (#8449): a non-pending state runs `ALTER TABLE grants DISABLE TRIGGER grants_guard`, which takes an ACCESS
 * EXCLUSIVE lock on `grants` until the transaction ends. That is safe only because each test file runs in its own cloned database and
 * its tests run one after another (no `test.concurrent`, no second connection writing grants while a seed runs). The boundary pins below
 * use a second connection but seed first and never seed while it is open.
 *
 * #9289: `chk_grants_shape` needs `withdrawn_at = revoked_at`, and both are millisecond columns, so the two values of a withdrawn row come from
 * `withdrawnInstants()`: ONE statement-constant instant (`now()`), never two `clock_timestamp()` reads (a millisecond boundary between them
 * refused the row, CI run 52432459665). The deterministic pin below calls the same helper, so it fails if the seed's values stop sharing an instant.
 */
async function seed(n: number, by: Requester, state: SeedState = 'pending', appId = w.appId, workerHolder = holderWorkerId, agentHolder = w.agentId): Promise<void> {
  const agentHeld = 'run' in by || 'agent' in by;
  const holder = agentHeld ? { agent_id: agentHolder, worker_id: null } : { agent_id: null, worker_id: workerHolder };
  const requester = 'worker' in by ? { u: by.user, wk: by.worker, r: null, a: null }
    : 'person' in by ? { u: by.person, wk: null, r: null, a: null }
      : 'run' in by ? { u: null, wk: null, r: by.run, a: null }
        : { u: null, wk: null, r: null, a: by.agent };
  const NOW = "(clock_timestamp() AT TIME ZONE 'UTC')";
  const [revokedAt, withdrawnAt] = withdrawnInstants();
  const extra: Record<SeedState, { cols: string; vals: string }> = {
    pending: { cols: '', vals: '' },
    startsLater: { cols: ', starts_at', vals: `, ${NOW} + interval '1 day'` },
    expiresLater: { cols: ', expires_at', vals: `, ${NOW} + interval '1 hour'` },
    expiredJustNow: { cols: ', expires_at', vals: `, ${NOW} - interval '1 second'` },
    withdrawn: { cols: ', revoked_at, withdrawn_at, revoked_by', vals: `, ${revokedAt}, ${withdrawnAt}, $8` },
    revoked: { cols: ', revoked_at, revoked_by', vals: `, ${NOW}, $8` },
    expired: { cols: ', expires_at', vals: `, ${NOW} - interval '1 minute'` },
    active: { cols: ', issuer_user_id, verification_kind, verified_by, activated_at', vals: `, $8, 'passkey', $8, ${NOW}` },
    departed: { cols: ', holder_departed_at, holder_departure_reason', vals: `, ${NOW}, 'WORKER_RETIRED'` },
  };
  const holderCols = holder.agent_id ? 'agent_id' : 'worker_id';
  const holderId = holder.agent_id ?? holder.worker_id;
  const sql = `INSERT INTO grants (id, app_id, ${holderCols}, requested_by_user_id, requested_by_worker_id, requested_by_run_id, requested_by_agent_id,
      action, action_values, reason, created_at, updated_at${extra[state].cols})
    SELECT md5(random()::text || g::text), $1, $2, $3, $4, $5, $6, 'schedule.create', jsonb_build_object('entryNode', $7::text), 'seeded', ${NOW}, ${NOW}${extra[state].vals}
      FROM generate_series(1, ${n}) g`;
  const params = [appId, holderId, requester.u, requester.wk, requester.r, requester.a, seeded, ...(['withdrawn', 'revoked', 'active'].includes(state) ? [managerId] : [])];
  await db.$transaction(async (tx) => {
    const guardOff = !['pending', 'startsLater', 'expiresLater'].includes(state);
    if (guardOff) await tx.$executeRawUnsafe('ALTER TABLE grants DISABLE TRIGGER grants_guard');
    await tx.$executeRawUnsafe(sql, ...params);
    if (guardOff) await tx.$executeRawUnsafe('ALTER TABLE grants ENABLE TRIGGER grants_guard');
  });
}

const count = async () => Number((await db.$queryRawUnsafe<Array<{ n: bigint }>>('SELECT count(*) AS n FROM grants'))[0]!.n);
const CREATE = 'mutation($i:CreateGrantInput!){createGrant(input:$i){id requestedByUserId requestedByWorkerId}}';
const input = (over: Record<string, unknown> = {}) => ({ action: 'schedule.create', values: { entryNode: asked }, reason: 'nightly digest', ...over });

async function gql(key: string, session: string | null, i: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query: CREATE, variables: { i } }),
  });
  return res.json();
}
/** The worker arm: the bound worker session asks for itself. */
const workerAsk = () => gql(memberKey, workerSession, input({ holderKind: 'WORKER', holderRef: w.workerId }));
/** The worker arm for its role agent: a different holder, so it is never a #8390 twin of {@link workerAsk}. */
const workerAskForAgent = () => gql(memberKey, workerSession, input({ holderKind: 'AGENT', holderRef: w.agentId }));
/** The manager arm on GraphQL. */
const managerAsk = (over: Record<string, unknown> = {}) => gql(managerKey, null, input({ appRef: w.appId, holderKind: 'WORKER', holderRef: holderWorkerId, ...over }));
/** The manager arm on MCP. */
async function mcpAsk(): Promise<{ text: string; isError: boolean }> {
  const auth = { userId: managerId, roles: ['READER'], clientId: `user:${managerId}`, appId: w.appId, organizationId: w.orgId } as AuthContext;
  const s = createTestableMcpServer(auth, { sessionId: `g-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
  const text = await s.callToolText('amalit_create_grant', { app: w.appId, ...input({ holderKind: 'WORKER', holderRef: holderWorkerId }) });
  return { text, isError: text.startsWith('[') };
}
const mintRun = (status = 'RUNNING') => db.appRun.create({ data: { id: generateId(), organizationId: w.orgId, appId: w.appId, agentId: w.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'x::m::flow:entry', status } as never });
/** The run arm: a FRESH run of the agent asks each time. */
async function runAsk(): Promise<{ code?: string; message?: string }> {
  const run = await mintRun();
  try {
    await amalitCreateGrant.execute({ log: vi.fn(), db, run, principal: runContext(db, run) } as never, input());
    return {};
  } catch (e) {
    if (!(e instanceof GraphQLError)) throw e;
    return { code: e.extensions?.code as string, message: e.message };
  }
}
const gqlCode = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;

describe('the cap on each arm: the grant past it is refused GRANT_LIMIT_REACHED, writes nothing, and names no count', () => {
  it('worker arm: 49 own pending admits the 50th; with 50 the 51st is refused with the fixed text and no row', async () => {
    await seed(PER_REQUESTER - 1, { worker: w.workerId, user: memberId });
    const ok = await workerAsk();
    expect(ok.errors, JSON.stringify(ok.errors)).toBeUndefined();
    expect(await count()).toBe(PER_REQUESTER);
    const r = await workerAskForAgent();
    expect(gqlCode(r)).toBe('GRANT_LIMIT_REACHED');
    expect(r.errors[0].message).toBe(LIMIT_TEXT);
    expect(r.errors[0].message).not.toMatch(/\d/);
    expect(r.errors[0].extensions).not.toHaveProperty('detail');
    expect(await count()).toBe(PER_REQUESTER);
  });

  it('manager arm (GraphQL): with 50 of the person\'s own pending, the next is refused and nothing is written', async () => {
    await seed(PER_REQUESTER, { person: managerId });
    const r = await managerAsk();
    expect(gqlCode(r)).toBe('GRANT_LIMIT_REACHED');
    expect(r.errors[0].message).toBe(LIMIT_TEXT);
    expect(await count()).toBe(PER_REQUESTER);
  });

  it('MCP amalit_create_grant: the same refusal as [grant_limit_reached] with the same text, nothing written', async () => {
    await seed(PER_REQUESTER, { person: managerId });
    const r = await mcpAsk();
    expect(r).toEqual({ isError: true, text: `[grant_limit_reached] ${LIMIT_TEXT}` });
    expect(await count()).toBe(PER_REQUESTER);
  });

  it('run tool: 50 pending asked by EARLIER runs of the agent refuse a fresh run (the agent is the requester, not the run)', async () => {
    const earlier = await mintRun('COMPLETED');
    await seed(PER_REQUESTER, { run: earlier.id });
    expect(await runAsk()).toEqual({ code: 'GRANT_LIMIT_REACHED', message: LIMIT_TEXT });
    expect(await count()).toBe(PER_REQUESTER);
  });

  it('the shared writer refuses GrantCreateRefusal GRANT_LIMIT_REACHED with no detail (the door issueSecretReadClient reaches)', async () => {
    await seed(PER_REQUESTER, { person: managerId });
    const err = await db.$transaction((tx) => createPendingGrant(tx as never, {
      canReadMemory: async () => true, appId: w.appId, requester: { userId: managerId, workerId: null, sessionId: null },
      holder: { kind: 'worker', id: holderWorkerId }, heldAgentAnchor: null, action: 'schedule.create', values: { entryNode: asked }, reason: 'r',
    })).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(GrantCreateRefusal);
    expect(err).toMatchObject({ code: 'GRANT_LIMIT_REACHED', detail: undefined, message: LIMIT_TEXT });
    expect(await count()).toBe(PER_REQUESTER);
  });
});

describe('with #8390: a repeated ask at the cap gets its pending twin back, never the cap refusal', () => {
  it('worker arm at 50: asking again for the same holder, action and values returns the existing grant and writes nothing', async () => {
    await seed(PER_REQUESTER - 1, { worker: w.workerId, user: memberId });
    const first = await workerAsk();
    expect(first.errors, JSON.stringify(first.errors)).toBeUndefined();
    const again = await workerAsk();
    expect(again.errors, JSON.stringify(again.errors)).toBeUndefined();
    expect(again.data.createGrant.id).toBe(first.data.createGrant.id);
    expect(await count()).toBe(PER_REQUESTER);
  });
});

describe('the App cap: 500 live pending in the App, whoever asked', () => {
  it('500 pending from other requesters refuse a worker with none of its own, with the SAME text as its own cap (no hint whose queue is full)', async () => {
    for (let i = 0; i < PER_APP / PER_REQUESTER; i += 1) {
      const u = (await db.user.create({ data: { handle: `r${i}-${generateId().slice(0, 6)}` } })).id;
      await seed(PER_REQUESTER, { person: u });
    }
    const r = await workerAsk();
    expect(gqlCode(r)).toBe('GRANT_LIMIT_REACHED');
    expect(r.errors[0].message).toBe(LIMIT_TEXT);
    expect(await count()).toBe(PER_APP);
  });

  it('499 in the App admit the 500th', async () => {
    for (let i = 0; i < 9; i += 1) await seed(PER_REQUESTER, { person: (await db.user.create({ data: { handle: `r${i}-${generateId().slice(0, 6)}` } })).id });
    await seed(PER_REQUESTER - 1, { person: (await db.user.create({ data: { handle: `rz-${generateId().slice(0, 6)}` } })).id });
    const r = await managerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(await count()).toBe(PER_APP);
  });

  it('another App\'s pending grants do not count toward this App or this requester', async () => {
    const app2Worker = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.app2Id, agentId: w.agentId, name: 'o', slug: `o-${generateId().slice(0, 6)}` } })).id;
    await seed(PER_REQUESTER, { person: managerId }, 'pending', w.app2Id, app2Worker);
    const r = await managerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });
});

describe('only live pending grants count; install-written ones never do', () => {
  it('withdrawing one of 50 through withdrawGrant frees a slot for the worker', async () => {
    await seed(PER_REQUESTER - 1, { worker: w.workerId, user: memberId });
    const last = await workerAsk();
    expect(last.errors).toBeUndefined();
    expect(gqlCode(await workerAskForAgent())).toBe('GRANT_LIMIT_REACHED');
    const res = await fetch(`${base}/graphql`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${memberKey}`, 'x-hadron-session': workerSession },
      body: JSON.stringify({ query: 'mutation($r:ID!){withdrawGrant(ref:$r){id state}}', variables: { r: last.data.createGrant.id } }),
    }).then((x) => x.json() as Promise<any>);
    expect(res.data?.withdrawGrant?.state, JSON.stringify(res.errors)).toBe('WITHDRAWN');
    const again = await workerAskForAgent();
    expect(again.errors, JSON.stringify(again.errors)).toBeUndefined();
  });

  it('withdrawn, revoked, expired, signed and holder-gone grants of the requester do not count', async () => {
    const me = { worker: w.workerId, user: memberId };
    for (const s of ['withdrawn', 'revoked', 'expired', 'active', 'departed'] as const) await seed(PER_REQUESTER, me, s);
    await seed(PER_REQUESTER - 1, me);
    const r = await workerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });

  // #9289: the two values a withdrawn row takes come from one instant. Deterministic: the two expressions `seed` uses are evaluated in ONE statement
  // with a pause between them. Two `clock_timestamp()` reads differ by the pause (about 10 ms, far over the millisecond column), so the old seed fails
  // this on every run; statement-constant `now()` does not. The row-count test below shows the seed still inserts what the cap tests count.
  it('#9289: the withdrawn seed takes withdrawn_at and revoked_at from one instant, even with time passing between the two reads', async () => {
    const [revokedAt, withdrawnAt] = withdrawnInstants();
    const [r] = await db.$queryRawUnsafe<Array<{ revoked: Date; withdrawn: Date }>>(
      `SELECT ${revokedAt} AS revoked, pg_sleep(0.01)::text AS pause, ${withdrawnAt} AS withdrawn`);
    expect(r!.withdrawn.getTime()).toBe(r!.revoked.getTime());
  });

  it('#9289: a withdrawn seed inserts every row (the check admits them)', async () => {
    await seed(200, { worker: w.workerId, user: memberId }, 'withdrawn');
    const [r] = await db.$queryRawUnsafe<Array<{ total: bigint }>>('SELECT count(*) AS total FROM grants WHERE withdrawn_at IS NOT NULL AND withdrawn_at = revoked_at');
    expect(Number(r!.total)).toBe(200);
  });

  it('install-written grants count toward neither cap: 500 of them leave a worker free to ask', async () => {
    await seed(PER_APP, { agent: w.agentId });
    const r = await workerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });

  it('an install is never refused: with the App at its cap, an agent request still becomes a pending grant', async () => {
    for (let i = 0; i < PER_APP / PER_REQUESTER; i += 1) await seed(PER_REQUESTER, { person: (await db.user.create({ data: { handle: `r${i}-${generateId().slice(0, 6)}` } })).id });
    const id = await db.$transaction((tx) => createPendingGrant(tx as never, {
      canReadMemory: async () => true, appId: w.appId, requester: { requestedByAgentId: w.agentId, triggeredByUserId: managerId },
      holder: { kind: 'agent', id: w.agentId }, heldAgentAnchor: w.agentId, action: 'schedule.create', values: { entryNode: asked }, reason: 'r',
    }));
    expect(typeof id).toBe('string');
    expect(await count()).toBe(PER_APP + 1);
  });

  it('a person\'s own count leaves out what a worker they drive asked: 50 worker-asked rows naming the manager do not refuse the manager', async () => {
    await seed(PER_REQUESTER, { worker: w.workerId, user: managerId });
    const r = await managerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });

  it('a different requester\'s 50 do not count toward mine (per-requester is per requester)', async () => {
    await seed(PER_REQUESTER, { person: managerId });
    const r = await workerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });
});

/** Wait until some session in THIS database is waiting for an ADVISORY lock (the cap lock), so a pin never passes vacuously on a slow runner. */
async function waitUntilBlocked(): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const [{ n }] = await db.$queryRawUnsafe<Array<{ n: number }>>(
      "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    if (n > 0) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the ask never blocked on the cap lock');
}

describe('the boundary: the count is taken under the cap lock, so concurrent asks cannot both write', () => {

  it('an ask at 49 waits on the App\'s cap lock; a 50th committed meanwhile is counted, and the ask is refused with nothing written', async () => {
    await seed(PER_REQUESTER - 1, { worker: w.workerId, user: memberId });
    const side = new Client({ connectionString: process.env.DATABASE_URL });
    await side.connect();
    try {
      await side.query('BEGIN');
      await side.query(`SELECT pg_advisory_xact_lock(hashtext('${PENDING_GRANT_CAP_LOCK}'), hashtext($1))`, [w.appId]);
      const pending = workerAsk();
      await waitUntilBlocked();
      await side.query(`INSERT INTO grants (id, app_id, worker_id, requested_by_user_id, requested_by_worker_id, action, action_values, reason, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, 'schedule.create', jsonb_build_object('entryNode', $6::text), 'raced', clock_timestamp() AT TIME ZONE 'UTC', clock_timestamp() AT TIME ZONE 'UTC')`,
      [generateId(), w.appId, holderWorkerId, memberId, w.workerId, seeded]);
      await side.query('COMMIT');
      const r = await pending;
      expect(gqlCode(r)).toBe('GRANT_LIMIT_REACHED');
      expect(await count()).toBe(PER_REQUESTER);
    } finally {
      await side.query('ROLLBACK').catch(() => undefined);
      await side.end();
    }
  });

  it('two concurrent asks at 49 (different holders, so neither is a duplicate of the other) write exactly one row', async () => {
    await seed(PER_REQUESTER - 1, { person: managerId });
    const [a, b] = await Promise.all([managerAsk(), managerAsk({ holderKind: 'AGENT', holderRef: w.agentId })]);
    const codes = [gqlCode(a), gqlCode(b)].sort();
    expect(codes).toEqual(['GRANT_LIMIT_REACHED', undefined].sort());
    expect(await count()).toBe(PER_REQUESTER);
  });
});

describe('who counts, and in what order the refusals come (#8449)', () => {
  it('a second worker\'s 50 pending (same person) do not count toward this worker', async () => {
    await seed(PER_REQUESTER, { worker: holderWorkerId, user: memberId });
    const r = await workerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });

  it('a second agent\'s 50 run-made pending do not count toward this agent\'s run', async () => {
    const other = await db.agent.create({ data: { id: generateId(), organizationId: w.orgId, name: 'Other', urn: `other-${generateId().slice(-8).toLowerCase()}:agent`, visibility: 'ORGANIZATION' } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    const earlier = await mintRun('COMPLETED');
    await seed(PER_REQUESTER, { run: earlier.id }, 'pending', w.appId, holderWorkerId, other.id);
    expect(await runAsk()).toEqual({});
  });

  it('a run-made row carries no user id, so it cannot count against a person\'s cap: 50 run-made pending leave the manager free to ask', async () => {
    // The real writer's row: a run's ask stores the run and no user, which is what the seeded rows below copy (a person's count keys on the user id).
    expect(await runAsk()).toEqual({});
    const real = await db.$queryRawUnsafe<Array<{ u: string | null; r: string | null }>>('SELECT requested_by_user_id AS u, requested_by_run_id AS r FROM grants');
    expect(real).toEqual([{ u: null, r: expect.any(String) }]);
    const earlier = await mintRun('COMPLETED');
    await seed(PER_REQUESTER, { run: earlier.id });
    const r = await managerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });

  it('at the cap, an ask that is also invalid gets the OTHER refusal: the cap is judged after the terms checks', async () => {
    await seed(PER_REQUESTER, { person: managerId });
    const r = await managerAsk({ maxUses: 0 });
    expect(gqlCode(r)).toBe('GRANT_TERMS_INVALID');
    expect(await count()).toBe(PER_REQUESTER);
  });
});

describe('what a pending grant is for the cap: its terms (#8449)', () => {
  it('a grant that starts in the future is pending and counts (50 of them refuse the next ask)', async () => {
    await seed(PER_REQUESTER, { person: managerId }, 'startsLater');
    expect(gqlCode(await managerAsk())).toBe('GRANT_LIMIT_REACHED');
  });

  it('a grant that expires in an hour is still pending and counts', async () => {
    await seed(PER_REQUESTER, { person: managerId }, 'expiresLater');
    expect(gqlCode(await managerAsk())).toBe('GRANT_LIMIT_REACHED');
  });

  it('a grant one second past its expiry is not pending: 50 of them leave the manager free to ask', async () => {
    await seed(PER_REQUESTER, { person: managerId }, 'expiredJustNow');
    const r = await managerAsk();
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  });
});

describe('the cap lock is exclusive and per App (#8449)', () => {
  /** Holds the cap lock for `appId` on a second connection, in `mode`, until `release()`. */
  async function holdLock(appId: string, mode: 'exclusive' | 'shared'): Promise<{ release: () => Promise<void> }> {
    const side = new Client({ connectionString: process.env.DATABASE_URL });
    await side.connect();
    await side.query('BEGIN');
    const fn = mode === 'shared' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
    await side.query(`SELECT ${fn}(hashtext('${PENDING_GRANT_CAP_LOCK}'), hashtext($1))`, [appId]);
    let released = false;
    return { release: async () => { if (released) return; released = true; await side.query('ROLLBACK').catch(() => undefined); await side.end(); } };
  }

  it('an ask is blocked by a SHARED hold of its App\'s key (it takes the lock exclusively), and completes once that is released', async () => {
    const held = await holdLock(w.appId, 'shared');
    let pending: Promise<any> | undefined;
    try {
      pending = workerAsk();
      await waitUntilBlocked();
      await held.release();
      const r = await pending;
      expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    } finally { await held.release(); await pending?.catch(() => undefined); }
  });

  it('the lock is per App: another App\'s key held exclusively does not block an ask here', async () => {
    const held = await holdLock(w.app2Id, 'exclusive');
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stuck = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('the ask was blocked by another App\'s cap lock')), 5_000); });
      const r = await Promise.race([workerAsk(), stuck]).finally(() => clearTimeout(timer));
      expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    } finally { await held.release(); }
  });
});

describe('issueSecretReadClient over GraphQL goes through the cap, and a dead reveal grant keeps its slot (#8449)', () => {
  const ISSUE = 'mutation($i:IssueSecretReadClientInput!){issueSecretReadClient(input:$i){grantId clientId}}';
  const WITHDRAW = 'mutation($r:ID!){withdrawGrant(ref:$r){id state}}';
  async function post(key: string, query: string, variables: Record<string, unknown>): Promise<any> {
    const res = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ query, variables }) });
    return res.json();
  }
  // Only these two keys, restored after: `vi.unstubAllEnvs` would also undo the file's PASSKEY_SIGNING_ENABLED stub.
  const keys = { AMALIT_ENCRYPTION_KEY: '11'.repeat(32), SECRET_ROOT_KEY: '22'.repeat(32) };
  const before: Record<string, string | undefined> = {};
  beforeAll(() => { for (const [k, v] of Object.entries(keys)) { before[k] = process.env[k]; process.env[k] = v; } });
  afterAll(() => { for (const k of Object.keys(keys)) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; } });
  const mkSecret = (name: string) => resolvers.Mutation.createSecret({}, { ownerType: 'app', ownerRef: w.appId, name, kind: 'generic', value: 'v1' }, { db, userId: managerId, roles: [] } as unknown as Context);
  const issue = (secretRef: string) => post(managerKey, ISSUE, { i: { secretRef, holderKind: 'WORKER', holderRef: holderWorkerId, autoDelete: false, reason: 'read it' } });

  it('at 50 the manager\'s issue is refused GRANT_LIMIT_REACHED with the fixed text, and no client and no grant is written', async () => {
    const secret = await mkSecret('cap-a');
    await seed(PER_REQUESTER, { person: managerId });
    const refused = await issue(secret.id);
    expect(gqlCode(refused)).toBe('GRANT_LIMIT_REACHED');
    expect(refused.errors[0].message).toBe(LIMIT_TEXT);
    expect(await count()).toBe(PER_REQUESTER);
    expect(await db.secretReadClient.count({ where: { secretId: secret.id } })).toBe(0);
  });

  it('at 49 the same issue is admitted: one pending grant and one client', async () => {
    const secret = await mkSecret('cap-a2');
    await seed(PER_REQUESTER - 1, { person: managerId });
    const ok = await issue(secret.id);
    expect(ok.errors, JSON.stringify(ok.errors)).toBeUndefined();
    expect(await db.secretReadClient.count({ where: { secretId: secret.id } })).toBe(1);
    expect(await count()).toBe(PER_REQUESTER);
  });

  /**
   * CURRENT BEHAVIOUR, not a rule (#8449): the cap counts PENDING grants and does not look at the secret, so a pending `secret.reveal`
   * grant whose secret was deleted keeps its slot until it is withdrawn or expires. hrn:node:hadronmemory.com:specs:cor:acl:140:03
   * proposes that deleting a secret ends its grants (end state on QACO); when that is built, the assertion that the next ask is
   * refused (GRANT_LIMIT_REACHED, after the delete) flips to "admitted" and this pin is rewritten with it.
   */
  it('CURRENT BEHAVIOUR (cor:acl:140:03, QACO): a PENDING secret.reveal grant whose secret was deleted still holds its slot; withdrawing it admits the next ask', async () => {
    const secret = await mkSecret('cap-b');
    await seed(PER_REQUESTER - 1, { person: managerId });
    const issued = await issue(secret.id);
    expect(issued.errors, JSON.stringify(issued.errors)).toBeUndefined();
    await db.secret.delete({ where: { id: secret.id } });
    expect(gqlCode(await managerAsk())).toBe('GRANT_LIMIT_REACHED');
    const w1 = await post(managerKey, WITHDRAW, { r: issued.data.issueSecretReadClient.grantId });
    expect(w1.data?.withdrawGrant?.state, JSON.stringify(w1.errors)).toBe('WITHDRAWN');
    const again = await managerAsk();
    expect(again.errors, JSON.stringify(again.errors)).toBeUndefined();
  });
});
