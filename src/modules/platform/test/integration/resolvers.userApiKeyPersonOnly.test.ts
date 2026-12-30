/**
 * hadron-internal#127 (hrn:node:hadronmemory.com:specs:cor:dmo:050:12; QABC, QABM): minting and revoking a user API key
 * are person-only acts, as deleting one already is (#2659). Only the key's own user, as themselves: a worker-bound
 * request (a published worker actor, a worker session row, an ambiguous actor, a refused binding) and a run principal
 * are refused FORBIDDEN, and nothing is written. The person's own key or sign-in, with no worker binding, mints and
 * revokes as before.
 *
 * Both passkey switches are off here (the default), so the mint's passkey confirmation (#6560) lets every caller through
 * and this door's own gate is what answers. With the switches on, the confirmation's answers for these shapes
 * (ACT_CONFIRMATION_UNAVAILABLE with a reason, #7269) are unchanged: resolvers.actConfirmationUnavailable7269 pins them.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { RUN_CLIENT_PREFIX } from '../../../auth/lib/auth/runPrincipal.js';
import { requestActorStorage, runAsActor } from '../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const userCtx = (userId: string, o: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...o }) as Context;
const outcome = (p: Promise<unknown>) => p.then(
  () => ({ admitted: true }),
  (e: any) => ({ code: e?.extensions?.code ?? null, message: String(e?.message) }),
);
const FORBIDDEN = { code: 'FORBIDDEN', message: 'Forbidden' };
/** Each shape's answer, all collected before any is judged, so a failure names every shape that was not refused. */
async function answers(run: (shape: (call: (c: Context) => Promise<unknown>) => Promise<unknown>) => Promise<unknown>) {
  const out: Record<string, unknown> = {};
  for (const [name, shape] of Object.entries(shapes)) out[name] = await run(shape);
  return out;
}
const allForbidden = () => Object.fromEntries(Object.keys(shapes).map((n) => [n, FORBIDDEN]));

let user: { id: string };
let workerSessionId: string;
/** Every non-person shape, each a way to run `call` with the user's own id in the context. */
let shapes: Record<string, (call: (c: Context) => Promise<unknown>) => Promise<unknown>>;

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', undefined);
  vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', undefined);
  await cleanDb(db);
  user = await db.user.create({ data: { id: generateId(), handle: 'po-alice', githubId: 127001, githubUsername: 'alice127' } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'PO Org', urn: 'po127.test' } });
  const app = await db.app.create({ data: { organizationId: org.id, name: 'PO App', urn: 'po127.test:app' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'PO Agent', urn: 'po127.test:agent' } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'PO Worker', slug: 'po-worker', heldByUserId: user.id } });
  const workerSession = await db.session.create({ data: { id: generateId(), appId: app.id, agentId: agent.id, workerId: worker.id, userId: user.id, tool: 'vitest' } });
  workerSessionId = workerSession.id;
  shapes = {
    boundWorker: (call) => runAsActor({ workerId: worker.id, agentId: agent.id }, () => call(userCtx(user.id))),
    sessionRowWorker: (call) => call(userCtx(user.id, { sessionId: workerSession.id })),
    ambiguousActor: (call) => requestActorStorage.run({ workerId: null, agentId: null, ambiguousSessionIds: ['s1', 's2'] } as never, () => call(userCtx(user.id))),
    refusedBinding: (call) => call(userCtx(user.id, { sessionBindingRefused: true } as never)),
    runPrincipal: (call) => call(userCtx(user.id, { clientId: `${RUN_CLIENT_PREFIX}${generateId()}`, appId: app.id, organizationId: org.id } as never)),
  };
});
afterEach(() => vi.unstubAllEnvs());

const mint = (c: Context, label = 'k') => M.createUserApiKey(undefined, { label }, c) as Promise<{ userApiKey: { id: string }; rawKey: string }>;
const revoke = (id: string, c: Context) => M.revokeUserApiKey(undefined, { id }, c);
const keys = () => db.userApiKey.findMany({ where: { userId: user.id }, select: { id: true, revokedAt: true }, orderBy: { createdAt: 'asc' } });

describe('createUserApiKey is person-only', () => {
  it('refuses every worker-bound shape and a run with the same FORBIDDEN, and mints nothing', async () => {
    expect(await answers((shape) => shape((c) => outcome(mint(c))))).toEqual(allForbidden());
    expect(await keys()).toEqual([]);
  });

  it('a worker-bound request presenting the person\'s own key is refused too, and mints nothing', async () => {
    const own = await mint(userCtx(user.id));
    expect(await answers((shape) => shape((c) => outcome(mint({ ...c, apiKeyId: own.userApiKey.id } as Context))))).toEqual(allForbidden());
    expect((await keys()).map((k) => k.id)).toEqual([own.userApiKey.id]);
  });

  it('the person, signed in or with their own key and no worker binding, mints as before', async () => {
    const first = await mint(userCtx(user.id));
    expect(first.rawKey).toMatch(/^hdr_user_/);
    const second = await mint(userCtx(user.id, { apiKeyId: first.userApiKey.id }), 'from-key');
    expect(second.rawKey).toMatch(/^hdr_user_/);
    expect(await keys()).toHaveLength(2);
  });
});

