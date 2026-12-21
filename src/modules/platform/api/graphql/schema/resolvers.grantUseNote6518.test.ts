/**
 * #6518 (hrn:node:hadronmemory.com:specs:cor:acl:140:03, "The Note On A Recorded Use"; QHA, QHB, QHL, QHM answer A): reading the
 * notes on a grant's recorded uses (`Grant.uses`) and blanking one (`blankGrantUseNote`), over real GraphQL POSTs. Readers are the
 * grant's holder and whoever manages the App and may read its content (cor:acl:140:05; a note is content, #1734, cor:dmo:050:12); only
 * such a manager blanks, and every other caller gets the one GRANT_NOT_MANAGER answer an unknown event gets. The database half (the one UPDATE admitted) is
 * src/modules/platform/lib/grants/grantEventBlank6518.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../../auth/middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { DB_NOW, dropTestActions, insertEvent, insertGrantUnguarded, raw, seedWorld, type World } from '../../../lib/grants/grantFixtures3668.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { grantManageMutations } from './resolvers.grantManage.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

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
/** manager: org ADMIN (user2). member: contributor (user1, drives the worker whose role agent is w.agentId). */
let managerId: string; let memberId: string; let outsiderId: string;
let managerKey: string; let memberKey: string; let outsiderKey: string;
let workerSession: string;

async function keyFor(userId: string): Promise<string> {
  const k = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId, oauthScopes: [], keyHash: hashUserApiKey(k), keyPreview: k.slice(-4) } });
  return k;
}
async function post(key: string, session: string | null, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}
const code = (r: any): string | undefined => r.errors?.[0]?.extensions?.code;

