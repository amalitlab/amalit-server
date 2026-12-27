/**
 * #6406 (cor:acl:140:02 "The described act", :03, :05, :07; ruling 0183): a described grant over real HTTP, from the request to the use.
 * A person who manages the App asks for it (`createGrant`), asks for the signature, reads the sentence and signs on the grant signing
 * ceremony with a software passkey, and the worker records its use (`recordGrantUse`). Then what must NOT happen: a signer who does not
 * manage the App, words that changed after the request, and a described grant opening any act the server enforces. The rules one by one
 * are in ../lib/grants/describedAct6406.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { createServerOnCleanDb } from '../../../composition/test/startServerFixture.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { runAsActor } from '../../../shared/lib/requestActor.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../auth/middleware/auth.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { insertSoftPasskey, softPasskey, type SoftPasskey } from '../../auth/test/softPasskey.js';
import { getAccessibleMemoryIds } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../core/mcp/access-control.js';
import { APP_SLUG, DB_NOW, dropTestActions, insertGrantUnguarded, raw } from '../test/grantFixtures3668.js';
import { seedTriggerWorld, triggerGrant, workerOf, type TriggerWorld } from '../test/triggerGrantFixtures3483.js';
import { appRunMutations } from './graphql/schema/resolvers.appRun.js';

/** #8368: the page's own `held` helper, taken from the served script and run, so the test reads the text the signer sees. */
function heldOf(js: string): (h: { kind: string; id: string; name: string | null }) => string {
  const m = /const held=(\(h\)=>[^;]+);/.exec(js);
  if (!m) throw new Error('the served script has no held helper');
  return new Function(`return ${m[1]};`)() as (h: { kind: string; id: string; name: string | null }) => string;
}

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const ORIGIN = 'https://sign.example.test';
const RP = 'example.test';
const M = resolvers.Mutation as any;
const savedEnv = { enc: process.env.AMALIT_ENCRYPTION_KEY, root: process.env.SECRET_ROOT_KEY };

let server: Server | undefined;
let base: string;
let w: TriggerWorld;
/** manager: org ADMIN, drives the worker (w.userId). member: org CONTRIBUTOR, manages nothing. */
let manager: { id: string; apiKey: string; passkey: SoftPasskey };
let member: { id: string; apiKey: string; passkey: SoftPasskey };

async function signIn(userId: string) {
  const apiKey = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(apiKey), keyPreview: apiKey.slice(-4) } });
  const passkey = softPasskey();
  await insertSoftPasskey(db, userId, passkey);
  return { id: userId, apiKey, passkey };
}