describe('revokeUserApiKey is person-only', () => {
  it('refuses every worker-bound shape and a run with the same FORBIDDEN, and revokes nothing', async () => {
    const k = await mint(userCtx(user.id));
    const child = await mint(userCtx(user.id, { apiKeyId: k.userApiKey.id }), 'child');
    expect(await answers((shape) => shape((c) => outcome(revoke(k.userApiKey.id, c))))).toEqual(allForbidden());
    expect(await answers((shape) => shape((c) => outcome(revoke(k.userApiKey.id, { ...c, apiKeyId: k.userApiKey.id } as Context))))).toEqual(allForbidden());
    expect(await keys()).toEqual([{ id: k.userApiKey.id, revokedAt: null }, { id: child.userApiKey.id, revokedAt: null }]);
  });

  it('every worker-bound shape and a run is refused FORBIDDEN before the key is looked up: an unknown id answers FORBIDDEN, not NOT_FOUND', async () => {
    const unknown = generateId();
    expect(await answers((shape) => shape((c) => outcome(revoke(unknown, c))))).toEqual(allForbidden());
    // The control: the person, asking about the same unknown id, gets NOT_FOUND, so the FORBIDDEN above is the person-only gate and not a missing-key answer.
    expect(await outcome(revoke(unknown, userCtx(user.id)))).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('the person may revoke the very key the request presents, and the keys it minted', async () => {
    const k = await mint(userCtx(user.id));
    const child = await mint(userCtx(user.id, { apiKeyId: k.userApiKey.id }), 'child');
    const out = await revoke(k.userApiKey.id, userCtx(user.id, { apiKeyId: k.userApiKey.id }));
    expect(out).toMatchObject({ id: k.userApiKey.id });
    const after = await keys();
    expect(after.map((r) => [r.id, r.revokedAt !== null])).toEqual([[k.userApiKey.id, true], [child.userApiKey.id, true]]);
  });

  it('the person with no worker binding revokes a key and the keys it minted, as before', async () => {
    const k = await mint(userCtx(user.id));
    const child = await mint(userCtx(user.id, { apiKeyId: k.userApiKey.id }), 'child');
    await revoke(k.userApiKey.id, userCtx(user.id));
    const after = await keys();
    expect(after.map((r) => [r.id, r.revokedAt !== null])).toEqual([[k.userApiKey.id, true], [child.userApiKey.id, true]]);
  });
});

describe('over HTTP: the person\'s own key naming a worker session in X-Hadron-Session', () => {
  let http: Server;
  let base: string;
  beforeAll(async () => {
    http = httpServer(await createServerOnCleanDb());
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await closeServerIfStarted(http); });

  async function keyFor(userId: string): Promise<{ raw: string; id: string }> {
    const raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    const row = await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4) } });
    return { raw, id: row.id };
  }
  type GraphqlBody = {
    data?: { createUserApiKey: { rawKey: string; userApiKey: { id: string } }; revokeUserApiKey: { id: string; revokedAt: string | null } };
    errors?: Array<{ message?: string; extensions?: { code?: string } }>;
  };
  async function post(raw: string, session: string | null, query: string, variables: Record<string, unknown> = {}): Promise<GraphqlBody> {
    const res = await fetch(`${base}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}`, ...(session ? { 'X-Hadron-Session': session } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    return (await res.json()) as GraphqlBody;
  }
  const MINT = 'mutation($l:String){createUserApiKey(label:$l){rawKey userApiKey{id}}}';
  const REVOKE = 'mutation($id:ID!){revokeUserApiKey(id:$id){id revokedAt}}';

  it('mints nothing and revokes nothing: both answer FORBIDDEN; without the header the same key mints and revokes', async () => {
    const own = await keyFor(user.id);
    const minted = await post(own.raw, workerSessionId, MINT, { l: 'http' });
    expect(minted.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    const revoked = await post(own.raw, workerSessionId, REVOKE, { id: own.id });
    expect(revoked.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(await keys()).toEqual([{ id: own.id, revokedAt: null }]);

    const plain = await post(own.raw, null, MINT, { l: 'http' });
    expect(plain.errors, JSON.stringify(plain.errors)).toBeUndefined();
    const pulled = await post(own.raw, null, REVOKE, { id: plain.data!.createUserApiKey.userApiKey.id });
    expect(pulled.errors, JSON.stringify(pulled.errors)).toBeUndefined();
    expect(pulled.data!.revokeUserApiKey.revokedAt).not.toBeNull();
  });
});