const USE_FIELDS = 'total items{id at workerId sessionId runId detail detailBlankedAt detailBlankedByUserId}';
const RECORD = 'mutation($g:ID!,$v:JSON!,$d:String!){recordGrantUse(grantRef:$g,values:$v,detail:$d){uses}}';
const APP_GRANTS = `query($a:String!){appGrants(appRef:$a){items{id uses{${USE_FIELDS}}}}}`;
const GRANT = `query($r:ID!){grant(ref:$r){id uses{${USE_FIELDS}}}}`;
const GRANTS = `query{grants{items{id uses{${USE_FIELDS}}}}}`;
const GRANT_PAGE = `query($r:ID!,$l:Int,$o:Int){grant(ref:$r){uses(limit:$l,offset:$o){${USE_FIELDS}}}}`;
const MY = `query{myGrants{items{id uses{${USE_FIELDS}}}}}`;
const BLANK = `mutation($e:ID!){blankGrantUseNote(eventId:$e){id uses{${USE_FIELDS}}}}`;
const REVOKE = `mutation($r:ID!){revokeGrant(ref:$r){id uses{${USE_FIELDS}}}}`;
const TERMS = { target: 'logs', 'query-shape': 'counts' };
const NOTE_1 = 'counting log lines after the 16:20 deploy';
const NOTE_2 = 'oops: the token is hdr_secret_do_not_keep';
const past = (i: string) => raw(`${DB_NOW} - interval '${i}'`);
const ahead = (i: string) => raw(`${DB_NOW} + interval '${i}'`);
/** An ACTIVE `prod.read` grant held by the seeded worker. */
const active = (over: Record<string, any> = {}) => insertGrantUnguarded(w, {
  user_id: null, worker_id: w.workerId, action: 'prod.read', action_values: TERMS,
  activated_at: past('1 minute'), starts_at: past('1 minute'), expires_at: ahead('1 hour'), max_uses: null, ...over,
});
const events = (g: string) => db.$queryRawUnsafe<any[]>('SELECT * FROM grant_events WHERE grant_id = $1 ORDER BY at, id', g);
const useCount = async (g: string) => (await db.$queryRawUnsafe<any[]>('SELECT use_count FROM grants WHERE id = $1', g))[0].use_count as number;
/** Two recorded uses through the door, the second with the leaked secret; returns the grant and the two USE event ids, oldest first. */
async function grantWithTwoUses(over: Record<string, any> = {}): Promise<{ g: string; first: string; second: string }> {
  const g = await active(over);
  for (const d of [NOTE_1, NOTE_2]) expect((await post(memberKey, workerSession, RECORD, { g, v: TERMS, d })).errors).toBeUndefined();
  const uses = (await events(g)).filter((e) => e.action === 'USE');
  return { g, first: uses[0].id, second: uses[1].id };
}

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await upsertPlatformActions(db);
  memberId = w.userId; managerId = w.user2Id;
  outsiderId = (await db.user.create({ data: { handle: `out-${generateId().slice(0, 6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: memberId, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: w.orgId, userId: managerId, role: 'ADMIN' } });
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
  await db.worker.update({ where: { id: w.workerId }, data: { heldByUserId: memberId } });
  workerSession = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: memberId, workerId: w.workerId, agentId: w.agentId } })).id;
  [managerKey, memberKey, outsiderKey] = await Promise.all([keyFor(managerId), keyFor(memberId), keyFor(outsiderId)]);
});

describe('#6518 part 1: Grant.uses, read by whoever may read the grant', () => {
  it('R1: the manager and the holder worker read the same notes, newest first, USE events only; only the manager sees who blanked', async () => {
    const { g, first, second } = await grantWithTwoUses();
    await insertEvent(w, g, { action: 'REVOKE', actor_user_id: managerId }); // not a use: never listed
    expect((await post(managerKey, null, BLANK, { e: second })).errors).toBeUndefined();

    const asManager = (await post(managerKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items.find((i: any) => i.id === g).uses;
    const asWorker = (await post(memberKey, workerSession, GRANT, { r: g })).data.grant.uses;
    for (const page of [asManager, asWorker]) {
      expect(page.total).toBe(2);
      expect(page.items.map((i: any) => i.id)).toEqual([second, first]);
      expect(page.items[0]).toMatchObject({ detail: null, workerId: w.workerId, sessionId: workerSession, runId: null });
      expect(page.items[0].detailBlankedAt).toBeTruthy();
      expect(page.items[1]).toMatchObject({ detail: NOTE_1, detailBlankedAt: null, detailBlankedByUserId: null });
    }
    expect(asManager.items[0].detailBlankedByUserId).toBe(managerId);
    expect(asWorker.items[0].detailBlankedByUserId).toBeNull();
  });

  it('R2: a person who holds the grant reads its notes through myGrants', async () => {
    const g = await active({ worker_id: null, user_id: memberId, action_values: TERMS });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_1 });
    const mine = (await post(memberKey, null, MY)).data.myGrants.items.find((i: any) => i.id === g);
    expect(mine.uses).toMatchObject({ total: 1, items: [{ detail: NOTE_1, detailBlankedByUserId: null }] });
  });

  it('R3: an issuer who does not manage the App is handed the grant by revokeGrant, but not its notes', async () => {
    const { g } = await grantWithTwoUses({ issuer_user_id: memberId });
    const r = await post(memberKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    // By design: a non-reader's page is the empty page, total 0, the same as a grant with no uses.
    expect(r.data.revokeGrant.uses).toEqual({ total: 0, items: [] });
    expect(JSON.stringify(r)).not.toContain(NOTE_1);
  });

  it('R4: a caller who cannot read the grant gets today\'s answer: no grant, no page', async () => {
    const { g } = await grantWithTwoUses();
    expect((await post(outsiderKey, null, GRANT, { r: g })).data.grant).toBeNull();
    expect((await post(outsiderKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items).toEqual([]);
    expect((await post(memberKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items).toEqual([]);
  });

  it('R5: paged: limit and offset over the uses, with the total', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const p1 = (await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 1, o: 0 })).data.grant.uses;
    const p2 = (await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 1, o: 1 })).data.grant.uses;
    expect([p1.total, p2.total]).toEqual([2, 2]);
    expect([p1.items[0].id, p2.items[0].id]).toEqual([second, first]);
  });

  it('R6: a negative offset reads from the start, not an error', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const r = await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 5, o: -3 });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.grant.uses.items.map((i: any) => i.id)).toEqual([second, first]);
  });
});

describe('#6518 parts 2 and 3: blankGrantUseNote', () => {
  it('M1: a manager blanks one note: the text is gone from the row and every read; the event, its time and the count stay; who and when are stored', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const before = (await events(g)).find((e) => e.id === second);
    const r = await post(managerKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.blankGrantUseNote.id).toBe(g);
    expect(JSON.stringify(r)).not.toContain(NOTE_2);
    const after = (await events(g)).find((e) => e.id === second);
    expect(after.detail).toBeNull();
    expect(after.detail_blanked_by_user_id).toBe(managerId);
    expect(Math.abs(new Date(after.detail_blanked_at).getTime() - Date.now())).toBeLessThan(60_000);
    for (const k of ['at', 'action', 'actor_user_id', 'worker_id', 'session_id', 'run_id']) expect(after[k], k).toEqual(before[k]);
    expect((await events(g)).find((e) => e.id === first).detail).toBe(NOTE_1);
    expect(await useCount(g)).toBe(2);
  });

  it('M2: one answer, nothing written, for every caller who may not blank and for an event that is unknown, not a use, or another App\'s', async () => {
    const { g, second } = await grantWithTwoUses();
    const create = await insertEvent(w, g, { action: 'CREATE', actor_user_id: managerId });
    // Another Org's App, which the manager here does not manage; its grant is held by the outsider.
    const tag = generateId().slice(-8);
    const otherOrg = await db.organization.create({ data: { name: `o-${tag}`, urn: `o-${tag}.test` } });
    const otherApp = await db.app.create({ data: { organizationId: otherOrg.id, name: 'o-app', urn: `${otherOrg.urn}:o-app` } });
    const other = { ...w, appId: otherApp.id, orgId: otherOrg.id, orgUrn: otherOrg.urn };
    const og = await insertGrantUnguarded(other, { user_id: outsiderId, activated_at: past('1 minute') });
    const otherUse = await insertEvent(other, og, { action: 'USE', detail: NOTE_1 });
    // The manager driving a worker session is a worker, not the person acting as themselves.
    const managerWorker = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: managerId, workerId: w.workerId, agentId: w.agentId } })).id;
    const answers = new Set<string>();
    for (const [e, key, sess] of [
      [second, memberKey, null], [second, memberKey, workerSession], [second, outsiderKey, null], [second, managerKey, managerWorker],
      [generateId(), managerKey, null], [create, managerKey, null], [otherUse, managerKey, null],
    ] as Array<[string, string, string | null]>) {
      const r = await post(key, sess, BLANK, { e });
      answers.add(`${code(r)}|${r.errors?.[0]?.message}`);
    }
    expect([...answers]).toHaveLength(1);
    expect([...answers][0]).toMatch(/^GRANT_NOT_MANAGER\|/);
    expect((await events(g)).find((e) => e.id === second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null, detail_blanked_by_user_id: null });
    expect((await db.$queryRawUnsafe<any[]>('SELECT detail FROM grant_events WHERE id = $1', otherUse))[0].detail).toBe(NOTE_1);
  });

  it('M3: a use that never had a note is refused GRANT_USE_HAS_NO_NOTE for the manager, and nothing is written', async () => {
    const g = await active();
    const bare = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId });
    const r = await post(managerKey, null, BLANK, { e: bare });
    expect(code(r)).toBe('GRANT_USE_HAS_NO_NOTE');
    expect((await events(g))[0]).toMatchObject({ detail: null, detail_blanked_at: null, detail_blanked_by_user_id: null });
  });

  it('M4: a second blanking changes nothing: the first stands, with no second stamp', async () => {
    const { g, second } = await grantWithTwoUses();
    await post(managerKey, null, BLANK, { e: second });
    const once = (await events(g)).find((e) => e.id === second);
    const again = await post(managerKey, null, BLANK, { e: second });
    expect(again.errors).toBeUndefined();
    expect((await events(g)).find((e) => e.id === second)).toEqual(once);
  });

  it('M5: two racing blankings record one', async () => {
    const { g, second } = await grantWithTwoUses();
    const [a, b] = await Promise.all([post(managerKey, null, BLANK, { e: second }), post(managerKey, null, BLANK, { e: second })]);
    expect([a.errors, b.errors]).toEqual([undefined, undefined]);
    const at = (r: any) => r.data.blankGrantUseNote.uses.items.find((i: any) => i.id === second).detailBlankedAt;
    expect(at(a)).toBe(at(b));
    expect((await events(g)).find((e) => e.id === second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
  });

  it('M8: two different managers racing on one note: both succeed and read the one stamp (the event row lock orders them)', async () => {
    const second = (await db.user.create({ data: { handle: `m2-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: second, role: 'ADMIN' } });
    const secondKey = await keyFor(second);
    // Ten rounds: without the lock the loser's UPDATE meets a row already blanked, which the append-only trigger refuses.
    for (let round = 0; round < 10; round++) {
      const g = await active();
      const use = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId, detail: NOTE_2 });
      const [a, b] = await Promise.all([post(managerKey, null, BLANK, { e: use }), post(secondKey, null, BLANK, { e: use })]);
      expect([a.errors, b.errors], `round ${round}: ${JSON.stringify([a.errors, b.errors])}`).toEqual([undefined, undefined]);
      const stamp = (r: any) => { const u = r.data.blankGrantUseNote.uses.items[0]; return [u.detailBlankedAt, u.detailBlankedByUserId]; };
      expect(stamp(a)).toEqual(stamp(b));
      const [row] = await events(g);
      expect(row.detail).toBeNull();
      expect([managerId, second]).toContain(row.detail_blanked_by_user_id);
      expect(stamp(a)[1]).toBe(row.detail_blanked_by_user_id);
    }
  });

  it('M9: a use without a note answers GRANT_NOT_MANAGER, never GRANT_USE_HAS_NO_NOTE, to a member, an outsider and an App key', async () => {
    const g = await active();
    const bare = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId });
    // The control: this event does answer the manager with the code the others must not learn.
    expect(code(await post(managerKey, null, BLANK, { e: bare }))).toBe('GRANT_USE_HAS_NO_NOTE');
    for (const [who, key] of [['member', memberKey], ['outsider', outsiderKey]]) {
      expect(code(await post(key, null, BLANK, { e: bare })), who).toBe('GRANT_NOT_MANAGER');
    }
    const appKey = { db, appKeyId: 'some-key', appId: w.appId, organizationId: w.orgId, roles: [] };
    await expect(grantManageMutations.blankGrantUseNote(null, { eventId: bare }, appKey as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
  });

  it('M6: an ended grant\'s note can be blanked: a leaked secret does not depend on the grant being live', async () => {
    const { g, second } = await grantWithTwoUses();
    expect((await post(managerKey, null, REVOKE, { r: g })).errors).toBeUndefined();
    expect((await post(managerKey, null, BLANK, { e: second })).errors).toBeUndefined();
    expect((await events(g)).find((e) => e.id === second).detail).toBeNull();
  });

  it('M7: a blanked use still counts against max_uses', async () => {
    const g = await active({ max_uses: 1 });
    expect((await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: NOTE_2 })).errors).toBeUndefined();
    const use = (await events(g)).find((e) => e.action === 'USE');
    expect((await post(managerKey, null, BLANK, { e: use.id })).errors).toBeUndefined();
    expect(code(await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: NOTE_1 }))).toBe('GRANT_SPENT');
    expect(await useCount(g)).toBe(1);
  });
});

