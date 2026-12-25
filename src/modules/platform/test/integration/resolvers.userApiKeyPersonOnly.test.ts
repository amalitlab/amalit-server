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
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { RUN_CLIENT_PREFIX } from '../../../auth/lib/auth/runPrincipal.js';
import { requestActorStorage, runAsActor } from '../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';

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

  it('the person with no worker binding revokes a key and the keys it minted, as before', async () => {
    const k = await mint(userCtx(user.id));
    const child = await mint(userCtx(user.id, { apiKeyId: k.userApiKey.id }), 'child');
    await revoke(k.userApiKey.id, userCtx(user.id));
    const after = await keys();
    expect(after.map((r) => [r.id, r.revokedAt !== null])).toEqual([[k.userApiKey.id, true], [child.userApiKey.id, true]]);
  });
});
