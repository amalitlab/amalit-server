/**
 * hadron-server#2753 (hrn:node:hadronmemory.com:specs:cor:api:120:05, cor:api:120:04, cor:agt:050:21): cursor paging on
 * agentTasksPage. Red-first pins, one per acceptance line of the issue's "Body revised 2026-12-15":
 *  1. A cursor walk covers every task once in the offset order; nextCursor is null exactly at the end; total stays whole.
 *  2. after + offset is BAD_USER_INPUT, and so is after with a limit of 0 or less, before the App read gate.
 *  3. The last task of page 1 leaves the filter between pages: page 2 still continues after it.
 *  4. Tasks with one createdAt on either side of the page edge are each returned once.
 *  5. A task created after page 1 does not appear on later pages.
 *  6. A caller who stops being a participant gets APP_NOT_FOUND on page 2.
 *  7. A cursor from another App, another filter or a tampered one is refused with one and the same error.
 *  8. A ref and the id it resolves to are the same filter (parentTaskRef "AT3" vs its id).
 *  9. An offset page that has more rows hands out a cursor; a count-only page does not.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let appId: string; let otherAppId: string; let userId: string;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
type Page = { items: Array<{ id: string; handle?: string | null }>; total: number; hasMore: boolean; nextCursor: string | null };
const page = (args: Record<string, unknown> = {}, app = appId): Promise<Page> =>
  (resolvers.Query as any).agentTasksPage(null, { appRef: app, ...args }, ctx());
const list = (args: Record<string, unknown> = {}): Promise<Array<{ id: string }>> =>
  (resolvers.Query as any).agentTasks(null, { appRef: appId, ...args }, ctx());
const refusal = (p: Promise<unknown>) => p.then(() => 'OK', (e: { extensions?: { code?: string }; message?: string }) => `${e.extensions?.code}|${e.message}`);
async function task(title: string, extra: Record<string, unknown> = {}, app = appId) {
  return db.agentTask.create({ data: { appId: app, ownerUserId: userId, title, ...extra } as any });
}
async function walk(args: Record<string, unknown>, size: number) {
  const seen: string[] = []; let after: string | null = null; let pages = 0; let total = -1;
  for (;;) {
    const p: Page = await page({ ...args, limit: size, ...(after ? { after } : {}) });
    total = p.total; seen.push(...p.items.map((i) => i.id)); pages += 1;
    if (p.nextCursor === null) { expect(p.hasMore).toBe(false); break; }
    expect(p.hasMore).toBe(true);
    after = p.nextCursor;
    if (pages > 50) throw new Error('runaway paging');
  }
  return { seen, total };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Cur', urn: 'cur2753.example' } });
  userId = (await db.user.create({ data: { handle: 'cur2753-member' } })).id;
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Cur', urn: 'cur2753.example:app' } })).id;
  otherAppId = (await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: 'cur2753.example:other' } })).id;
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  await db.appMember.create({ data: { appId: otherAppId, userId, role: 'member' } });
});

describe('#2753 agentTasksPage cursor', () => {
  it('a cursor walk covers every task once in the offset order; nextCursor is null exactly at the end', async () => {
    for (let i = 0; i < 25; i++) await task(`t${i}`, { tags: i % 2 ? ['odd'] : ['even'] });
    const all = await walk({}, 7);
    expect(all.total).toBe(25);
    expect(all.seen).toEqual((await list({ limit: 200 })).map((r) => r.id));
    const odd = await walk({ tag: 'odd' }, 5);
    expect(odd.total).toBe(12);
    expect(odd.seen).toEqual((await list({ tag: 'odd', limit: 200 })).map((r) => r.id));
    // exactly one page holding the whole list ends with a null cursor
    expect((await page({ limit: 200 })).nextCursor).toBeNull();
  });

  it('an offset page with more rows hands out a cursor; a count-only page and the last page do not', async () => {
    for (let i = 0; i < 5; i++) await task(`o${i}`);
    expect((await page({ limit: 2, offset: 1 })).nextCursor).toEqual(expect.any(String));
    expect((await page({ limit: 2, offset: 3 })).nextCursor).toBeNull();
    expect((await page({ limit: 0 })).nextCursor).toBeNull();
  });

  it('after with offset, or with a limit of 0 or less, is BAD_USER_INPUT before any read', async () => {
    for (let i = 0; i < 3; i++) await task(`b${i}`);
    const { nextCursor } = await page({ limit: 1 });
    expect(nextCursor).toBeTruthy();
    for (const args of [{ after: nextCursor, offset: 1 }, { after: nextCursor, offset: 0 }, { after: nextCursor, limit: 0 }, { after: nextCursor, limit: -3 }]) {
      expect(await refusal(page(args))).toMatch(/^BAD_USER_INPUT\|/);
    }
    // judged before the App read gate: an App the caller cannot read answers the same bad input, not APP_NOT_FOUND
    const stranger = await db.app.create({ data: { organizationId: (await db.app.findUniqueOrThrow({ where: { id: appId } })).organizationId!, name: 'S', urn: 'cur2753.example:s' } });
    expect(await refusal(page({ after: nextCursor, limit: 0 }, stranger.id))).toMatch(/^BAD_USER_INPUT\|/);
  });

  it('the last task of page 1 leaves the filter between pages: page 2 still continues after it', async () => {
    const made: string[] = [];
    for (let i = 0; i < 6; i++) made.push((await task(`r${i}`, { tags: ['live'] })).id);
    const p1 = await page({ tag: 'live', limit: 3 });
    const anchor = p1.items[2].id;
    // the anchor leaves the filtered list (it loses the tag), as a finished task leaves status: [PENDING]
    await db.agentTask.update({ where: { id: anchor }, data: { tags: [] } });
    const p2 = await page({ tag: 'live', limit: 3, after: p1.nextCursor });
    expect(p2.items.map((i) => i.id)).toEqual((await list({ tag: 'live', limit: 200 })).map((r) => r.id).slice(2));
    expect(p2.items.map((i) => i.id)).not.toContain(anchor);
    expect(p2.items).toHaveLength(3);
    expect(p2.total).toBe(5);
  });

  it('two tasks with one createdAt on either side of the page edge are each returned once', async () => {
    const at = new Date('2026-11-20T12:00:00Z');
    for (let i = 0; i < 7; i++) await task(`same${i}`, { createdAt: at });
    for (const size of [1, 2, 3, 4]) {
      const w = await walk({}, size);
      expect(new Set(w.seen).size).toBe(7);
      expect(w.seen).toEqual((await list({ limit: 200 })).map((r) => r.id));
    }
  });

  it('a task created after page 1 does not appear on later pages', async () => {
    for (let i = 0; i < 4; i++) await task(`n${i}`);
    const p1 = await page({ limit: 2 });
    const fresh = await task('newer', { createdAt: new Date(Date.now() + 60_000) });
    const p2 = await page({ limit: 2, after: p1.nextCursor });
    expect(p2.items.map((i) => i.id)).not.toContain(fresh.id);
    expect(p2.items).toHaveLength(2);
    expect(p2.total).toBe(5);
  });

  it('a caller who stops being a participant gets APP_NOT_FOUND on page 2, not rows', async () => {
    for (let i = 0; i < 4; i++) await task(`p${i}`);
    const p1 = await page({ limit: 2 });
    await db.appMember.delete({ where: { appId_userId: { appId, userId } } });
    expect(await refusal(page({ limit: 2, after: p1.nextCursor }))).toMatch(/^APP_NOT_FOUND\|/);
  });

  it('a cursor from another App, another filter, or a tampered one is refused alike', async () => {
    for (let i = 0; i < 4; i++) { await task(`a${i}`, { tags: ['x'] }); await task(`o${i}`, { tags: ['x'] }, otherAppId); }
    const own = await page({ limit: 1, tag: 'x' });
    const foreign = await page({ limit: 1, tag: 'x' }, otherAppId);
    const tampered = own.nextCursor!.slice(0, -2) + (own.nextCursor!.endsWith('AA') ? 'BB' : 'AA');
    const refusals = await Promise.all([
      refusal(page({ limit: 1, tag: 'x', after: foreign.nextCursor })),   // another App
      refusal(page({ limit: 1, tag: 'y', after: own.nextCursor })),       // another filter value
      refusal(page({ limit: 1, after: own.nextCursor })),                 // a filter dropped
      refusal(page({ limit: 1, tag: 'x', status: ['PENDING'], after: own.nextCursor })), // a filter added
      refusal(page({ limit: 1, tag: 'x', after: tampered })),
      refusal(page({ limit: 1, tag: 'x', after: 'not-a-cursor' })),
    ]);
    expect(refusals[0]).toMatch(/^BAD_USER_INPUT\|/);
    for (const r of refusals) expect(r).toBe(refusals[0]);
    // control: the right cursor on the right list still works
    expect((await page({ limit: 1, tag: 'x', after: own.nextCursor })).items).toHaveLength(1);
  });

  it('#6848 a cursor issued with overdue:true is refused on an overdue:false list, like a cursor from another filter', async () => {
    const past = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 4; i++) await task(`late${i}`, { finishBy: past });
    for (let i = 0; i < 4; i++) await task(`ontime${i}`, { tags: ['x'] });
    const late = await page({ limit: 1, overdue: true });
    expect(late.nextCursor).toEqual(expect.any(String));
    // the reference refusal: a cursor from another filter value
    const other = await page({ limit: 1, tag: 'x' });
    expect(other.nextCursor).toEqual(expect.any(String));
    const reference = await refusal(page({ limit: 1, after: other.nextCursor }));
    const flipped = await refusal(page({ limit: 1, overdue: false, after: late.nextCursor }));
    expect(flipped).toMatch(/^BAD_USER_INPUT\|/);
    expect(flipped).toBe(reference);
    // dropping the filter is refused too; control: the same filter continues
    expect(await refusal(page({ limit: 1, after: late.nextCursor }))).toBe(flipped);
    expect((await page({ limit: 1, overdue: true, after: late.nextCursor })).items).toHaveLength(1);
  });

  it('a ref and the id it resolves to are the same filter (parentTaskRef)', async () => {
    const parent = await task('parent');
    const handle = (await db.agentTask.findUniqueOrThrow({ where: { id: parent.id } })).handle!;
    for (let i = 0; i < 4; i++) await task(`c${i}`, { parentTaskId: parent.id });
    const byHandle = await page({ limit: 2, parentTaskRef: handle });
    expect(byHandle.items).toHaveLength(2);
    const next = await page({ limit: 2, parentTaskRef: parent.id, after: byHandle.nextCursor });
    expect(next.items).toHaveLength(2);
    expect(next.items.map((i) => i.id)).not.toEqual(byHandle.items.map((i) => i.id));
  });

  it('the cursor is not tied to the page size or overdue clock: size may change between pages', async () => {
    for (let i = 0; i < 6; i++) await task(`s${i}`);
    const p1 = await page({ limit: 2, overdue: false });
    const p2 = await page({ limit: 3, overdue: false, after: p1.nextCursor });
    expect(p2.items).toHaveLength(3);
    // page 2 holds exactly the three tasks after page 1's two, never a repeat
    expect(p2.items.map((i) => i.id)).toEqual((await list({ limit: 200 })).map((r) => r.id).slice(2, 5));
  });
});