describe('#6518: the refusal matrix and every read path', () => {
  it('X1: a person who holds, asked for or issued the grant, and does not manage the App, gets the one answer, and nothing is written', async () => {
    const held = await active({ worker_id: null, user_id: memberId });
    const heldUse = await insertEvent(w, held, { action: 'USE', detail: NOTE_2 });
    const { g: asked, second: askedUse } = await grantWithTwoUses({ requested_by_user_id: memberId });
    const { g: issued, second: issuedUse } = await grantWithTwoUses({ issuer_user_id: memberId });
    const answers = new Set<string>();
    for (const e of [heldUse, askedUse, issuedUse]) {
      const r = await post(memberKey, null, BLANK, { e });
      answers.add(`${code(r)}|${r.errors?.[0]?.message}`);
    }
    const unknown = await post(managerKey, null, BLANK, { e: generateId() });
    expect([...answers]).toEqual([`${code(unknown)}|${unknown.errors?.[0]?.message}`]);
    for (const g of [held, asked, issued]) expect((await events(g)).filter((e) => e.detail_blanked_at !== null)).toEqual([]);
  });

  it('X2: the manager as a headless run, as an App key, and through an impersonated session gets the one answer; the same context minus the marker blanks', async () => {
    const { g, second } = await grantWithTwoUses();
    const person = { db, userId: managerId, appId: w.appId, organizationId: w.orgId, roles: [] };
    for (const ctx of [
      { ...person, clientId: 'run:some-run' },
      // An App key IS the caller with no userId (appKeyCaller): the person gate refuses it as having no user, which is its rule here.
      { db, appKeyId: 'some-key', appId: w.appId, organizationId: w.orgId, roles: [] },
      { ...person, impersonation: { orgId: w.orgId } },
    ]) {
      await expect(grantManageMutations.blankGrantUseNote(null, { eventId: second }, ctx as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    }
    expect((await events(g)).find((e) => e.id === second).detail).toBe(NOTE_2);
    const ok = await grantManageMutations.blankGrantUseNote(null, { eventId: second }, person as never);
    expect(ok.id).toBe(g);
    expect((await events(g)).find((e) => e.id === second).detail).toBeNull();
  });

  it('X3: every read path of a grant\'s readers shows its uses (grant, grants, myGrants, appGrants, a manager\'s revoke and blank); the issuer\'s and requester\'s records do not', { timeout: 60_000 }, async () => {
    const { g } = await grantWithTwoUses();
    const total = (page: any) => page?.total;
    expect(total((await post(memberKey, workerSession, GRANT, { r: g })).data.grant.uses)).toBe(2);
    expect(total((await post(memberKey, workerSession, GRANTS)).data.grants.items.find((i: any) => i.id === g).uses)).toBe(2);
    expect(total((await post(managerKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items.find((i: any) => i.id === g).uses)).toBe(2);
    const held = await active({ worker_id: null, user_id: memberId });
    await insertEvent(w, held, { action: 'USE', detail: NOTE_1 });
    expect(total((await post(memberKey, null, MY)).data.myGrants.items.find((i: any) => i.id === held).uses)).toBe(1);
    const firstUse = (await events(g)).find((e) => e.action === 'USE').id;
    expect(total((await post(managerKey, null, BLANK, { e: firstUse })).data.blankGrantUseNote.uses)).toBe(2);
    expect(total((await post(managerKey, null, REVOKE, { r: g })).data.revokeGrant.uses)).toBe(2);
  });

  it('the issuer\'s and the requester\'s records of a grant do not show its uses', { timeout: 60_000 }, async () => {
    const { g: issued } = await grantWithTwoUses({ issuer_user_id: memberId });
    const { g: asked } = await grantWithTwoUses({ requested_by_user_id: memberId });
    for (const g of [issued, asked]) {
      const one = (await post(memberKey, null, GRANT, { r: g })).data.grant;
      expect(one?.uses ?? { total: 0, items: [] }, `grant(ref:) ${g}`).toEqual({ total: 0, items: [] });
      const listed = (await post(memberKey, null, GRANTS)).data.grants.items.find((i: any) => i.id === g);
      expect(listed?.uses ?? { total: 0, items: [] }, `grants ${g}`).toEqual({ total: 0, items: [] });
    }
  });

  it('X4: an erased blanker reads null for the manager too; a page of limit 0 and one past the end are empty with the total', async () => {
    const { g, second } = await grantWithTwoUses();
    const helper = (await db.user.create({ data: { handle: `h-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: helper, role: 'ADMIN' } });
    expect((await post(await keyFor(helper), null, BLANK, { e: second })).errors).toBeUndefined();
    await db.user.update({ where: { id: helper }, data: { deletedAt: new Date() } });
    const page = (await post(managerKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items.find((i: any) => i.id === g).uses;
    expect(page.items.find((i: any) => i.id === second)).toMatchObject({ detail: null, detailBlankedByUserId: null });
    expect(page.items.find((i: any) => i.id === second).detailBlankedAt).toBeTruthy();
    for (const [l, o] of [[0, 0], [5, 9]]) {
      expect((await post(memberKey, workerSession, GRANT_PAGE, { r: g, l, o })).data.grant.uses).toEqual({ total: 2, items: [] });
    }
  });
});

describe('#6518: an uninstalled App, as revokeGrant\'s manager arm (#4167)', () => {
  it('U1: whoever manages the App blanks a note while the App is uninstalled; a non-manager gets the one answer there', async () => {
    const { g, first, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
    const refused = await post(memberKey, null, BLANK, { e: first });
    const unknown = await post(memberKey, null, BLANK, { e: generateId() });
    expect(`${code(refused)}|${refused.errors?.[0]?.message}`).toBe(`${code(unknown)}|${unknown.errors?.[0]?.message}`);
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    const r = await post(managerKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    const rows = await events(g);
    expect(rows.find((e) => e.id === second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
    expect(rows.find((e) => e.id === first).detail).toBe(NOTE_1);
  });

  it('U2: a deleted App still answers as an unknown event, for its manager too', async () => {
    const { g, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } });
    expect(code(await post(managerKey, null, BLANK, { e: second }))).toBe('GRANT_NOT_MANAGER');
    expect((await events(g)).find((e) => e.id === second).detail).toBe(NOTE_2);
  });

  it('U3: a manager whose membership ends while the call waits gets the one answer there, never that the App is uninstalled', async () => {
    const { g, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
    // The membership is revoked after the first gate and before the transaction judges again.
    const lapsing = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction') return Reflect.get(target, prop);
        return async (...args: unknown[]) => {
          await db.orgMember.updateMany({ where: { organizationId: w.orgId, userId: managerId }, data: { deletedAt: new Date() } });
          return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });
    const ctx = { db: lapsing, userId: managerId, appId: w.appId, organizationId: w.orgId, roles: [] };
    await expect(grantManageMutations.blankGrantUseNote(null, { eventId: second }, ctx as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect((await events(g)).find((e) => e.id === second).detail).toBe(NOTE_2);
  });
});

describe('#6518: a note is content (#1734, cor:dmo:050:12), so the platform role alone neither reads nor blanks one on a person\'s App', () => {
  /**
   * The App becomes the member's own (a person's App); the outsider holds the platform ADMIN role and is a plain member of the App
   * (never its owner), so the App's participation gate admits them and only the content gate is left to refuse.
   */
  async function personsApp(): Promise<{ g: string; second: string; adminKey: string }> {
    const { g, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: memberId } });
    await db.user.update({ where: { id: outsiderId }, data: { roles: ['ADMIN'] } });
    await db.appMember.create({ data: { appId: w.appId, userId: outsiderId, role: 'guide' } });
    return { g, second, adminKey: outsiderKey };
  }

  it('C1: the platform admin lists the grant (manage) with an empty uses page, and blanking answers as an unknown event, writing nothing', async () => {
    const { g, second, adminKey } = await personsApp();
    const listed = await post(adminKey, null, APP_GRANTS, { a: w.appId });
    expect(listed.errors, JSON.stringify(listed.errors)).toBeUndefined();
    expect(listed.data.appGrants.items.find((i: any) => i.id === g).uses).toEqual({ total: 0, items: [] });
    const refused = await post(adminKey, null, BLANK, { e: second });
    const unknown = await post(adminKey, null, BLANK, { e: generateId() });
    expect(`${code(refused)}|${refused.errors?.[0]?.message}`).toBe(`${code(unknown)}|${unknown.errors?.[0]?.message}`);
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect((await events(g)).find((e) => e.id === second).detail).toBe(NOTE_2);
  });

  it('C2: the platform admin\'s revoke succeeds as a manager\'s, with an empty uses page', async () => {
    const { g, adminKey } = await personsApp();
    const r = await post(adminKey, null, `mutation($r:ID!){revokeGrant(ref:$r){id revokedByUserId uses{${USE_FIELDS}}}}`, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    // revokedByUserId is the manager's alone, so this is the manager's view and only the content gate empties the page.
    expect(r.data.revokeGrant).toEqual({ id: g, revokedByUserId: outsiderId, uses: { total: 0, items: [] } });
  });

  it('C3: the platform admin\'s withdrawal of their own pending request succeeds as a manager\'s, with an empty uses page', async () => {
    await personsApp();
    const g = await insertGrantUnguarded(w, { user_id: memberId, requested_by_user_id: outsiderId });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_2 }); // no shipped path records a use on a pending grant; it makes a leak visible
    const r = await post(outsiderKey, null, `mutation($r:ID!){withdrawGrant(ref:$r){id revokedByUserId uses{${USE_FIELDS}}}}`, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.withdrawGrant).toEqual({ id: g, revokedByUserId: outsiderId, uses: { total: 0, items: [] } });
  });

  it('C4: the App\'s own owner reads the notes and blanks one there', async () => {
    const { g, second } = await personsApp();
    const listed = await post(memberKey, null, APP_GRANTS, { a: w.appId });
    expect(listed.data.appGrants.items.find((i: any) => i.id === g).uses.total).toBe(2);
    const r = await post(memberKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.blankGrantUseNote.uses.total).toBe(2);
    expect((await events(g)).find((e) => e.id === second)).toMatchObject({ detail: null, detail_blanked_by_user_id: memberId });
  });

  it('C5: on an organization\'s App the platform role gives content (#7044), so the platform admin reads and blanks', async () => {
    const { g, second } = await grantWithTwoUses();
    await db.user.update({ where: { id: outsiderId }, data: { roles: ['ADMIN'] } });
    expect((await post(outsiderKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items.find((i: any) => i.id === g).uses.total).toBe(2);
    expect((await post(outsiderKey, null, BLANK, { e: second })).errors).toBeUndefined();
  });
});


describe('#6518 a non-manager racing an uninstall and a manager\'s blanking still gets exactly GRANT_NOT_MANAGER', () => {
  it('the answer of every non-manager is the one code, whatever the App\'s install state is while the call runs', { timeout: 60_000 }, async () => {
    const { g, second } = await grantWithTwoUses();
    const callers: Array<[string, string | null]> = [[memberKey, null], [memberKey, workerSession], [outsiderKey, null]];
    const toggles = async () => {
      for (let i = 0; i < 6; i += 1) {
        await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: i % 2 === 0 ? new Date() : null } });
      }
    };
    const calls = Array.from({ length: 4 }, () => callers.map(([key, sess]) => post(key, sess, BLANK, { e: second }))).flat();
    const [answers] = await Promise.all([Promise.all(calls), toggles()]);
    expect(answers.map((r) => code(r))).toEqual(answers.map(() => 'GRANT_NOT_MANAGER'));
    expect(new Set(answers.map((r) => r.errors?.[0]?.message)).size).toBe(1);
    expect((await events(g)).find((e) => e.id === second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null });
  });
});

describe('#6518 and #4167: who may revoke may blank, on an UNINSTALLED App', () => {
  const answer = (r: any) => `${code(r)}|${r.errors?.[0]?.message}`;
  const uninstall = () => db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
  /** Uses are recorded on an installed App only, so every fixture is built before the App is uninstalled. */
  const fixture = async (over: Record<string, any> = {}): Promise<{ g: string; second: string }> => {
    if (over.worker_id !== null) return grantWithTwoUses(over);
    // A grant held by a person records no use through a worker door: its two USE events are inserted, as R2 does.
    const g = await active(over);
    await insertEvent(w, g, { action: 'USE', detail: NOTE_1 });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_2 });
    const uses = (await events(g)).filter((e) => e.action === 'USE').sort((x, y) => (x.detail === NOTE_2 ? 1 : 0) - (y.detail === NOTE_2 ? 1 : 0));
    return { g, second: uses[1].id };
  };

  it('the App\'s manager (an org admin) revokes and blanks, as on the installed App', { timeout: 60_000 }, async () => {
    const a = await fixture();
    await uninstall();
    expect((await post(managerKey, null, REVOKE, { r: a.g })).errors).toBeUndefined();
    expect((await events(a.g)).find((e) => e.action === 'REVOKE')).toBeDefined();
    expect((await post(managerKey, null, BLANK, { e: a.second })).errors).toBeUndefined();
    expect((await events(a.g)).find((e) => e.id === a.second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
  });

  it('the owner of a person\'s App revokes and blanks there too', { timeout: 60_000 }, async () => {
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: memberId } });
    const b = await fixture();
    await uninstall();
    expect((await post(memberKey, null, REVOKE, { r: b.g })).errors).toBeUndefined();
    expect((await post(memberKey, null, BLANK, { e: b.second })).errors).toBeUndefined();
    expect((await events(b.g)).find((e) => e.id === b.second)).toMatchObject({ detail: null, detail_blanked_by_user_id: memberId });
  });

  it('a holder, a requester, an issuer who is still an Org member and an unrelated user get GRANT_NOT_MANAGER from both doors, as on the installed App', { timeout: 120_000 }, async () => {
    const cases: Array<[string, Record<string, any>, string]> = [
      ['holder', { worker_id: null, user_id: memberId }, memberKey],
      ['requester', { requested_by_user_id: memberId }, memberKey],
      ['issuer', { issuer_user_id: memberId }, memberKey],
      ['unrelated', {}, outsiderKey],
    ];
    type Fx = { g: string; second: string };
    const made = new Map<string, { live: Fx; spare: Fx }>();
    for (const [name, over] of cases) made.set(name, { live: await fixture(over), spare: await fixture(over) });
    // The refusal on the installed App is the unrelated caller's. An issuer who is still a member may revoke there (#4167: that arm
    // closes when the App is uninstalled), so on the installed App only the three non-issuer callers are refused by both doors.
    const refusal = async (name: string, key: string) => {
      const f = made.get(name)!.live;
      return [answer(await post(key, null, BLANK, { e: f.second })), answer(await post(key, null, REVOKE, { r: f.g }))];
    };
    const canonical = await refusal('unrelated', outsiderKey);
    expect(canonical.map((x) => x.split('|')[0])).toEqual(['GRANT_NOT_MANAGER', 'GRANT_NOT_MANAGER']);
    for (const name of ['holder', 'requester']) expect(await refusal(name, memberKey), `${name} on the installed App`).toEqual(canonical);
    const issuerLive = made.get('issuer')!.live;
    expect(answer(await post(memberKey, null, BLANK, { e: issuerLive.second }))).toBe(canonical[0]);
    expect((await post(memberKey, null, REVOKE, { r: issuerLive.g })).errors, 'the issuer revokes on the installed App').toBeUndefined();
    await uninstall();
    for (const [name, , key] of cases) {
      const f = made.get(name)!.spare;
      const now = [answer(await post(key, null, BLANK, { e: f.second })), answer(await post(key, null, REVOKE, { r: f.g }))];
      expect(now.map((x) => x.split('|')[0]), name).toEqual(['GRANT_NOT_MANAGER', 'GRANT_NOT_MANAGER']);
      expect(now, `${name}: byte-identical to the installed App's refusal`).toEqual(canonical);
      expect((await events(f.g)).find((e) => e.id === f.second), name).toMatchObject({ detail: NOTE_2, detail_blanked_at: null });
      expect((await db.grant.findUniqueOrThrow({ where: { id: f.g } })).revokedAt, name).toBeNull();
    }
  });

  it('an instructed worker session cannot blank on an UNINSTALLED App: a note is blanked by a person acting as themselves', { timeout: 60_000 }, async () => {
    const b = await fixture();
    await uninstall();
    expect(code(await post(memberKey, workerSession, BLANK, { e: b.second }))).toBe('GRANT_NOT_MANAGER');
    expect((await events(b.g)).find((e) => e.id === b.second).detail).toBe(NOTE_2);
  });
});
