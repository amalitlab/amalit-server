/**
 * #6518 (hrn:node:hadronmemory.com:specs:cor:acl:140:03, "The Note On A Recorded Use"): reading the
 * notes on a grant's recorded uses (`Grant.uses`) and blanking one (`blankGrantUseNote`), over real GraphQL POSTs. Readers are the
 * grant's holder and whoever manages the App and may read its content (cor:acl:140:05; a note is content, #1734, and cor:dmo:050:12 gives the
 * platform role the management of a person's App but not its content); only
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
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../../composition/test/startServerFixture.js';
import { grantManageMutations } from './resolvers.grantManage.js';
import { grantFieldResolvers } from './resolvers.grant.js';
import { markManagerAudience, type GrantUseView } from '../../../lib/grants/read.js';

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
/** #7966 item 5: one event row of a grant, asserted present, so a missing row fails as an assertion that names it, not as a TypeError. */
async function eventWhere(g: string, match: (e: any) => boolean, what: string): Promise<any> {
  const row = (await events(g)).find(match);
  expect(row, `grant_events: ${what} of grant ${g}`).toBeDefined();
  return row;
}
const eventRow = (g: string, id: string) => eventWhere(g, (e) => e.id === id, `row ${id}`);
/** #8259 item 2: the wire shapes these tests read, typed, and the one lookup they share. */
interface UseItem { id: string; at: string; workerId: string | null; sessionId: string | null; runId: string | null; detail: string | null; detailBlankedAt: string | null; detailBlankedByUserId: string | null }
interface UsesPage { total: number; items: UseItem[] }
interface GrantItem { id: string; uses: UsesPage }
/** The item with this id; a missing one fails naming the id and what was there, not as a TypeError on undefined. */
function byId<T extends { id: string }>(items: readonly T[], id: string): T {
  const found = items.find((i) => i.id === id);
  if (!found) throw new Error(`no item ${id} among [${items.map((i) => i.id).join(', ')}]`);
  return found;
}
const ids = (items: readonly UseItem[]): string[] => items.map((i) => i.id);
/** The uses page of grant `g` as the manager reads it through appGrants. */
async function managerUses(g: string): Promise<UsesPage> {
  const r = await post(managerKey, null, APP_GRANTS, { a: w.appId });
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return byId<GrantItem>(r.data.appGrants.items, g).uses;
}
const useCount = async (g: string) => (await db.$queryRawUnsafe<any[]>('SELECT use_count FROM grants WHERE id = $1', g))[0].use_count as number;
/** Two recorded uses through the door, the second with the leaked secret; returns the grant and the two USE event ids, oldest first. */
async function grantWithTwoUses(over: Record<string, any> = {}): Promise<{ g: string; first: string; second: string }> {
  expect(NOTE_1, 'the two notes must differ, or the events cannot be told apart').not.toBe(NOTE_2);
  const g = await active(over);
  for (const d of [NOTE_1, NOTE_2]) expect((await post(memberKey, workerSession, RECORD, { g, v: TERMS, d })).errors).toBeUndefined();
  const uses = (await events(g)).filter((e) => e.action === 'USE');
  expect(uses, `the USE events of grant ${g}`).toHaveLength(2);
  // By note, not by position: the two events may share a database time, and then their order is not the order they were recorded in.
  const noted = (note: string): string => {
    const use = uses.find((e) => e.detail === note);
    if (!use) throw new Error(`grantWithTwoUses: no USE event of grant ${g} carries the note "${note}"`);
    return use.id;
  };
  return { g, first: noted(NOTE_1), second: noted(NOTE_2) };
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
  it('the manager and the holder worker read the same notes, newest first, USE events only; only the manager sees who blanked', async () => {
    const { g, first, second } = await grantWithTwoUses();
    await insertEvent(w, g, { action: 'REVOKE', actor_user_id: managerId }); // not a use: never listed
    expect((await post(managerKey, null, BLANK, { e: second })).errors).toBeUndefined();

    const asManager = await managerUses(g);
    const asWorker = (await post(memberKey, workerSession, GRANT, { r: g })).data.grant.uses;
    for (const page of [asManager, asWorker]) {
      expect(page.total).toBe(2);
      expect(ids(page.items)).toEqual([second, first]);
      expect(page.items[0]).toMatchObject({ detail: null, workerId: w.workerId, sessionId: workerSession, runId: null });
      expect(page.items[0].detailBlankedAt).toBeTruthy();
      expect(page.items[1]).toMatchObject({ detail: NOTE_1, detailBlankedAt: null, detailBlankedByUserId: null });
    }
    expect(asManager.items[0].detailBlankedByUserId).toBe(managerId);
    expect(asWorker.items[0].detailBlankedByUserId).toBeNull();
  });

  it('a person who holds the grant reads its notes through myGrants', async () => {
    const g = await active({ worker_id: null, user_id: memberId, action_values: TERMS });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_1 });
    const mine = byId<GrantItem>((await post(memberKey, null, MY)).data.myGrants.items, g);
    expect(mine.uses).toMatchObject({ total: 1, items: [{ detail: NOTE_1, detailBlankedByUserId: null }] });
  });

  it('an issuer who does not manage the App is handed the grant by revokeGrant, but not its notes', async () => {
    const { g } = await grantWithTwoUses({ issuer_user_id: memberId });
    const r = await post(memberKey, null, REVOKE, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    // By design (#6518, cor:acl:140:05): a non-reader's page is the empty page, total 0, the same as a grant with no uses, so the page never tells
    // whether a note exists.
    expect(r.data.revokeGrant.uses).toEqual({ total: 0, items: [] });
    expect(JSON.stringify(r)).not.toContain(NOTE_1);
  });

  it('a caller who cannot read the grant gets today\'s answer: no grant, no page', async () => {
    const { g } = await grantWithTwoUses();
    expect((await post(outsiderKey, null, GRANT, { r: g })).data.grant).toBeNull();
    expect((await post(outsiderKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items).toEqual([]);
    expect((await post(memberKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items).toEqual([]);
  });

  it('paged: limit and offset over the uses, with the total', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const p1 = (await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 1, o: 0 })).data.grant.uses;
    const p2 = (await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 1, o: 1 })).data.grant.uses;
    expect([p1.total, p2.total]).toEqual([2, 2]);
    expect([p1.items[0].id, p2.items[0].id]).toEqual([second, first]);
  });

  it('a negative offset reads from the start, not an error', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const r = await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 5, o: -3 });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(ids(r.data.grant.uses.items)).toEqual([second, first]);
  });
});

