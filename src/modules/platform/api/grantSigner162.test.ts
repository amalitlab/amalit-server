/**
 * hadron-internal#162 (hrn:node:hadronmemory.com:specs:cor:dmo:050:13): who signs a `bootprompt.compile.approve` grant on an
 * organization's App. Pinned on the issuer gate (`requireActionIssuer`) and on the signing ceremony over HTTP.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { createServer } from '../../../composition/server.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { authorizationDenied } from '../../auth/lib/auth/authorizationDenied.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { requireActionIssuer } from '../lib/grants/issuers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { createGrantSigningRequestInTransaction } from '../lib/signing/grantRequests.js';

const ACTION = 'bootprompt.compile.approve';
const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';

type Person = { id: string; roles: string[]; key: SoftPasskey };

let server: Server;
let base: string;
let orgId: string;
let appId: string;
let nodeId: string;
let workerId: string;
let requesterId: string;
/** Platform roles only. */
let platformAdmin: Person, platformOwner: Person;
/** Managers of the App in their own right. */
let orgAdmin: Person, orgOwner: Person, appOwnerMember: Person, platformAndOrgAdmin: Person, platformAndOwnerMember: Person;

async function person(handle: string, opts: { roles?: string[]; org?: 'ADMIN' | 'OWNER' | 'CONTRIBUTOR'; member?: boolean } = {}): Promise<Person> {
  const roles = opts.roles ?? [];
  const user = await db.user.create({ data: { handle, roles: roles as never } });
  if (opts.org) await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: opts.org } });
  // hadron-internal#125: an owner of an org App is a live member of it
  if (opts.member && !opts.org) await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: 'CONTRIBUTOR' } });
  if (opts.member) await db.appMember.create({ data: { appId, userId: user.id, role: 'owner' } });
  const key = softPasskey();
  await insertSoftPasskey(db, user.id, key, { label: `${handle} key` });
  return { id: user.id, roles, key };
}

beforeEach(async () => {
  await cleanDb(db);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  await upsertPlatformActions(db);
  const { org } = await createDbOrgAndGraph(db, { orgName: 'g162', graphName: 'g162' });
  orgId = org.id;
  const app = await db.app.create({ data: { organizationId: orgId, name: 'a162', urn: `${org.urn}:a162` } });
  appId = app.id;
  const agent = await db.agent.create({ data: { organizationId: orgId, name: 'r162', urn: `${org.urn}:r162` } });
  const install = await db.memory.create({ data: {
    id: generateId(), class: 'system', name: 'install', urn: `${org.urn}:install162`, organizationId: orgId, appId,
    installOfAgentId: agent.id, isInstallMemory: true,
  } as never });
  nodeId = (await createDbNode(db, { loc: 'boot:compiled', memoryId: install.id, name: 'compiled', content: 'x' })).id;
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'w162', slug: 'w162' } })).id;
  requesterId = (await db.user.create({ data: { handle: 'r162-requester', roles: [] } })).id;

  platformAdmin = await person('p-admin', { roles: ['ADMIN'] });
  platformOwner = await person('p-owner', { roles: ['OWNER'] });
  orgAdmin = await person('o-admin', { org: 'ADMIN' });
  orgOwner = await person('o-owner', { org: 'OWNER' });
  appOwnerMember = await person('a-owner', { member: true });
  platformAndOrgAdmin = await person('p-o-admin', { roles: ['ADMIN'], org: 'ADMIN' });
  platformAndOwnerMember = await person('p-a-owner', { roles: ['ADMIN'], member: true });

  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  vi.unstubAllEnvs();
});

const inOwnRight = () => [['org ADMIN', orgAdmin], ['org OWNER', orgOwner], ['App owner member', appOwnerMember],
  ['platform ADMIN who is org ADMIN', platformAndOrgAdmin], ['platform ADMIN who is App owner member', platformAndOwnerMember]] as const;