beforeEach(async () => {
  process.env.AMALIT_ENCRYPTION_KEY = '11'.repeat(32);
  process.env.SECRET_ROOT_KEY = '22'.repeat(32);
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  vi.stubEnv('PASSKEY_RP_ID', RP);
  vi.stubEnv('SIGNING_CEREMONY_ORIGINS', ORIGIN);
  vi.stubEnv('WORKER_TRIGGER_GRANT_ENFORCED', 'true');
  server = httpServer(await createServerOnCleanDb());
  w = await seedTriggerWorld();
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: w.userId } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: w.user2Id, role: 'CONTRIBUTOR' } });
  manager = await signIn(w.userId);
  member = await signIn(w.user2Id);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((e) => (e ? reject(e) : resolve())));
  server = undefined;
  vi.unstubAllEnvs();
  for (const [k, v] of [['AMALIT_ENCRYPTION_KEY', savedEnv.enc], ['SECRET_ROOT_KEY', savedEnv.root]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

async function gql(apiKey: string, session: string | null, query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}
const codeOf = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;

const WORDS = 'Read the Sentry logs of the project hadron-server.\nOnly errors \u2014 never the caf\u00e9 "users" table.';
const QUOTED = '"Read the Sentry logs of the project hadron-server.\\nOnly errors \u2014 never the caf\u00e9 \\"users\\" table."';
const REASON = 'The errors after the last deploy';

async function ask(act: string, over: Record<string, unknown> = {}): Promise<any> {
  return gql(manager.apiKey, null, 'mutation($i:CreateGrantInput!){createGrant(input:$i){id action values state allows}}', {
    i: { appRef: w.appId, action: 'act.described', values: { act }, holderKind: 'WORKER', holderRef: w.workerId, maxUses: 1, reason: REASON, ...over },
  });
}
async function created(act: string, over: Record<string, unknown> = {}): Promise<string> {
  const r = await ask(act, over);
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  expect(r.data.createGrant).toMatchObject({ action: 'act.described', values: { act }, state: 'PENDING', allows: false });
  return r.data.createGrant.id;
}
async function requested(grantId: string): Promise<string> {
  const r = await gql(manager.apiKey, null, 'mutation($g:ID!){requestGrantSignature(grantRef:$g){id}}', { g: grantId });
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return r.data.requestGrantSignature.id;
}

// The real ceremony, as the signing page drives it (grantSigningCeremony3649.test.ts has the ceremony's own pins).
const post = (id: string, path: string, body: unknown, cookie?: string, page = 'grant-signing') => fetch(`${base}/${page}/${id}/${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
});
function assertion(ceremonyId: string, challenge: string, key: SoftPasskey, counter: number) {
  const a = key.assert({ payload: Buffer.alloc(0), rawChallenge: Buffer.from(challenge, 'base64url'), origin: ORIGIN, rpId: RP, counter });
  return {
    ceremonyId, credentialId: key.credentialId.toString('base64url'), authenticatorData: a.authenticatorData.toString('base64url'),
    clientDataJson: a.clientDataJson.toString('base64url'), signature: a.signature.toString('base64url'),
  };
}
let counter = 0;
/** The proof: what this person is shown, and (when they may sign) how to complete it. */
async function open(requestId: string, who: { passkey: SoftPasskey }) {
  const c = await post(requestId, 'proof/challenge', {});
  const pre = (c.headers.get('set-cookie') ?? '').split(';')[0];
  const minted = await c.json() as { ceremonyId: string; challenge: string };
  const r = await post(requestId, 'proof', assertion(minted.ceremonyId, minted.challenge, who.passkey, ++counter), pre);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0] || pre;
  const json = await r.json() as any;
  // Read back at once, as the page does, so a later refusal is the completion's own.
  const s = json.canSign ? await (await post(requestId, 'challenge', {}, cookie)).json() as { ceremonyId: string; challenge: string } : null;
  return {
    status: r.status, json,
    complete: async () => {
      if (!s) throw new Error('this page offered no signing');
      const done = await post(requestId, 'complete', assertion(s.ceremonyId, s.challenge, who.passkey, ++counter), cookie);
      return { status: done.status, json: await done.json() as any };
    },
  };
}
/** A described grant, asked for, signed through the ceremony, and active. */
async function signed(act: string, over: Record<string, unknown> = {}): Promise<string> {
  const g = await created(act, over);
  const page = await open(await requested(g), manager);
  expect(page.json, JSON.stringify(page.json)).toMatchObject({ outcome: 'open', canSign: true });
  expect((await page.complete()).status).toBe(200);
  expect(await activatedAt(g)).not.toBeNull();
  return g;
}
const activatedAt = async (id: string) => (await db.grant.findUniqueOrThrow({ where: { id } })).activatedAt;
const useCount = async (id: string) => (await db.grant.findUniqueOrThrow({ where: { id } })).useCount;
const record = (g: string, act: string, session = w.sessionId, detail = 'reading the unhandled errors since 16:20') =>
  gql(manager.apiKey, session, 'mutation($g:ID!,$v:JSON!,$d:String!){recordGrantUse(grantRef:$g,values:$v,detail:$d){grantId uses usesRemaining}}', { g, v: { act }, d: detail });

const BEFORE = () => `In hrn:app:${w.orgUrn}:${APP_SLUG}, do an act described in words. Amalit does not enforce this act. The exact words: `;

describe('acceptance 1 and 5: asked for, read, signed and used', () => {
  it('the signer reads the exact words, quoted, that it is described and not enforced, and the reason apart; the holder then records its use', async () => {
    const g = await created(WORDS);
    const page = await open(await requested(g), manager);
    expect(page.json).toMatchObject({ outcome: 'open', canSign: true });
    expect(page.json.view.summary).toBe(`${BEFORE()}${QUOTED}`);
    expect(page.json.view.requesterReason).toBe(REASON);
    expect(await activatedAt(g)).toBeNull();
    expect((await page.complete()).status).toBe(200);
    expect(await db.grant.findUniqueOrThrow({ where: { id: g } })).toMatchObject({ issuerUserId: manager.id, values: { act: WORDS } });

    expect(codeOf(await record(g, WORDS.replace('errors', 'error5')))).toBe('GRANT_NOT_COVERING');
    expect(await useCount(g)).toBe(0);
    const used = await record(g, WORDS);
    expect(used.errors, JSON.stringify(used.errors)).toBeUndefined();
    expect(used.data.recordGrantUse).toEqual({ grantId: g, uses: 1, usesRemaining: 0 });
    expect(await db.grantEvent.findMany({ where: { grantId: g, action: 'USE' }, select: { workerId: true, sessionId: true, detail: true } }))
      .toEqual([{ workerId: w.workerId, sessionId: w.sessionId, detail: 'reading the unhandled errors since 16:20' }]);
    expect(codeOf(await record(g, WORDS))).toBe('GRANT_SPENT');
  });

  it('acceptance 9: a live worker of the role agent that holds the grant records a use', async () => {
    const g = await signed(WORDS, { holderKind: 'AGENT', holderRef: w.agentId, maxUses: 2 });
    expect((await record(g, WORDS)).data.recordGrantUse).toEqual({ grantId: g, uses: 1, usesRemaining: 1 });
  });

  it('the longest words (2,000 code points, 803 of them outside the basic plane, line feeds and quotes among them) are asked for, signed, and used through both the GraphQL and the MCP door', async () => {
    const unit = '\u{1F512}\u{20000}"\\\n';
    const act = unit.repeat(399) + '\u{1F512}'.repeat(5);
    expect(Array.from(act).length).toBe(2000);
    expect(Array.from(act).filter((c) => c.codePointAt(0)! > 0xffff).length).toBe(399 * 2 + 5); // two astral characters in each of the 399 units, then the five more
    expect(act.length).toBeGreaterThan(2000);
    expect(codeOf(await ask(`${act}\u{1F512}`))).toBe('GRANT_VALUES_INVALID');

    const g = await signed(act, { maxUses: 2 });
    const page = await db.grant.findUniqueOrThrow({ where: { id: g } });
    expect(page.values).toEqual({ act });
    expect(codeOf(await record(g, act.slice(0, -2)))).toBe('GRANT_NOT_COVERING');
    const used = await record(g, act);
    expect(used.errors, JSON.stringify(used.errors)).toBeUndefined();
    expect(used.data.recordGrantUse).toEqual({ grantId: g, uses: 1, usesRemaining: 1 });

    const mcp = createTestableMcpServer({ userId: manager.id, appId: w.appId, roles: ['READER'], clientId: `user:${manager.id}` } as AuthContext, {
      sessionId: `ss-${generateId()}`, cachedAppResolution: { kind: 'multi-app' },
    });
    const viaMcp = await mcp.callTool('amalit_record_grant_use', { session: w.sessionId, grant: g, values: { act }, detail: 'the second use' });
    expect((viaMcp as { isError?: boolean }).isError, viaMcp.content[0].text).toBeUndefined();
    expect(JSON.parse(viaMcp.content[0].text)).toMatchObject({ grantId: g, uses: 2, usesRemaining: 0 });
  });

  it('signed with others in one selection: the same quoted sentence is read, and the holder can use it', async () => {
    const PAGE = 'grant-selection-signing';
    const g = await created(WORDS);
    const other = await created('Restart the staging mail relay.');
    const r = await gql(manager.apiKey, null, 'mutation($g:[ID!]!){requestGrantSelectionSignature(grantRefs:$g){id}}', { g: [g, other] });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    const id = r.data.requestGrantSelectionSignature.id;
    const c = await post(id, 'proof/challenge', {}, undefined, PAGE);
    const pre = (c.headers.get('set-cookie') ?? '').split(';')[0];
    const minted = await c.json() as { ceremonyId: string; challenge: string };
    const proof = await post(id, 'proof', assertion(minted.ceremonyId, minted.challenge, manager.passkey, ++counter), pre, PAGE);
    const cookie = (proof.headers.get('set-cookie') ?? '').split(';')[0] || pre;
    const shown = await proof.json() as any;
    expect(shown, JSON.stringify(shown)).toMatchObject({ outcome: 'open', canSign: true });
    // #8368: every item names its holder by id, the value the signature binds, beside its changeable name
    expect(shown.view.items.map((i: { holder: unknown }) => i.holder)).toEqual([0, 1].map(() => ({ kind: 'worker', id: w.workerId, name: expect.any(String) })));
    const js = await (await fetch(`${base}/${PAGE}/ceremony.js`)).text();
    expect(js).toContain("row(dl,'Held by',held(it.holder));");
    expect(heldOf(js)({ kind: 'agent', id: 'a-1', name: null })).toBe('(unnamed) (agent, id a-1)');
    expect(shown.view.items.map((i: { summary: string }) => i.summary).sort()).toEqual([`${BEFORE()}${QUOTED}`, `${BEFORE()}"Restart the staging mail relay."`].sort());
    const s = await (await post(id, 'challenge', { grantIds: shown.offered }, cookie, PAGE)).json() as { ceremonyId: string; challenge: string };
    const done = await post(id, 'complete', { ...assertion(s.ceremonyId, s.challenge, manager.passkey, ++counter), grantIds: shown.offered }, cookie, PAGE);
    expect(done.status).toBe(200);
    expect(await activatedAt(g)).not.toBeNull();
    expect((await record(g, WORDS)).data.recordGrantUse).toEqual({ grantId: g, uses: 1, usesRemaining: 0 });
  });

  it('both signing pages keep the words\' own spacing: the sentence is an element of its class, whose white space is preserved', async () => {
    for (const path of ['grant-signing', 'grant-selection-signing']) {
      const js = await fetch(`${base}/${path}/ceremony.js`);
      expect(js.status, path).toBe(200);
      const script = await js.text();
      expect(script, path).toMatch(/el\('p',[^\n]*summary[^\n]*,'terms'\)/);
      expect(script, `${path}: el() gives the element its text and its class`).toContain('if(text!==undefined)e.textContent=text;if(cls)e.className=cls;');
      expect(await (await fetch(`${base}/${path}/${'a'.repeat(22)}`)).text(), path).toMatch(/\.terms\{[^}]*white-space:pre-wrap[^}]*\}/);
    }
  });
});

describe('acceptance 2: refused at the door', () => {
  it('no limit at all, blank or star-only words, and a person or the App as holder: each code, and nothing stored', async () => {
    const over = { maxUses: null };
    const noLimit = await ask(WORDS, over);
    expect(codeOf(noLimit)).toBe('GRANT_TERMS_INVALID');
    expect(noLimit.errors[0].message).toBe('A grant for a described act must state an end date or a number of uses.');
    for (const act of ['', '  ', '*', 'x'.repeat(2001)]) expect(codeOf(await ask(act)), act.slice(0, 5)).toBe('GRANT_VALUES_INVALID');
    for (const holder of [{ holderKind: 'USER', holderRef: member.id }, { holderKind: 'APP', holderRef: w.appId }]) expect(codeOf(await ask(WORDS, holder))).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await db.grant.count({ where: { action: 'act.described' } })).toBe(0);
  });

  it('a signer who does not manage the App is shown nothing and signs nothing', async () => {
    const g = await created(WORDS);
    const page = await open(await requested(g), member);
    expect(page.json).toEqual({ error: 'forbidden' });
    expect(await activatedAt(g)).toBeNull();
  });
});

describe('acceptance 3: one character of the words changed after the request leaves the grant pending', () => {
  const CHANGED = WORDS.replace('hadron-server', 'hadron-serveR');
  const change = (g: string, triggersOff: string[]) => db.$transaction(async (tx) => {
    for (const t of triggersOff) await tx.$executeRawUnsafe(`ALTER TABLE grants DISABLE TRIGGER ${t}`);
    await tx.$executeRawUnsafe('UPDATE grants SET action_values = $2::jsonb WHERE id = $1', g, JSON.stringify({ act: CHANGED }));
    for (const t of triggersOff) await tx.$executeRawUnsafe(`ALTER TABLE grants ENABLE TRIGGER ${t}`);
  });

  it('the database refuses the change itself', async () => {
    const g = await created(WORDS);
    await expect(change(g, [])).rejects.toThrow(/append-only/);
  });

  // With the guard off, two layers are left, each pinned alone: the trigger that ends open requests, and the hash the signature covers.
  it.each([['the open request ends', ['grants_guard']], ['the terms hash no longer matches', ['grants_guard', 'grant_signing_stale']]])(
    'changed behind the guard, %s: neither the page already open nor a new one can sign it', async (_n, off) => {
      const g = await created(WORDS);
      const req = await requested(g);
      const page = await open(req, manager);
      expect(page.json.canSign).toBe(true);
      await change(g, off);
      expect((await page.complete()).status).not.toBe(200);
      expect((await open(req, manager)).json).toMatchObject({ outcome: 'ended', state: 'STALE' });
      expect(await activatedAt(g)).toBeNull();
      expect(await db.grantSignature.count({ where: { grantId: g } })).toBe(0);
      expect(codeOf(await record(g, CHANGED))).toBe('GRANT_PENDING');
    });
});

describe('acceptance 4 (ruling 0183): the words unlock nothing the server enforces', () => {
  /** The refusal as the caller sees it. */
  const refusalOf = async (p: Promise<unknown>) => {
    const e = await p.then(() => null, (x: { message: string; extensions?: unknown }) => x);
    expect(e, 'expected a refusal').not.toBeNull();
    return { message: e!.message, extensions: e!.extensions };
  };
  const asWorker = <T>(fn: (ctx: any) => Promise<T>) => runAsActor({ workerId: w.workerId, agentId: w.agentId }, () => fn({ ...w.workerCtx, sessionId: w.sessionId }));
  /** Held by the worker AND by its role agent, so neither holder kind opens the door. */
  const bothHolders = async (act: string) => [await signed(act, { maxUses: 5 }), await signed(act, { maxUses: 5, holderKind: 'AGENT', holderRef: w.agentId })];

  it('schedule.create: the same refusal as with no grant; a schedule.create grant opens it', async () => {
    const createSchedule = () => asWorker((ctx) => (appRunMutations as any).createAgentSchedule({}, { input: {
      appRef: w.appId, agentRef: w.agentId, name: 'Daily', cron: '0 6 * * *', entryNodeUrn: w.entryNodeUrn, runAsSelf: true,
    } }, ctx));
    const none = await refusalOf(createSchedule());
    expect(none.extensions).toEqual({ code: 'TRIGGER_GRANT_REQUIRED' });
    const gs = await bothHolders(`schedule.create: create a schedule in this App that starts at the entry node ${w.entryNodeId}`);
    expect(await refusalOf(createSchedule())).toEqual(none);
    for (const g of gs) expect(await useCount(g)).toBe(0);
    expect(await db.agentSchedule.count()).toBe(0);
    await triggerGrant(w);
    await createSchedule();
    expect(await db.agentSchedule.count()).toBe(1);
  });

  it('secret.reveal: the same refusal as with no grant, for a read client another worker holds; its own signed client opens it', async () => {
    const ctx = { db, userId: manager.id, roles: [] } as unknown as Context;
    const secret = await M.createSecret({}, { ownerType: 'app', ownerRef: w.appId, name: 'tok', kind: 'generic', value: 'hunter2' }, ctx);
    const client = await M.issueSecretReadClient({}, { input: {
      secretRef: secret.id, holderKind: 'WORKER', holderRef: await workerOf(w), autoDelete: false, maxReads: 3, reason: 'theirs',
    } }, ctx);
    const reveal = () => asWorker((c) => M.revealSecret({}, { clientId: client.clientId }, c));
    const none = await refusalOf(reveal());
    expect(none.extensions).toEqual({ code: 'SECRET_READ_CLIENT_NOT_FOUND' });
    const gs = await bothHolders(`secret.reveal: read the App secret ${secret.id} through the read client ${client.clientId}`);
    expect(await refusalOf(reveal())).toEqual(none);
    for (const g of gs) expect(await useCount(g)).toBe(0);
    const own = await M.issueSecretReadClient({}, { input: {
      secretRef: secret.id, holderKind: 'WORKER', holderRef: w.workerId, autoDelete: false, maxReads: 3, reason: 'its own',
    } }, ctx);
    expect((await (await open(await requested(own.grantId), manager)).complete()).status).toBe(200);
    expect(JSON.stringify(await asWorker((c) => M.revealSecret({}, { clientId: own.clientId }, c)))).toContain('hunter2');
  });

  it('memory.read: the App\'s run reads no more than with no grant, on both read surfaces; a memory.read grant opens it', async () => {
    const own = await db.organization.create({ data: { id: generateId(), name: 'theirs', urn: `theirs-${generateId().slice(-8)}` } });
    await db.orgMember.create({ data: { organizationId: own.id, userId: member.id, role: 'OWNER' } });
    const memory = await db.memory.create({ data: { id: generateId(), name: 'kb', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never });
    const run = { appId: w.appId, roles: [], clientId: `run:${generateId()}` } as unknown as AuthContext;
    const reach = async () => ({
      mcp: await canReadMemory(db as never, run, memory.id),
      graphql: (await getAccessibleMemoryIds({ db, ...run } as unknown as Context, memory.id)).includes(memory.id),
    });
    expect(await reach()).toEqual({ mcp: false, graphql: false });
    const gs = await bothHolders(`memory.read: read the memory ${memory.id}`);
    expect(await reach()).toEqual({ mcp: false, graphql: false });
    for (const g of gs) expect(await useCount(g)).toBe(0);
    await insertGrantUnguarded(w, {
      user_id: null, grantee_app_id: w.appId, issuer_user_id: member.id, action: 'memory.read', action_values: { memory: memory.id },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: member.id,
    });
    expect(await reach()).toEqual({ mcp: true, graphql: true });
  });

  it('app.members: the same refusal as with no grant, and no member is added; an app.members grant opens it', async () => {
    const target = await db.user.create({ data: { handle: `t-${generateId().slice(-8)}` } });
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: target.id, role: 'CONTRIBUTOR' } }); // an App owner is a member of its organization
    const add = () => asWorker((ctx) => M.ensureAppMember(null, { appRef: w.appId, userRef: target.id, role: 'owner' }, ctx));
    const members = () => db.appMember.count({ where: { appId: w.appId, userId: target.id } });
    const none = await refusalOf(add());
    expect(none.message).toMatch(/Forbidden/);
    const gs = await bothHolders(`app.members: add the person ${target.id} to this App`);
    expect(await refusalOf(add())).toEqual(none);
    for (const g of gs) expect(await useCount(g)).toBe(0);
    expect(await members()).toBe(0);
    await insertGrantUnguarded(w, {
      user_id: null, worker_id: w.workerId, action: 'app.members', action_values: {}, max_uses: null,
      activated_at: raw(DB_NOW), verification_kind: 'passkey', verified_by: manager.id, issuer_user_id: manager.id,
    });
    await add();
    expect(await members()).toBe(1);
  });
});