describe('#6518 parts 2 and 3: blankGrantUseNote', () => {
  it('a manager blanks one note: the text is gone from the row and every read; the event, its time and the count stay; who and when are stored', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const before = await eventRow(g, second);
    const r = await post(managerKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.blankGrantUseNote.id).toBe(g);
    expect(JSON.stringify(r)).not.toContain(NOTE_2);
    const after = await eventRow(g, second);
    expect(after.detail).toBeNull();
    expect(after.detail_blanked_by_user_id).toBe(managerId);
    expect(Math.abs(new Date(after.detail_blanked_at).getTime() - Date.now())).toBeLessThan(60_000);
    for (const k of ['at', 'action', 'actor_user_id', 'worker_id', 'session_id', 'run_id']) expect(after[k], k).toEqual(before[k]);
    expect((await eventRow(g, first)).detail).toBe(NOTE_1);
    expect(await useCount(g)).toBe(2);
  });

  it('one answer, nothing written, for every caller who may not blank and for an event that is unknown, not a use, or another App\'s', async () => {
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
    expect(await eventRow(g, second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null, detail_blanked_by_user_id: null });
    expect((await db.$queryRawUnsafe<any[]>('SELECT detail FROM grant_events WHERE id = $1', otherUse))[0].detail).toBe(NOTE_1);
  });

  it('a use that never had a note is refused GRANT_USE_HAS_NO_NOTE for the manager, and nothing is written', async () => {
    const g = await active();
    const bare = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId });
    const r = await post(managerKey, null, BLANK, { e: bare });
    expect(code(r)).toBe('GRANT_USE_HAS_NO_NOTE');
    expect((await events(g))[0]).toMatchObject({ detail: null, detail_blanked_at: null, detail_blanked_by_user_id: null });
  });

  it('a second blanking changes nothing: the first stands, with no second stamp', async () => {
    const { g, second } = await grantWithTwoUses();
    await post(managerKey, null, BLANK, { e: second });
    const once = await eventRow(g, second);
    const again = await post(managerKey, null, BLANK, { e: second });
    expect(again.errors).toBeUndefined();
    expect(await eventRow(g, second)).toEqual(once);
  });

  it('two racing blankings record one', async () => {
    const { g, second } = await grantWithTwoUses();
    const [a, b] = await Promise.all([post(managerKey, null, BLANK, { e: second }), post(managerKey, null, BLANK, { e: second })]);
    expect([a.errors, b.errors]).toEqual([undefined, undefined]);
    const at = (r: any) => byId<UseItem>(r.data.blankGrantUseNote.uses.items, second).detailBlankedAt;
    expect(at(a)).toBe(at(b));
    expect(await eventRow(g, second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
  });

  it('two different managers racing on one note: the second waits on the event row lock and reads the first one\'s stamp', { timeout: 30_000 }, async () => {
    const secondManagerId = (await db.user.create({ data: { handle: `m2-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: secondManagerId, role: 'ADMIN' } });
    const secondKey = await keyFor(secondManagerId);
    const g = await active();
    const use = await insertEvent(w, g, { action: 'USE', worker_id: w.workerId, detail: NOTE_2 });
    // #7966 item 4: the overlap is forced, not hoped for. The first manager's call is held inside its transaction right after
    // it reads the event row (under FOR UPDATE), until the second manager's call is seen waiting on a lock on that row or has
    // finished. With the row lock the second waits; without it the second reads the row unblanked, blanks it and commits first,
    // so this test goes red on 'finished' (and the held call's own UPDATE then meets a blanked row).
    let rowRead!: () => void; const read = new Promise<void>((r) => { rowRead = r; });
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    const held = new Proxy(db, { get(target, key) {
      if (key !== '$transaction') return Reflect.get(target, key);
      return (callback: any, options: any) => db.$transaction(async (tx) => callback(new Proxy(tx, { get(t, k) {
        if (k !== '$queryRaw') { const v = (t as any)[k]; return typeof v === 'function' ? v.bind(t) : v; }
        return async (query: any, ...values: any[]) => {
          const result = await (t.$queryRaw as any)(query, ...values);
          const sql = Array.isArray(query) ? query.join('?') : query.sql;
          if (/FROM grant_events WHERE id = /.test(sql)) { rowRead(); await released; }
          return result;
        };
      } })), options);
    } });
    const first = grantManageMutations.blankGrantUseNote(null, { eventId: use }, { db: held, userId: managerId, appId: w.appId, organizationId: w.orgId, roles: [] } as never)
      .then((v) => ({ v }), (e) => ({ e }));
    // If the first call ends before it reads the event row (a refusal), fail here by name; it then holds nothing.
    const ended = await Promise.race([read.then(() => null), first]);
    expect(ended && ('e' in ended ? String(ended.e) : 'resolved'), 'the first call ended before reaching the event row read').toBeNull();
    let secondDone = false;
    const second = post(secondKey, null, BLANK, { e: use }).finally(() => { secondDone = true; });
    // Who waits: a backend of this database blocked on a lock while running the event row read.
    const waiting = async () => (await db.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FROM grant_events WHERE id = %'`))[0].n;
    let state: 'waiting' | 'finished' | 'neither' = 'neither';
    try {
      for (let i = 0; i < 200 && state === 'neither'; i++) {
        if (secondDone) state = 'finished';
        else if ((await waiting()) > 0) state = 'waiting';
        else await new Promise((r) => setTimeout(r, 25));
      }
    } finally { release(); } // never leave the first transaction held
    const [a, b] = [await first, await second];
    expect(state, 'the second call must wait on the first one\'s event row lock').toBe('waiting');
    expect('e' in a ? a.e : undefined).toBeUndefined();
    expect(b.errors, JSON.stringify(b.errors)).toBeUndefined();
    const row = await eventRow(g, use);
    expect(row).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
    const stamp = byId<UseItem>(b.data.blankGrantUseNote.uses.items, use);
    if (stamp.detailBlankedAt === null) throw new Error(`the second call reads no stamp on use ${use}`);
    expect([new Date(stamp.detailBlankedAt).getTime(), stamp.detailBlankedByUserId]).toEqual([row.detail_blanked_at.getTime(), managerId]);
  });

  it('a use without a note answers GRANT_NOT_MANAGER, never GRANT_USE_HAS_NO_NOTE, to a member, an outsider and an App key', async () => {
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

  it('an ended grant\'s note can be blanked: a leaked secret does not depend on the grant being live', async () => {
    const { g, second } = await grantWithTwoUses();
    expect((await post(managerKey, null, REVOKE, { r: g })).errors).toBeUndefined();
    expect((await post(managerKey, null, BLANK, { e: second })).errors).toBeUndefined();
    expect((await eventRow(g, second)).detail).toBeNull();
  });

  it('a blanked use still counts against max_uses', async () => {
    const g = await active({ max_uses: 1 });
    expect((await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: NOTE_2 })).errors).toBeUndefined();
    const use = await eventWhere(g, (e) => e.action === 'USE', 'a USE event');
    expect((await post(managerKey, null, BLANK, { e: use.id })).errors).toBeUndefined();
    expect(code(await post(memberKey, workerSession, RECORD, { g, v: TERMS, d: NOTE_1 }))).toBe('GRANT_SPENT');
    expect(await useCount(g)).toBe(1);
  });
});

describe('#6518: the refusal matrix and every read path', () => {
  it('a person who holds, asked for or issued the grant, and does not manage the App, gets the one answer, and nothing is written', async () => {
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

  it('the manager as a headless run and through an impersonated session gets the one answer; the same context minus the marker blanks', async () => {
    const { g, second } = await grantWithTwoUses();
    const person = { db, userId: managerId, appId: w.appId, organizationId: w.orgId, roles: [] };
    for (const ctx of [
      { ...person, clientId: 'run:some-run' },
      { ...person, impersonation: { orgId: w.orgId } },
    ]) {
      await expect(grantManageMutations.blankGrantUseNote(null, { eventId: second }, ctx as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    }
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
    const ok = await grantManageMutations.blankGrantUseNote(null, { eventId: second }, person as never);
    expect(ok.id).toBe(g);
    expect((await eventRow(g, second)).detail).toBeNull();
  });

  it('the App key is no person: blankGrantUseNote gives it the one answer and writes nothing', async () => {
    const { g, second } = await grantWithTwoUses();
    // An App key IS the caller with no userId (appKeyCaller): the person gate refuses it as having no user.
    const appKey = { db, appKeyId: 'some-key', appId: w.appId, organizationId: w.orgId, roles: [] };
    await expect(grantManageMutations.blankGrantUseNote(null, { eventId: second }, appKey as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
  });

  it('every read path of a grant\'s readers shows its uses (the holder worker\'s grant and grants, the holder person\'s myGrants, appGrants, a manager\'s revoke and blank)', { timeout: 60_000 }, async () => {
    const { g } = await grantWithTwoUses();
    const total = (page: UsesPage): number => page.total;
    expect(total((await post(memberKey, workerSession, GRANT, { r: g })).data.grant.uses)).toBe(2);
    expect(total(byId<GrantItem>((await post(memberKey, workerSession, GRANTS)).data.grants.items, g).uses)).toBe(2);
    expect(total(await managerUses(g))).toBe(2);
    const held = await active({ worker_id: null, user_id: memberId });
    await insertEvent(w, held, { action: 'USE', detail: NOTE_1 });
    expect(total(byId<GrantItem>((await post(memberKey, null, MY)).data.myGrants.items, held).uses)).toBe(1);
    const firstUse = (await eventWhere(g, (e) => e.action === 'USE', 'a USE event')).id;
    expect(total((await post(managerKey, null, BLANK, { e: firstUse })).data.blankGrantUseNote.uses)).toBe(2);
    expect(total((await post(managerKey, null, REVOKE, { r: g })).data.revokeGrant.uses)).toBe(2);
  });

  it('the issuer\'s and the requester\'s records of a grant are returned, and show none of its uses the manager reads', { timeout: 60_000 }, async () => {
    const managerTotal = async (g: string) => (await managerUses(g)).total;
    const empty = { total: 0, items: [] };
    // The issuer who does not manage the App is handed the grant by revokeGrant (the one door that returns it to them).
    const { g: issued } = await grantWithTwoUses({ issuer_user_id: memberId });
    expect(await managerTotal(issued)).toBe(2);
    const revoked = await post(memberKey, null, REVOKE, { r: issued });
    expect(revoked.errors, JSON.stringify(revoked.errors)).toBeUndefined();
    expect(revoked.data.revokeGrant).toMatchObject({ id: issued, uses: empty });
    // The requester of a pending request is handed it by withdrawGrant. The USE event on a pending grant makes a leak visible.
    const asked = await insertGrantUnguarded(w, { user_id: outsiderId, requested_by_user_id: memberId });
    await insertEvent(w, asked, { action: 'USE', detail: NOTE_1 });
    expect(await managerTotal(asked)).toBe(1);
    const withdrawn = await post(memberKey, null, `mutation($r:ID!){withdrawGrant(ref:$r){id uses{${USE_FIELDS}}}}`, { r: asked });
    expect(withdrawn.errors, JSON.stringify(withdrawn.errors)).toBeUndefined();
    expect(withdrawn.data.withdrawGrant).toMatchObject({ id: asked, uses: empty });
    expect(JSON.stringify([revoked, withdrawn])).not.toContain(NOTE_1);
  });

  it('a manager who withdraws their own pending request is handed the grant with its uses (withdrawGrant, manager read)', async () => {
    // createGrant is not pinned this way: a grant it has just made has no uses to show.
    const asked = await insertGrantUnguarded(w, { user_id: outsiderId, requested_by_user_id: managerId });
    await insertEvent(w, asked, { action: 'USE', detail: NOTE_1 }); // no shipped path records a use on a pending grant; it makes a leak visible
    const r = await post(managerKey, null, `mutation($r:ID!){withdrawGrant(ref:$r){id uses{${USE_FIELDS}}}}`, { r: asked });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.withdrawGrant.uses.total).toBe(1);
    expect(r.data.withdrawGrant.uses.items[0].detail).toBe(NOTE_1);
  });

  it('an erased blanker reads null for the manager too; a page of limit 0, a negative limit and one past the end are empty with the total', async () => {
    const { g, second } = await grantWithTwoUses();
    const helper = (await db.user.create({ data: { handle: `h-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: helper, role: 'ADMIN' } });
    expect((await post(await keyFor(helper), null, BLANK, { e: second })).errors).toBeUndefined();
    await db.user.update({ where: { id: helper }, data: { deletedAt: new Date() } });
    const page = await managerUses(g);
    expect(byId(page.items, second)).toMatchObject({ detail: null, detailBlankedByUserId: null });
    expect(byId(page.items, second).detailBlankedAt).toBeTruthy();
    // Clamping is intended: a limit below zero reads as zero and an offset below zero as zero (an empty page with the total
    // here; a negative offset with a positive limit reads from the start, above), never an error. #7966 item 6: the SDL text of
    // Grant.uses need not state it: both clamps are the shared list paging (clampListTake and the resolver's Math.max(0, offset)),
    // which the list contract (cor:api:120:02) and most paged fields leave unstated; this test pins the behaviour instead.
    for (const [l, o] of [[0, 0], [-1, 0], [0, -1], [-1, -1], [5, 9]]) {
      const r = await post(memberKey, workerSession, GRANT_PAGE, { r: g, l, o });
      expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
      expect(r.data.grant.uses, `limit ${l}, offset ${o}`).toEqual({ total: 2, items: [] });
    }
  });
});

describe('#6518: an uninstalled App, as revokeGrant\'s manager arm (#4167)', () => {
  it('whoever manages the App blanks a note while the App is uninstalled; a non-manager gets the one answer there', async () => {
    const { g, first, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
    const refused = await post(memberKey, null, BLANK, { e: first });
    const unknown = await post(memberKey, null, BLANK, { e: generateId() });
    expect(`${code(refused)}|${refused.errors?.[0]?.message}`).toBe(`${code(unknown)}|${unknown.errors?.[0]?.message}`);
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    const r = await post(managerKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(await eventRow(g, second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
    expect((await eventRow(g, first)).detail).toBe(NOTE_1);
  });

  it('a deleted App still answers as an unknown event, for its manager too', async () => {
    const { g, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { deletedAt: new Date() } });
    expect(code(await post(managerKey, null, BLANK, { e: second }))).toBe('GRANT_NOT_MANAGER');
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
  });

  it('a manager whose membership ends while the call waits gets the one answer there, never that the App is uninstalled', async () => {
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
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
  });
});

describe('#6518: the person is judged again in the transaction', () => {
  it('a session that becomes a worker\'s between the first gate and the transaction blanks nothing', async () => {
    const { g, second } = await grantWithTwoUses();
    // The manager's own session, with no worker: a person acting as themselves at the first gate.
    const sessionId = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: managerId } })).id;
    // Bound to a worker after the first gate and before the transaction judges again; only the person gate reads the session row.
    const binding = new Proxy(db, {
      get(target, prop) {
        if (prop !== '$transaction') return Reflect.get(target, prop);
        return async (...args: unknown[]) => {
          await db.session.update({ where: { id: sessionId }, data: { workerId: w.workerId, agentId: w.agentId } });
          return (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });
    const ctx = { db: binding, userId: managerId, appId: w.appId, organizationId: w.orgId, sessionId, roles: [] };
    await expect(grantManageMutations.blankGrantUseNote(null, { eventId: second }, ctx as never)).rejects.toMatchObject({ extensions: { code: 'GRANT_NOT_MANAGER' } });
    expect(await eventRow(g, second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null });
  });
});

describe('#6518: a note is content (#1734, cor:dmo:050:12), so the platform role alone neither reads nor blanks one on a person\'s App', () => {
  /**
   * The App becomes the member's own (a person's App); the outsider holds the platform ADMIN role and is a plain member of the App
   * (never its owner), so the App's participation gate admits them and only the content gate is left to refuse.
   */
  async function personsApp(): Promise<{ g: string; second: string; adminId: string; adminKey: string }> {
    const { g, second } = await grantWithTwoUses();
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: memberId } });
    await db.user.update({ where: { id: outsiderId }, data: { roles: ['ADMIN'] } });
    await db.appMember.create({ data: { appId: w.appId, userId: outsiderId, role: 'guide' } });
    // From here the outsider is this describe's platform admin: the tests below call them adminId / adminKey (#7966 item 7).
    return { g, second, adminId: outsiderId, adminKey: outsiderKey };
  }

  it('the platform admin lists the grant (manage) with an empty uses page, and blanking answers as an unknown event, writing nothing', async () => {
    const { g, second, adminKey } = await personsApp();
    const listed = await post(adminKey, null, APP_GRANTS, { a: w.appId });
    expect(listed.errors, JSON.stringify(listed.errors)).toBeUndefined();
    expect(byId<GrantItem>(listed.data.appGrants.items, g).uses).toEqual({ total: 0, items: [] });
    const refused = await post(adminKey, null, BLANK, { e: second });
    const unknown = await post(adminKey, null, BLANK, { e: generateId() });
    expect(`${code(refused)}|${refused.errors?.[0]?.message}`).toBe(`${code(unknown)}|${unknown.errors?.[0]?.message}`);
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
  });

  it('a platform admin with no membership of the App at all reads no notes and blanks none', async () => {
    // The beforeEach cleanDb gives every test its own rows, so deleting the admin's membership here touches nothing another test reads.
    const { g, second, adminId, adminKey } = await personsApp();
    await db.appMember.delete({ where: { appId_userId: { appId: w.appId, userId: adminId } } });
    const listed = await post(adminKey, null, APP_GRANTS, { a: w.appId });
    expect(listed.errors, JSON.stringify(listed.errors)).toBeUndefined();
    expect(byId<GrantItem>(listed.data.appGrants.items, g).uses).toEqual({ total: 0, items: [] });
    // The platform admin may list the grants but is not a manager here: a note is content (#1734), which the platform role does
    // not give on a person's App. So blanking answers exactly as an unknown event id does (code and message), and that one
    // answer's code is GRANT_NOT_MANAGER: it names "not a manager who may read the content", not "not allowed to list".
    const refused = await post(adminKey, null, BLANK, { e: second });
    const unknown = await post(adminKey, null, BLANK, { e: generateId() });
    expect(`${code(refused)}|${refused.errors?.[0]?.message}`).toBe(`${code(unknown)}|${unknown.errors?.[0]?.message}`);
    expect(code(refused)).toBe('GRANT_NOT_MANAGER');
    expect((await eventRow(g, second)).detail).toBe(NOTE_2);
  });

  it('the platform admin\'s revoke succeeds as a manager\'s, with an empty uses page', async () => {
    const { g, adminId, adminKey } = await personsApp();
    const r = await post(adminKey, null, `mutation($r:ID!){revokeGrant(ref:$r){id revokedByUserId uses{${USE_FIELDS}}}}`, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    // revokedByUserId is the manager's alone, so this is the manager's view and only the content gate empties the page.
    expect(r.data.revokeGrant).toEqual({ id: g, revokedByUserId: adminId, uses: { total: 0, items: [] } });
  });

  it('the platform admin\'s withdrawal of their own pending request succeeds as a manager\'s, with an empty uses page', async () => {
    const { adminId, adminKey } = await personsApp();
    const g = await insertGrantUnguarded(w, { user_id: memberId, requested_by_user_id: adminId });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_2 }); // no shipped path records a use on a pending grant; it makes a leak visible
    const r = await post(adminKey, null, `mutation($r:ID!){withdrawGrant(ref:$r){id revokedByUserId uses{${USE_FIELDS}}}}`, { r: g });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.withdrawGrant).toEqual({ id: g, revokedByUserId: adminId, uses: { total: 0, items: [] } });
  });

  it('the App\'s own owner reads the notes and blanks one there', async () => {
    const { g, second } = await personsApp();
    const listed = await post(memberKey, null, APP_GRANTS, { a: w.appId });
    expect(byId<GrantItem>(listed.data.appGrants.items, g).uses.total).toBe(2);
    const r = await post(memberKey, null, BLANK, { e: second });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(r.data.blankGrantUseNote.uses.total).toBe(2);
    expect(await eventRow(g, second)).toMatchObject({ detail: null, detail_blanked_by_user_id: memberId });
  });

  it('on an organization\'s App the platform role gives content (#7044), so the platform admin reads and blanks', async () => {
    const { g, second } = await grantWithTwoUses();
    const [adminId, adminKey] = [outsiderId, outsiderKey]; // the outsider, given the platform ADMIN role here
    await db.user.update({ where: { id: adminId }, data: { roles: ['ADMIN'] } });
    expect(byId<GrantItem>((await post(adminKey, null, APP_GRANTS, { a: w.appId })).data.appGrants.items, g).uses.total).toBe(2);
    expect((await post(adminKey, null, BLANK, { e: second })).errors).toBeUndefined();
  });
});

describe('#6518 a non-manager racing an uninstall still gets exactly GRANT_NOT_MANAGER', () => {
  it('the answer of every non-manager is the one code while the App\'s install state toggles under the calls', { timeout: 60_000 }, async () => {
    const { g, second } = await grantWithTwoUses();
    const callers: Array<[string, string | null]> = [[memberKey, null], [memberKey, workerSession], [outsiderKey, null]];
    const toggles = async () => {
      try {
        for (let i = 0; i < 6; i += 1) {
          await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: i % 2 === 0 ? new Date() : null } });
        }
      } finally {
        // A throwing toggle must not leave the App uninstalled for the assertions below.
        await db.app.update({ where: { id: w.appId }, data: { uninstalledAt: null } });
      }
    };
    const calls = Array.from({ length: 4 }, () => callers.map(([key, sess]) => post(key, sess, BLANK, { e: second }))).flat();
    const [answers] = await Promise.all([Promise.all(calls), toggles()]);
    expect(answers.map((r) => code(r))).toEqual(answers.map(() => 'GRANT_NOT_MANAGER'));
    expect(new Set(answers.map((r) => r.errors?.[0]?.message)).size).toBe(1);
    expect(await eventRow(g, second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null });
  });
});

/** How each caller of the refusal table relates to its grants: a builder each, read when the test runs (the ids are made in beforeEach). */
const OVER_FOR = {
  holder: () => ({ worker_id: null, user_id: memberId }),
  requester: () => ({ requested_by_user_id: memberId }),
  issuer: () => ({ issuer_user_id: memberId }),
  unrelated: () => ({}),
} satisfies Record<string, () => Record<string, any>>;
type CallerName = keyof typeof OVER_FOR;

describe('#6518 and #4167: who may revoke may blank, on an UNINSTALLED App', () => {
  const answer = (r: any) => `${code(r)}|${r.errors?.[0]?.message}`;
  const uninstall = () => db.app.update({ where: { id: w.appId }, data: { uninstalledAt: new Date() } });
  /** Uses are recorded on an installed App only, so every fixture is built before the App is uninstalled. */
  const fixture = async (over: Record<string, any> = {}): Promise<{ g: string; second: string }> => {
    if (over.worker_id !== null) return grantWithTwoUses(over);
    // A grant held by a person records no use through a worker door: its two USE events are inserted, as the person-holder read test does.
    const g = await active(over);
    await insertEvent(w, g, { action: 'USE', detail: NOTE_1 });
    await insertEvent(w, g, { action: 'USE', detail: NOTE_2 });
    return { g, second: (await eventWhere(g, (e) => e.detail === NOTE_2, 'the use noted NOTE_2')).id };
  };

  it('the App\'s manager (an org admin) revokes and blanks, as on the installed App', { timeout: 60_000 }, async () => {
    const a = await fixture();
    await uninstall();
    expect((await post(managerKey, null, REVOKE, { r: a.g })).errors).toBeUndefined();
    expect((await events(a.g)).find((e) => e.action === 'REVOKE')).toBeDefined();
    expect((await post(managerKey, null, BLANK, { e: a.second })).errors).toBeUndefined();
    expect(await eventRow(a.g, a.second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
  });

  it('the owner of a person\'s App revokes and blanks there too', { timeout: 60_000 }, async () => {
    await db.app.update({ where: { id: w.appId }, data: { organizationId: null, ownerUserId: memberId } });
    const b = await fixture();
    await uninstall();
    expect((await post(memberKey, null, REVOKE, { r: b.g })).errors).toBeUndefined();
    expect((await post(memberKey, null, BLANK, { e: b.second })).errors).toBeUndefined();
    expect(await eventRow(b.g, b.second)).toMatchObject({ detail: null, detail_blanked_by_user_id: memberId });
  });

  // One test per caller (#7670): each builds its own grants, so a failure names the caller and no caller depends on another's state.
  it.each(Object.keys(OVER_FOR) as CallerName[])('caller: %s gets GRANT_NOT_MANAGER from both doors, as on the installed App', { timeout: 60_000 }, async (name) => {
    const key = name === 'unrelated' ? outsiderKey : memberKey;
    const live = await fixture(OVER_FOR[name]());
    const spare = await fixture(OVER_FOR[name]());
    const reference = await fixture();
    const refusal = async (caller: string, f: { g: string; second: string }) => [answer(await post(caller, null, BLANK, { e: f.second })), answer(await post(caller, null, REVOKE, { r: f.g }))];
    // The unrelated caller's refusal on the installed App is the one every other refusal must equal.
    const canonical = await refusal(outsiderKey, reference);
    expect(canonical.map((x) => x.split('|')[0])).toEqual(['GRANT_NOT_MANAGER', 'GRANT_NOT_MANAGER']);
    if (name === 'issuer') {
      // The premise: the issuer is still a member of the App's Org (beforeEach), which is why they may revoke on the installed App
      // (#4167: that arm closes on an uninstalled one), so on the installed App only the blank door refuses them.
      expect(await db.orgMember.findFirst({ where: { organizationId: w.orgId, userId: memberId, deletedAt: null } }), 'the issuer is a live member of the App\'s Org').not.toBeNull();
      expect(answer(await post(memberKey, null, BLANK, { e: live.second }))).toBe(canonical[0]);
      expect((await post(memberKey, null, REVOKE, { r: live.g })).errors, 'the issuer revokes on the installed App').toBeUndefined();
      expect((await db.grant.findUniqueOrThrow({ where: { id: live.g } })).revokedAt, 'and the grant is revoked').not.toBeNull();
    } else {
      expect(await refusal(key, live), `${name} on the installed App`).toEqual(canonical);
    }
    await uninstall();
    const now = await refusal(key, spare);
    expect(now.map((x) => x.split('|')[0])).toEqual(['GRANT_NOT_MANAGER', 'GRANT_NOT_MANAGER']);
    expect(now, `byte-identical to the installed App's refusal`).toEqual(canonical);
    expect(await eventRow(spare.g, spare.second)).toMatchObject({ detail: NOTE_2, detail_blanked_at: null });
    expect((await db.grant.findUniqueOrThrow({ where: { id: spare.g } })).revokedAt).toBeNull();
  });

  it('an instructed worker session cannot blank on an UNINSTALLED App: a note is blanked by a person acting as themselves', { timeout: 60_000 }, async () => {
    const b = await fixture();
    // The App's manager driving a worker session: the session rule is then the only reason for the refusal.
    const managerWorker = (await db.session.create({ data: { id: generateId(), appId: w.appId, userId: managerId, workerId: w.workerId, agentId: w.agentId } })).id;
    await uninstall();
    expect(code(await post(managerKey, managerWorker, BLANK, { e: b.second }))).toBe('GRANT_NOT_MANAGER');
    expect((await eventRow(b.g, b.second)).detail).toBe(NOTE_2);
    // The same manager as a person blanks it.
    expect((await post(managerKey, null, BLANK, { e: b.second })).errors).toBeUndefined();
    expect(await eventRow(b.g, b.second)).toMatchObject({ detail: null, detail_blanked_by_user_id: managerId });
  });
});

// #7806 (cor:acl:140:03, cor:api:010:02, ruling QVN = A): the id a manager reads for who blanked a note follows the blanker's merges to the
// surviving account, and reads null only once the account behind it is erased. The sealed id in the row is never rewritten.
describe('#7806: a merged blanker reads as the account they became', () => {
  const user = async (tag: string) => (await db.user.create({ data: { handle: `${tag}-${generateId().slice(-6)}` } })).id;
  /** A grant with two uses, the second blanked by a fresh org admin; returns the grant, the use and the blanker. */
  async function blankedBy(): Promise<{ g: string; second: string; helper: string }> {
    const { g, second } = await grantWithTwoUses();
    const helper = await user('h');
    await db.orgMember.create({ data: { organizationId: w.orgId, userId: helper, role: 'ADMIN' } });
    expect((await post(await keyFor(helper), null, BLANK, { e: second })).errors).toBeUndefined();
    return { g, second, helper };
  }
  /** Who blanked use `use` of grant `g`, as the manager reads it. */
  const blankerAsManager = async (g: string, use: string): Promise<string | null> => byId((await managerUses(g)).items, use).detailBlankedByUserId;

  it('a blanker merged into another account reads as that account\'s id, and the row keeps the sealed id', async () => {
    const { g, second, helper } = await blankedBy();
    const target = await user('t');
    await mergeUsers(db, { sourceUserId: helper, targetUserId: target });
    expect(await blankerAsManager(g, second)).toBe(target);
    expect((await eventRow(g, second)).detail_blanked_by_user_id).toBe(helper);
  });

  it('a merge chain is followed to the end: A into B, then B into C reads C', async () => {
    const { g, second, helper } = await blankedBy();
    const b = await user('b');
    const c = await user('c');
    await mergeUsers(db, { sourceUserId: helper, targetUserId: b });
    await mergeUsers(db, { sourceUserId: b, targetUserId: c });
    expect(await blankerAsManager(g, second)).toBe(c);
  });

  it('a blanker who was never merged reads their own id, and an erased one reads null, as before', async () => {
    const { g, second, helper } = await blankedBy();
    expect(await blankerAsManager(g, second)).toBe(helper);
    await db.user.update({ where: { id: helper }, data: { deletedAt: new Date() } });
    expect(await blankerAsManager(g, second)).toBeNull();
  });

  it('a blanker merged into an account that is then erased reads null: the account behind the id is gone', async () => {
    const { g, second, helper } = await blankedBy();
    const target = await user('t');
    await mergeUsers(db, { sourceUserId: helper, targetUserId: target });
    await db.user.update({ where: { id: target }, data: { deletedAt: new Date() } });
    expect(await blankerAsManager(g, second)).toBeNull();
  });

  it('a merge loop reads null and ends: the chain is refused, never followed round', async () => {
    const { g, second, helper } = await blankedBy();
    const other = await user('o');
    // A loop cannot be made through mergeUsers (a merge refuses a deleted target); a corrupt table is the only way to have one.
    await db.userMerge.createMany({ data: [{ sourceUserId: helper, targetUserId: other }, { sourceUserId: other, targetUserId: helper }] });
    expect(await blankerAsManager(g, second)).toBeNull();
  });

  it('a merged-away blanker is soft-deleted, which is why the read follows the merge instead of reading deletedAt', async () => {
    const { g, second, helper } = await blankedBy();
    const target = await user('t');
    await mergeUsers(db, { sourceUserId: helper, targetUserId: target });
    expect((await db.user.findUniqueOrThrow({ where: { id: helper } })).deletedAt).not.toBeNull();
    expect((await db.user.findUniqueOrThrow({ where: { id: target } })).deletedAt).toBeNull();
    expect(await blankerAsManager(g, second)).toBe(target);
  });

  it('one page with a merged, a never-merged and an erased blanker reads each as its own case', async () => {
    const { g, first, second } = await grantWithTwoUses();
    const third = await insertEvent(w, g, { action: 'USE', detail: 'third note' });
    const [merged, plain, erased] = [await user('m'), await user('p'), await user('e')];
    for (const u of [merged, plain, erased]) await db.orgMember.create({ data: { organizationId: w.orgId, userId: u, role: 'ADMIN' } });
    for (const [u, e] of [[merged, first], [plain, second], [erased, third]] as const) expect((await post(await keyFor(u), null, BLANK, { e })).errors).toBeUndefined();
    const target = await user('t');
    await mergeUsers(db, { sourceUserId: merged, targetUserId: target });
    await db.user.update({ where: { id: erased }, data: { deletedAt: new Date() } });
    const page = (await managerUses(g)).items;
    const read = (id: string) => byId(page, id).detailBlankedByUserId;
    expect([read(first), read(second), read(third)]).toEqual([target, plain, null]);
  });

  it('only a manager reads it: the holder worker\'s page still reads null after the merge, and shows no surviving id', async () => {
    const { g, second, helper } = await blankedBy();
    const target = await user('t');
    await mergeUsers(db, { sourceUserId: helper, targetUserId: target });
    const r = await post(memberKey, workerSession, GRANT_PAGE, { r: g, l: 10, o: 0 });
    expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
    expect(byId<UseItem>(r.data.grant.uses.items, second).detailBlankedByUserId).toBeNull();
    expect(JSON.stringify(r)).not.toContain(target);
  });
});

describe('#8259: the field resolver holds its own manager gate on who blanked', () => {
  // The holder worker's page test above stays green with this gate removed, because listGrantUses already reads null for a page that is
  // not a manager's. These hand the resolver rows directly, so the gate at resolvers.grant.ts (isManagerAudience) is the only layer.
  const blanker = grantFieldResolvers.GrantUse.detailBlankedByUserId;
  const row = (): GrantUseView => ({
    id: 'use-1', at: new Date(), workerId: null, sessionId: null, runId: null,
    detail: null, detailBlankedAt: new Date(), detailBlankedByUserId: 'blanker-id',
  });

  it('a row that carries an id but no manager mark reads null', () => {
    expect(blanker(row())).toBeNull();
  });

  it('the same row marked a manager read reads the id (the control)', () => {
    expect(blanker(markManagerAudience(row()))).toBe('blanker-id');
  });

  it('a copy of a manager\'s row reads null: the mark is on the object listGrantUses returned, not on its fields', () => {
    expect(blanker({ ...markManagerAudience(row()) })).toBeNull();
  });
});
