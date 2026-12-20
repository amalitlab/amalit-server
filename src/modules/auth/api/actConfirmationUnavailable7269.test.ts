/**
 * #7269 (hrn:node:hadronmemory.com:specs:cor:aut:040; QRC = A, Holger 2026-12-19): at the five passkey-confirmed doors a
 * caller that can never confirm is refused PASSKEY_CONFIRMATION_UNAVAILABLE with `extensions.reason` from the closed set
 * IMPERSONATION, RUN, WORKER_SESSION, APP_KEY (that order wins when a caller is several), with no `requestId`, no
 * `ceremonyUrl` and nothing staged. A person still gets REQUIRED with a request; both switches off leave the act in the call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { requestActorStorage } from '../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../platform/lib/workerSignature.js';
import { insertSoftPasskey, softPasskey } from '../test/softPasskey.js';
import { createUserApiKeyDoor } from './graphql/schema/createUserApiKey.js';
import { orgMutations } from './graphql/schema/resolvers.mutation.org.js';
import { confirmActOrStage } from '../lib/actConfirmation/requests.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';

const RP = 'localhost', ORIGIN = 'http://localhost:4000';
type Refusal = Error & { extensions: Record<string, unknown> };
const refusal = async (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e) => e as Refusal);

let holger: string, ben: string, dana: string, orgId: string;
const me = (extra: Partial<AuthRequest> = {}): AuthRequest => ({ db, userId: holger, roles: [], ...extra } as AuthRequest);
/** The refused act did not happen: no key, the user is there, Ben is still an ADMIN, Dana is no member, no invitation. */
async function expectNothingDone() {
  expect(await db.userApiKey.count()).toBe(0);
  expect(await db.user.count({ where: { id: holger, deletedAt: null } })).toBe(1);
  expect((await db.orgMember.findFirst({ where: { organizationId: orgId, userId: ben, deletedAt: null } }))?.role).toBe('ADMIN');
  expect(await db.orgMember.count({ where: { organizationId: orgId, userId: dana, deletedAt: null } })).toBe(0);
  expect(await db.userInvitation.count()).toBe(0);
}
const requests = () => db.$queryRaw<Array<{ id: string }>>`SELECT id FROM act_confirmation_requests`;

const doors: Array<[string, (c: AuthRequest) => Promise<unknown>]> = [
  ['createUserApiKey', (c) => createUserApiKeyDoor(c, 'x')],
  ['deleteUser', (c) => orgMutations.deleteUser(undefined, {}, c)],
  ['addOrgMember (OWNER)', (c) => orgMutations.addOrgMember(undefined, { orgRef: orgId, userRef: dana, role: 'OWNER' }, c)],
  ['updateOrgMember (OWNER)', (c) => orgMutations.updateOrgMember(undefined, { orgRef: orgId, userRef: ben, role: 'OWNER' }, c)],
  ['createUserInvitation (OWNER)', (c) => orgMutations.createUserInvitation(undefined, { orgRef: orgId, memberRole: 'OWNER' }, c)],
];

// A real impersonation scope: the one org it may see into, so the doors' own org gates admit it and the confirmation gate is reached.
const impersonating = () => ({ sessionId: 'imp-session', actorUserId: 'admin-user', orgId, expiresAt: new Date(Date.now() + 3600_000) });

type Shape = { reason: string; ctx: () => Partial<AuthRequest>; actor?: { workerId: string } };
const shapes: Shape[] = [
  { reason: 'IMPERSONATION', ctx: () => ({ impersonation: impersonating() as never }) },
  { reason: 'RUN', ctx: () => ({ clientId: 'run:some-run' }) },
  { reason: 'WORKER_SESSION', ctx: () => ({ sessionBindingRefused: true }) as never },
  { reason: 'WORKER_SESSION', ctx: () => ({}), actor: { workerId: 'worker-1' } },
  { reason: 'APP_KEY', ctx: () => ({ appKeyId: 'app-key-id', appId: 'app-id' }) as never },
  { reason: 'APP_KEY', ctx: () => ({ appId: 'app-id' }) as never },
  { reason: 'APP_KEY', ctx: () => ({ appKeyId: 'app-key-id' }) as never },
  { reason: 'WORKER_SESSION', ctx: () => ({ appId: 'app-id' }) as never, actor: { workerId: 'worker-1' } },
];
const asShape = <T>(s: Shape, f: () => Promise<T>) => (s.actor ? requestActorStorage.run({ workerId: s.actor.workerId, agentId: null }, f) : f());

beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP); vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await cleanDb(db);
  holger = (await db.user.create({ data: { email: `${generateId()}@q7269.test`, handle: `holger-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  ben = (await db.user.create({ data: { email: `${generateId()}@q7269.test`, handle: `ben-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Q7269 Org', urn: `q7269-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: holger, role: 'OWNER' } });
  dana = (await db.user.create({ data: { email: `${generateId()}@q7269.test`, handle: `dana-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  const carl = (await db.user.create({ data: { email: `${generateId()}@q7269.test`, handle: `carl-${generateId().slice(0, 8).toLowerCase()}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: carl, role: 'OWNER' } }); // so deleteUser is not blocked by SOLE_ORG_OWNER
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: ben, role: 'ADMIN' } });
  await insertSoftPasskey(db, holger, softPasskey(), { rpId: RP });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('#7269 a caller that can never confirm is refused PASSKEY_CONFIRMATION_UNAVAILABLE with a reason', () => {
  for (const shape of shapes) {
    for (const [door, call] of doors) {
      // createUserApiKey refuses an impersonated session itself (FORBIDDEN, switch or no switch) before the confirmation gate is
      // reached, so the gate's IMPERSONATION reason is unreachable there; pinned separately below.
      if (shape.reason === 'IMPERSONATION' && door === 'createUserApiKey') continue;
      it(`${door}: ${shape.reason} (${Object.keys(shape.ctx()).join('+') || 'no ctx'}${shape.actor ? ', published actor' : ''})`, async () => {
        const e = await asShape(shape, () => refusal(call(me(shape.ctx()))));
        expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason: shape.reason });
        expect(e.extensions.requestId).toBeUndefined();
        expect(e.extensions.ceremonyUrl).toBeUndefined();
        expect(e.message).not.toMatch(/IMPERSONATION|RUN|WORKER_SESSION|APP_KEY/);
        expect(await requests()).toEqual([]);
        await expectNothingDone();
      });
    }
  }

  it('a session row that names a worker is WORKER_SESSION with no request actor (the row is read, never a client flag)', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'A7269', urn: `q7269-app-${generateId().slice(0, 6).toLowerCase()}` } });
    const agent = await db.agent.create({ data: { organizationId: orgId, name: 'a7269', urn: `a7269-${generateId().slice(0, 6).toLowerCase()}` } });
    const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'w7269', slug: `w7269-${generateId().slice(0, 6).toLowerCase()}` } });
    const session = await db.session.create({ data: { id: generateId(), appId: app.id, workerId: worker.id, agentId: agent.id } as never });
    const e = await refusal(db.$transaction((tx) => confirmActOrStage(tx, { ...me({ sessionId: session.id } as never), db: tx } as never, 'ACCOUNT_DELETE', {})));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason: 'WORKER_SESSION' });
    expect(await requests()).toEqual([]);
  });

  it('a run that also carries an App is RUN, not APP_KEY (the order is fixed)', async () => {
    const e = await refusal(createUserApiKeyDoor(me({ clientId: 'run:r', appId: 'app-id' } as never), 'x'));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason: 'RUN' });
  });

  it('createUserApiKey: an impersonated session keeps its own FORBIDDEN, judged before the confirmation gate (unchanged)', async () => {
    const e = await refusal(createUserApiKeyDoor(me({ impersonation: impersonating() } as never), 'x'));
    expect(e.extensions).toMatchObject({ code: 'FORBIDDEN' });
    expect(await requests()).toEqual([]);
  });

  it('an impersonated run is IMPERSONATION (first in the order)', async () => {
    const e = await refusal(orgMutations.deleteUser(undefined, {}, me({ impersonation: impersonating(), clientId: 'run:r', appId: 'app-id' } as never)));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_UNAVAILABLE', reason: 'IMPERSONATION' });
  });
});

describe('#7269 controls (green on main too)', () => {
  it('a person acting as themselves still gets REQUIRED with a request', async () => {
    const e = await refusal(createUserApiKeyDoor(me(), 'x'));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_REQUIRED', requestId: expect.any(String), ceremonyUrl: expect.any(String) });
    expect(e.extensions.reason).toBeUndefined();
  });

  it('both switches off leave the act in the call: the gate lets every caller shape through, and a person mints', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false'); vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'false');
    await createUserApiKeyDoor(me(), 'in-the-call');
    expect(await db.userApiKey.count({ where: { userId: holger } })).toBe(1);
    for (const shape of shapes) {
      const out = await asShape(shape, () => db.$transaction((tx) => confirmActOrStage(tx, { ...me(shape.ctx()), db: tx } as never, 'ACCOUNT_DELETE', {})));
      expect(out, `${shape.reason}`).toBeNull();
    }
    expect(await requests()).toEqual([]);
  });

  it('a caller with no user id and none of the four kinds keeps REQUIRED with no request', async () => {
    const e = await refusal(db.$transaction((tx) => confirmActOrStage(tx, { db: tx } as never, 'ACCOUNT_DELETE', {})));
    expect(e.extensions).toMatchObject({ code: 'PASSKEY_CONFIRMATION_REQUIRED' });
    expect(e.extensions.requestId).toBeUndefined();
    expect(e.extensions.reason).toBeUndefined();
    expect(await requests()).toEqual([]);
  });
});
