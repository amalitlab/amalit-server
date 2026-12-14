/**
 * hadron-internal#117 (cor:api:140:00): the person arguments outside that rule's exception name a user by id or
 * `hrn:user:` URN. An email is refused by shape, before anything is looked up. Asked over HTTP, so what is compared is
 * the whole response a caller receives.
 */
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentSubscription, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { signJwt } from '../../../../auth/auth/jwt.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let server: Server;
let base: string;
let org: { id: string; urn: string };
let app: { id: string };
let agent: { id: string };
let admin: { id: string; handle: string };
let adminToken: string;
let outsiderToken: string;
let target: { id: string; handle: string; email: string };
let targetToken: string;

async function ask(query: string, variables: Record<string, unknown>, bearer: string) {
  const response = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ query, variables }),
  });
  return { status: response.status, text: await response.text() };
}
type Answer = Awaited<ReturnType<typeof ask>>;
const body = (a: Answer) => JSON.parse(a.text) as { data?: Record<string, unknown> | null; errors?: { message: string; extensions: { code: string } }[] };
const code = (a: Answer) => body(a).errors?.[0]?.extensions.code;

const DOORS = {
  startImpersonation: {
    query: 'mutation($on: String!, $user: String!) { startImpersonation(orgRef: $on, userRef: $user) { token } }',
    on: () => org.id,
  },
  revokeAgentSubscription: {
    query: 'mutation($on: ID!, $user: ID!) { revokeAgentSubscription(agentRef: $on, userRef: $user) { userId } }',
    on: () => agent.id,
  },
  ensureAppMember: {
    query: 'mutation($on: ID!, $user: ID!) { ensureAppMember(appRef: $on, userRef: $user, role: "member") { userId } }',
    on: () => app.id,
  },
  removeAppMember: {
    query: 'mutation($on: ID!, $user: ID!) { removeAppMember(appRef: $on, userRef: $user) }',
    on: () => app.id,
  },
  heldWorkers: {
    query: 'query($user: String!) { heldWorkers(userRef: $user) { total } }',
    on: () => undefined,
  },
} as const;
type Door = keyof typeof DOORS;

const call = (door: Door, user: string, bearer = adminToken, on: string | undefined = DOORS[door].on()) =>
  ask(DOORS[door].query, { on, user }, bearer);

async function person(prefix: string) {
  const handle = `${prefix}-${generateId().slice(-8)}`;
  const email = `${handle}@example.com`;
  const user = await db.user.create({ data: { id: generateId(), handle, email, roles: ['READER'] } });
  return { id: user.id, handle, email, token: await signJwt({ sub: user.id, roles: ['READER'] }) };
}

beforeAll(async () => {
  server = createHttpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeServerIfStarted(server);
});

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({
    data: { id: generateId(), name: 'ref117', urn: `ref117-${generateId().slice(-8)}` },
    select: { id: true, urn: true },
  });
  agent = await db.agent.create({
    data: {
      id: generateId(),
      organizationId: org.id,
      urn: `${org.urn}:agent`,
      name: 'agent',
      installationPolicy: { maxMembers: 'unlimited', memberRoles: ['owner', 'member'] },
    },
  });
  ({ app } = await createDbAppWithKey(db, `ref117-app-${generateId().slice(-8)}`, org.id));
  await createDbAppAgent(db, app.id, agent.id);
  const a = await person('ref117-admin');
  const o = await person('ref117-outsider');
  const t = await person('ref117-target');
  admin = a;
  adminToken = a.token;
  outsiderToken = o.token;
  target = t;
  targetToken = t.token;
  await db.orgMember.createMany({
    data: [
      { organizationId: org.id, userId: a.id, role: 'ADMIN' },
      { organizationId: org.id, userId: t.id, role: 'READER' },
    ],
  });
});

describe('an email is refused by shape at each door', () => {
  it.each(Object.keys(DOORS) as Door[])('%s: one answer for an existing and a missing address', async (door) => {
    const missing = `nobody-${generateId().slice(-8)}@example.com`;
    for (const bearer of [adminToken, outsiderToken, targetToken]) {
      const answers = await Promise.all(
        [target.email, target.email.toUpperCase(), `  ${target.email} `, missing].map((user) => call(door, user, bearer)),
      );
      expect(code(answers[0]!)).toBe('URN_NOT_QUALIFIED');
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      expect(answers[0]!.text.toLowerCase()).not.toContain(target.handle);
      expect(answers[0]!.text).not.toContain('example.com');
    }
    // Before any read: the thing acted on is not looked up either.
    if (DOORS[door].on() !== undefined) {
      expect(await call(door, target.email, adminToken, generateId())).toEqual(await call(door, target.email));
    }
    expect(await db.appMember.count({ where: { appId: app.id } })).toBe(0);
    expect(await db.impersonationSession.count()).toBe(0);
  });
});

describe('an id and an hrn:user: URN keep working', () => {
  const forms = () => [target.id, `hrn:user:${target.handle}`];

  it('startImpersonation', async () => {
    for (const ref of forms()) {
      expect(body(await call('startImpersonation', ref)).errors).toBeUndefined();
    }
  });

  it('ensureAppMember, removeAppMember (manager and self) and leaveApp', async () => {
    const members = () => db.appMember.count({ where: { appId: app.id, userId: target.id } });
    for (const ref of forms()) {
      for (const bearer of [adminToken, targetToken]) {
        expect(body(await call('ensureAppMember', ref)).errors).toBeUndefined();
        expect(await members()).toBe(1);
        expect(body(await call('removeAppMember', ref, bearer)).errors).toBeUndefined();
        expect(await members()).toBe(0);
      }
    }
    expect(body(await call('ensureAppMember', target.id)).errors).toBeUndefined();
    expect(body(await ask('mutation($on: ID!) { leaveApp(appRef: $on) { __typename } }', { on: app.id }, targetToken)).errors).toBeUndefined();
    expect(await members()).toBe(0);
  });

  it('revokeAgentSubscription', async () => {
    await createDbAgentSubscription(db, target.id, agent.id);
    for (const ref of forms()) {
      expect(body(await call('revokeAgentSubscription', ref)).errors).toBeUndefined();
    }
  });

  it('heldWorkers', async () => {
    for (const ref of [...forms(), target.handle]) {
      expect(body(await call('heldWorkers', ref)).data).toEqual({ heldWorkers: { total: 0 } });
    }
  });
});

it('startImpersonation judges the caller before it looks the target up', async () => {
  const missing = `hrn:user:nobody-${generateId().slice(-8)}`;
  const answers = await Promise.all(
    [`hrn:user:${target.handle}`, target.id, missing, generateId()].map((ref) => call('startImpersonation', ref, outsiderToken)),
  );
  expect(code(answers[0]!)).toBe('FORBIDDEN');
  for (const answer of answers) expect(answer).toEqual(answers[0]);
  // The admin of the organization still learns that the target does not exist.
  expect(code(await call('startImpersonation', missing))).toBe('NOT_FOUND');
});

it('revokeAgentSubscription for a user with no subscription answers a fixed refusal and changes nothing', async () => {
  const answers = [await call('revokeAgentSubscription', target.id), await call('revokeAgentSubscription', admin.id)];
  expect(code(answers[0]!)).toBe('NOT_FOUND');
  expect(body(answers[0]!).errors![0]!.message).toBe('That user has no subscription to this agent.');
  expect(answers[1]).toEqual(answers[0]);
  expect(await db.agentSubscription.count()).toBe(0);
});