const byRoleAlone = () => [['platform ADMIN', platformAdmin], ['platform OWNER', platformOwner]] as const;

/** The issuer gate's caller: a person acting as themselves, as the ceremony's `personContext` builds it (no worker credential). */
const issuerCtx = (p: Pick<Person, 'id' | 'roles'>) => ({ db, userId: p.id, roles: p.roles }) as unknown as Context;

const sign = (p: Person, action: string, values: unknown, app = appId) =>
  requireActionIssuer(issuerCtx(p), action, app, values)
    .then(() => 'OK', (e: { extensions?: { code?: string } }) => e?.extensions?.code ?? String(e));

async function openRequest(): Promise<string> {
  const id = generateId();
  await db.$executeRawUnsafe(`INSERT INTO grants (id, app_id, worker_id, action, action_values, reason, created_at, updated_at)
    VALUES ($1, $2, $3, $4, $5::jsonb, 'approve', (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC'))`,
  id, appId, workerId, ACTION, JSON.stringify({ compiledNode: [nodeId] }));
  const request = await db.$transaction((tx) => createGrantSigningRequestInTransaction(tx, id, {
    appId, requester: { userId: requesterId, appId: null, workerId: null, sessionId: null },
  }));
  return request.id;
}

const post = (id: string, path: string, body: unknown, cookie?: string) => fetch(`${base}/grant-signing/${id}/${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body),
});

/** The passkey proof that opens a signing request: the status the person gets. */
async function prove(requestId: string, who: Person): Promise<number> {
  return (await proveRaw(requestId, who)).status;
}

/**
 * The proof of {@link prove}, answered as the wire carries it: the status and the body's exact text. The challenge step is the
 * same for everyone (it names no person), so it must open: anything else fails here, not as a confusing later mismatch.
 */
async function proveRaw(requestId: string, who: Person): Promise<{ status: number; body: string }> {
  const opened = await post(requestId, 'proof/challenge', {});
  expect(opened.status, 'proof/challenge').toBe(200);
  const cookie = (opened.headers.get('set-cookie') ?? '').split(';')[0];
  const { ceremonyId, challenge } = await opened.json() as { ceremonyId: string; challenge: string };
  const a = who.key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter: 1 });
  const res = await post(requestId, 'proof', {
    ceremonyId, credentialId: who.key.credentialId.toString('base64url'),
    authenticatorData: a.authenticatorData.toString('base64url'),
    clientDataJson: a.clientDataJson.toString('base64url'), signature: a.signature.toString('base64url'),
  }, cookie);
  return { status: res.status, body: await res.text() };
}

/** The issuer gate's refusal as a GraphQL response carries it: the error's serialized form (message, extensions), or 'OK'. */
const signRaw = (p: Pick<Person, 'id' | 'roles'>, values: unknown) =>
  requireActionIssuer(issuerCtx(p), ACTION, appId, values).then(() => 'OK', (e: unknown) => {
    // Only a GraphQL error is an answer a caller can receive; anything else fails the test as itself.
    if (!(e instanceof GraphQLError)) throw e;
    return JSON.stringify(e.toJSON());
  });

describe('hadron-internal#162: the signer of bootprompt.compile.approve on an organization\'s App', () => {
  it('a platform role alone is refused at the gate', async () => {
    for (const [name, p] of byRoleAlone()) expect(await sign(p, ACTION, { compiledNode: [nodeId] }), name).toBe('FORBIDDEN');
  });

  it('a platform role alone is refused at the ceremony', async () => {
    const request = await openRequest();
    for (const [name, p] of byRoleAlone()) expect(await prove(request, p), name).toBe(403);
  });

  it('a manager in their own right signs, at the gate and at the ceremony', async () => {
    const request = await openRequest();
    for (const [name, p] of inOwnRight()) {
      expect(await sign(p, ACTION, { compiledNode: [nodeId] }), name).toBe('OK');
      expect(await prove(request, p), name).toBe(200);
    }
  });

  it('a user-owned App: its owner signs, a platform role included; another platform admin does not', async () => {
    const own = await db.app.create({ data: { ownerUserId: platformAdmin.id, name: 'own162', urn: 'p-admin:own162' } });
    expect(await sign(platformAdmin, ACTION, { compiledNode: [nodeId] }, own.id)).toBe('OK');
    expect(await sign(platformOwner, ACTION, { compiledNode: [nodeId] }, own.id)).toBe('FORBIDDEN');
  });

  // #9249 item 2: the control that guards the issuer gate's one-call refactor (the gate must still refuse a caller who manages by neither route).
  it('a signer who manages the App by neither route is refused, at the gate and at the ceremony', async () => {
    const stranger = await person('nobody', {});
    const contributor = await person('contributor', { org: 'CONTRIBUTOR' });
    const request = await openRequest();
    for (const [name, p] of [['no role, no membership', stranger], ['org CONTRIBUTOR', contributor]] as const) {
      expect(await sign(p, ACTION, { compiledNode: [nodeId] }), name).toBe('FORBIDDEN');
      expect(await prove(request, p), name).toBe(403);
    }
  });

  it('a user-owned App: a signer who manages it by neither route is refused', async () => {
    const own = await db.app.create({ data: { ownerUserId: appOwnerMember.id, name: 'own162b', urn: 'a-owner:own162b' } });
    const stranger = await person('nobody-own', {});
    expect(await sign(appOwnerMember, ACTION, { compiledNode: [nodeId] }, own.id)).toBe('OK');
    expect(await sign(stranger, ACTION, { compiledNode: [nodeId] }, own.id)).toBe('FORBIDDEN');
  });

  it('the other actions a manager of the App signs are unchanged for a platform role', async () => {
    for (const [name, p] of byRoleAlone()) {
      for (const action of ['workers.staff', 'app.members', 'worker.session.restart']) {
        expect(await sign(p, action, {}), `${name} ${action}`).toBe('OK');
      }
    }
  });
});

// #9370 (hrn:node:hadronmemory.com:specs:cor:dmo:050:13): the refusal of a signer who manages the App by a platform role alone is the
// refusal of a signer who does not manage it at all, byte for byte: no code, message or status tells a platform admin which of the two
// they are. The code and the status are pinned above ("a platform role alone is refused at the gate / at the ceremony"); these pin the
// whole answer, against two non-managers: no role at all, and an org CONTRIBUTOR.
describe('#9370: a platform role alone is refused exactly as a non-manager is', () => {
  const nonManagers = async () => [['no role', await person('nobody-9370', {})], ['org CONTRIBUTOR', await person('contributor-9370', { org: 'CONTRIBUTOR' })]] as const;

  it('at the issuer gate: the same serialized error, the shared FORBIDDEN one', async () => {
    const values = { compiledNode: [nodeId] };
    const expected = JSON.stringify(authorizationDenied().toJSON());
    expect(expected).toBe('{"message":"Forbidden","extensions":{"code":"FORBIDDEN"}}');
    for (const [name, p] of [...await nonManagers(), ...byRoleAlone()]) expect(await signRaw(p, values), name).toBe(expected);
  });

  // The wire answer. The ceremony turns every refusal the gate raises into its one uniform 403 (`mayIssue`, then `refuse()`), so this
  // goes red only when the refusal is dropped; a refusal that differs in message or code is caught by the gate pin above.
  it('at the signing ceremony: the same status and body, each on a request of its own', async () => {
    const answers: Array<readonly [string, { status: number; body: string }]> = [];
    for (const [name, p] of [...await nonManagers(), ...byRoleAlone()]) answers.push([name, await proveRaw(await openRequest(), p)] as const);
    const [, first] = answers[0];
    expect(first.status).toBe(403);
    expect(JSON.parse(first.body)).toEqual({ error: 'forbidden' });
    for (const [name, answer] of answers) expect(answer, name).toEqual(first);
  });
});
