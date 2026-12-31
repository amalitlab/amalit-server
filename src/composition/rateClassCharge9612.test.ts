/**
 * amalit-server#9612 (class issue 2 of 5 under #1793): the fifteen OUTBOUND rows of the shared rate class table (the sixteen of the
 * issue, less `sendContactMessage`, which has a limit of its own, hadron-internal#296), charged by the GraphQL entrance, LOG_ONLY.
 * Over the real HTTP endpoint (`/graphql`), so the mount wiring is what is pinned.
 *
 * Acceptance 1 (each field adds one), 2 (the older limits stay), 3 (a call refused before it would send: counted, and pinned),
 * 4 (LOG_ONLY: the answer it had), 5 (an unreadable policy store refuses, per field). The Xabat amendments of #9611 apply: a row
 * counts in a counter of its own and never refuses over a limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../shared/integrations/db/client.js';
import { cleanDb } from '../shared/test/helpers.js';
import { generateId } from '../shared/lib/id.js';
import { RATE_WINDOW_TEST_TIMEOUT_MS, withinOneRateWindow } from '../shared/test/rateWindow.js';
import { admitRate, COUNT_ONLY_SUFFIX } from '../modules/auth/lib/rateLimit/index.js';
import { signJwt } from '../modules/auth/auth/jwt.js';
import { encryptToken } from '../shared/lib/tokenCrypto.js';
import { admitTest, resetAiConfigTestLimiter, AI_CONFIG_TEST_LIMIT } from '../modules/platform/controller/operations/testAiServiceConfig.js';
import { createServer } from './server.js';
import { RATE_CLASS_TABLE } from './rateClassTable.js';
import { withRootFieldClassCharge } from './rateClassCharge.js';

let server: Server | undefined;
let base = '';
let token = '';
let userId = '';

beforeEach(async () => {
  await cleanDb(db);
  const u = await db.user.create({ data: { githubId: 961201, githubUsername: 'rate-class-9612', roles: ['ADMIN'] } });
  userId = u.id;
  server = httpServer(await createServer());
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: ['ADMIN'] });
  await withinOneRateWindow(db, 'OUTBOUND');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function post(query: string) {
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ query }) });
  return (await r.json()) as { data?: Record<string, unknown> | null; errors?: Array<{ message: string; extensions?: Record<string, unknown> }> };
}
/** What the limiter has counted for the charged OUTBOUND rows (count-only: bucket class `OUTBOUND:count`): the largest `used` of the rows of one dimension. */
async function used(dimension: 'principal' | 'key' | 'ip', bucketClass = `OUTBOUND${COUNT_ONLY_SUFFIX}`): Promise<number> {
  const rows = await db.rateLimitBucket.findMany({ where: { fieldClass: bucketClass, dimension } });
  return rows.reduce((m, r) => Math.max(m, Number(r.used)), 0);
}

const T = '{ dateTime:"2030-01-01T10:00:00Z" }';
/** One call of each field this issue charges. The arguments only have to pass GraphQL validation: the charge comes before the resolver. */
const CHARGED_CALLS: Record<string, string> = {
  calendarCreateEvent: `mutation { calendarCreateEvent(connectionRef:"x",title:"t",start:${T},end:${T}) { __typename } }`,
  calendarDeleteEvent: 'mutation { calendarDeleteEvent(connectionRef:"x",eventId:"x") }',
  calendarRespondToEvent: 'mutation { calendarRespondToEvent(connectionRef:"x",eventId:"x",response:ACCEPTED) { __typename } }',
  calendarUpdateEvent: 'mutation { calendarUpdateEvent(connectionRef:"x",eventId:"x") { __typename } }',
  createSlackConnection: 'mutation { createSlackConnection(orgRef:"x",appRef:"x",botToken:"x",appToken:"x") { __typename } }',
  createTelegramConnection: 'mutation { createTelegramConnection(appRef:"x",botToken:"x") { __typename } }',
  createUserInvitation: 'mutation { createUserInvitation(orgRef:"x",memberRole:READER) { __typename } }',
  emailSendDraft: 'mutation { emailSendDraft(connectionRef:"x",draftId:"x") }',
  exchangeReply: 'mutation { exchangeReply(connectionId:"x",messageId:"x",body:"x") }',
  exportNodeToGoogleDoc: 'mutation { exportNodeToGoogleDoc(nodeRef:"x",connectionRef:"x") { __typename } }',
  importNode: 'mutation { importNode(input:{memoryRef:"x",loc:"x",content:"<p>x</p>"}) { __typename } }',
  inviteUser: 'mutation { inviteUser { __typename } }',
  pushMemoryToGit: 'mutation { pushMemoryToGit(ref:"x") }',
  testAiServiceConfig: 'mutation { testAiServiceConfig(ref:"x") { __typename } }',
  testExchangeConnection: 'mutation { testExchangeConnection(id:"x") }',
};
const MAILBOX_ROWS = ['emailCategorizeMessage', 'emailDeleteMessage', 'emailFlagMessage', 'emailMarkRead', 'emailSaveDraft', 'emailUpdateDraft', 'exchangeMoveMessage'];

describe('#9612 the table (conditions 1 to 3)', () => {
  const rows = (status: string, cls: string) => [...RATE_CLASS_TABLE].filter(([, r]) => r.status === status && r.fieldClass === cls).map(([k]) => k).sort();
  it('the table charges exactly these fifteen as OUTBOUND, each count-only', () => {
    expect(rows('charged', 'OUTBOUND')).toEqual(Object.keys(CHARGED_CALLS).map((n) => `Mutation.${n}`).sort());
    for (const n of Object.keys(CHARGED_CALLS)) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`)).toEqual({ status: 'charged', fieldClass: 'OUTBOUND', countOnly: true });
  });
  it('sendContactMessage is charged elsewhere, by its own limit: no class counts it here (condition 1)', () => {
    expect(RATE_CLASS_TABLE.get('Mutation.sendContactMessage')).toEqual({ status: 'elsewhere', fieldClass: null });
  });
  it('the seven mailbox rows are charged as WRITES, not OUTBOUND (condition 2, built by #9614)', () => {
    for (const n of MAILBOX_ROWS) expect(RATE_CLASS_TABLE.get(`Mutation.${n}`), n).toEqual({ status: 'charged', fieldClass: 'WRITES', countOnly: true });
  });
});

describe('#9612 every charged field adds one to the OUTBOUND count (acceptance 1)', () => {
  it.each(Object.entries(CHARGED_CALLS))('%s', async (_name, query) => {
    await post(query);
    expect(await used('principal')).toBe(1);
    expect(await used('ip')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('a mailbox row of #9614 is not counted: the lookup does no database work', async () => {
    const out = await post('mutation { emailMarkRead(connectionRef:"x",messageId:"x") }');
    expect(out.errors?.[0]?.extensions?.code, 'the call must pass GraphQL validation to prove anything').not.toBe('GRAPHQL_VALIDATION_FAILED');
    expect(await db.rateLimitBucket.count({ where: { fieldClass: { startsWith: 'OUTBOUND' } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 a call refused before it would send is counted, and sends nothing (acceptance 3)', () => {
  it('an unknown connection is refused by the resolver, and the call is counted once', async () => {
    const out = await post(CHARGED_CALLS.createSlackConnection!);
    expect(out.errors?.length).toBeGreaterThan(0);
    expect(out.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await db.slackConnection.count()).toBe(0);
    expect(await used('principal')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 what is counted: per key; and a caller with no access (acceptance 3)', () => {
  it('a person with no access to the target: refused by the resolver as before, counted once, nothing written', async () => {
    const other = await db.user.create({ data: { githubId: 961300 + Math.floor(Math.random() * 90000), githubUsername: 'rate-class-9612-b', roles: [] } });
    const otherToken = await signJwt({ sub: other.id, githubId: other.githubId!, githubUsername: other.githubUsername!, roles: [] });
    const r = await fetch(`${base}/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${otherToken}` }, body: JSON.stringify({ query: CHARGED_CALLS.importNode }) });
    const out = (await r.json()) as { errors?: Array<{ extensions?: Record<string, unknown> }> };
    expect(out.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(out.errors?.[0]?.extensions?.code).not.toBe('GRAPHQL_VALIDATION_FAILED');
    expect(await db.node.count()).toBe(0);
    expect(await used('principal')).toBe(1);
    const principals = (await db.rateLimitBucket.findMany({ where: { fieldClass: `OUTBOUND${COUNT_ONLY_SUFFIX}`, dimension: 'principal' } })).map((r) => r.subject);
    expect(principals).toHaveLength(1);
    expect(await db.rateLimitBucket.count({ where: { fieldClass: `OUTBOUND${COUNT_ONLY_SUFFIX}`, dimension: 'principal', subject: { not: principals[0]! } } })).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 a call made with a key is counted in the key dimension (the real row, through the real wrapper; the entrance supplying the key is #9611\'s pin)', () => {
  it('a call made with a key is counted in the key dimension too (the real row, through the real wrapper)', async () => {
    const wrapped = withRootFieldClassCharge({ Mutation: { pushMemoryToGit: async () => true } }).Mutation.pushMemoryToGit as (...a: unknown[]) => Promise<unknown>;
    await wrapped({}, {}, { db, userId, roles: ['ADMIN'], apiKeyId: 'k9612' }, {});
    expect(await used('key')).toBe(1);
    expect(await used('principal')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 a call refused for bad input is counted, and sends and writes nothing (acceptance 3)', () => {
  it('importNode with no target: refused by the resolver as bad input, counted once, no node', async () => {
    const out = await post('mutation { importNode(input:{content:"<p>x</p>"}) { __typename } }');
    expect(out.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(out.errors?.[0]?.message).toMatch(/importNode/);
    expect(await db.node.count()).toBe(0);
    expect(await used('principal')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 testAiServiceConfig keeps its own limit (acceptance 2)', () => {
  const created: { org?: string; cfg?: string } = {};
  afterEach(async () => {
    resetAiConfigTestLimiter();
    if (created.cfg) await db.aiServiceConfig.deleteMany({ where: { id: created.cfg } });
    if (created.org) await db.organization.deleteMany({ where: { id: created.org } });
    created.cfg = undefined;
    created.org = undefined;
  });
  /** The limiter's key is `<caller>:<config>` (testAiServiceConfig.ts, `admitTest`); the refusal text below fails the test if that changes. */
  const ownKey = (cfgId: string) => `${userId}:${cfgId}`;
  it('ENFORCING on the class, over its own allowance: the call is refused by its own limit, and the class counts it without refusing it', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OUTBOUND' }, data: { principalLimit: 1, ipLimit: 1, enforcementMode: 'ENFORCING' } });
    const org = await db.organization.create({ data: { id: generateId(), name: 'o9612c', urn: `o9612c-${generateId().slice(-6)}` } });
    created.org = org.id;
    const cfg = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'c9612', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), organizationId: org.id } });
    created.cfg = cfg.id;
    for (let i = 0; i < AI_CONFIG_TEST_LIMIT; i += 1) admitTest(ownKey(cfg.id), Date.now());
    const first = await post(`mutation { testAiServiceConfig(ref:"${cfg.id}") { __typename } }`);
    const second = await post(`mutation { testAiServiceConfig(ref:"${cfg.id}") { __typename } }`);
    for (const out of [first, second]) {
      expect(out.errors?.[0]?.message).toMatch(/Too many tests of this config/);
      expect(out.errors?.[0]?.extensions).toMatchObject({ code: 'RATE_LIMITED' });
      expect(out.errors?.[0]?.extensions?.fieldClass).toBeUndefined();
    }
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

describe('#9612 LOG_ONLY, and the count-only counter (acceptance 4, amendments of #9611)', () => {
  it('over the limit: the answer is the one it had, and the call is still counted', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OUTBOUND' }, data: { principalLimit: 1, ipLimit: 1, enforcementMode: 'LOG_ONLY' } });
    const first = await post(CHARGED_CALLS.pushMemoryToGit!);
    const second = await post(CHARGED_CALLS.pushMemoryToGit!);
    expect(JSON.stringify(second.errors?.map((e) => e.message))).toBe(JSON.stringify(first.errors?.map((e) => e.message)));
    expect(second.errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('principal')).toBe(2);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('ENFORCING, over the limit: still the answer it had; and an older OUTBOUND call by the same person is still served', async () => {
    await db.rateLimitPolicy.update({ where: { fieldClass: 'OUTBOUND' }, data: { principalLimit: 2, ipLimit: 2, enforcementMode: 'ENFORCING' } });
    for (let i = 0; i < 4; i += 1) expect((await post(CHARGED_CALLS.pushMemoryToGit!)).errors?.[0]?.extensions?.code).not.toBe('RATE_LIMITED');
    expect(await used('principal')).toBe(4);
    await expect(admitRate(db, 'OUTBOUND', { principal: `USER:${userId}`, ip: '203.0.113.7', internal: false })).resolves.toMatchObject({ admitted: true });
    expect(await used('principal', 'OUTBOUND')).toBe(1);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});

/** The policy store cannot be read: every admission transaction fails like a lost connection (the other transactions are left alone). */
function policyStoreDown() {
  const real = db.$transaction.bind(db) as (...a: unknown[]) => unknown;
  vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
    if (typeof args[0] === 'function' && String(args[0]).includes('admitRateInTx')) return Promise.reject(Object.assign(new Error('connection lost'), { code: 'P1001' }));
    return real(...args);
  }) as never);
}

describe('#9612 an unreadable limit store refuses every charged field, even LOG_ONLY (acceptance 5), and nothing is sent', () => {
  beforeEach(async () => { await db.rateLimitPolicy.update({ where: { fieldClass: 'OUTBOUND' }, data: { enforcementMode: 'LOG_ONLY' } }); });
  it.each(Object.entries(CHARGED_CALLS))('%s: RATE_LIMITED, fieldClass OUTBOUND', async (_name, query) => {
    policyStoreDown();
    const out = await post(query);
    expect(out.errors?.[0]?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'OUTBOUND' });
  }, RATE_WINDOW_TEST_TIMEOUT_MS);

  it('createUserInvitation: the resolver did not run, no invitation was written', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'o9612', urn: `o9612-${generateId().slice(-6)}` } });
    policyStoreDown();
    const out = await post(`mutation { createUserInvitation(orgRef:"${org.id}",memberRole:READER) { __typename } }`);
    expect(out.errors?.[0]?.extensions?.code).toBe('RATE_LIMITED');
    expect(await db.userInvitation.count()).toBe(0);
  }, RATE_WINDOW_TEST_TIMEOUT_MS);
});
