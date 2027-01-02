/**
 * amalit-server#10066: the `text` filter of agentTasks and agentTasksPage also matches the task's HANDLE (AT48.1 under AT48 matches
 * AT48.1 and AT48.10 to AT48.18), case-insensitively, as a substring, ANDed with every other filter, over the whole set before paging,
 * inside the App read gate. LIKE wildcards of the input stay literal.
 */
import { beforeEach, expect, it } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { ensureProjectZero } from '../../../lib/agentTasks/projectZero.js';

let appId: string, otherAppId: string, userId: string, outsiderId: string, parent: { id: string; handle: string | null };
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const outsider = (): Context => ({ workerCredential: null, db, userId: outsiderId, roles: ['READER'] });
type Page = { items: Array<{ id: string; title: string; handle: string }>; total: number; hasMore: boolean };
const page = (args: Record<string, unknown> = {}, context = ctx()): Promise<Page> =>
  (resolvers.Query as any).agentTasksPage(null, { appRef: appId, ...args }, context);
const list = (args: Record<string, unknown> = {}, context = ctx()): Promise<Array<{ id: string; handle: string }>> =>
  (resolvers.Query as any).agentTasks(null, { appRef: appId, ...args }, context);
const handles = (rows: Array<{ handle: string }>) => rows.map((r) => r.handle).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
async function task(title: string, extra: Record<string, unknown> = {}, app = appId) {
  return db.agentTask.create({ data: { appId: app, ownerUserId: userId, title, ...extra } as any });
}
/** A project with 18 children: AT<n>.1 to AT<n>.18, none of whose titles or descriptions mentions a handle. */
async function tree(app = appId) {
  const top = await task('Project', {}, app);
  for (let i = 1; i <= 18; i++) await task(`child ${i}`, { parentTaskId: top.id }, app);
  return top;
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Handle', urn: 'handle10066.example' } });
  userId = (await db.user.create({ data: { handle: 'handle10066-member' } })).id;
  outsiderId = (await db.user.create({ data: { handle: 'handle10066-outsider' } })).id;
  appId = (await db.app.create({ data: { organizationId: org.id, name: 'Handle', urn: 'handle10066.example:app' } })).id;
  otherAppId = (await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: 'handle10066.example:other' } })).id;
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  await db.appMember.create({ data: { appId: otherAppId, userId, role: 'member' } });
  parent = await tree();
});

const childHandles = (n: number[]) => n.map((i) => `${parent.handle}.${i}`);

it('a handle text under a parent returns that child and the ones whose handle contains it, with the real total', async () => {
  const p = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1` });
  // AT<n>.1 and AT<n>.10 to AT<n>.18: ten rows.
  expect(handles(p.items)).toEqual(childHandles([1, 10, 11, 12, 13, 14, 15, 16, 17, 18]));
  expect(p.total).toBe(10);
  expect(p.hasMore).toBe(false);
});

it('the match is on the whole set before paging: total counts every match and the pages walk them once', async () => {
  const first = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 4, offset: 0 });
  expect(first.total).toBe(10);
  expect(first.items).toHaveLength(4);
  expect(first.hasMore).toBe(true);
  const seen = [...first.items];
  for (let offset = 4; offset < 10; offset += 4) seen.push(...(await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 4, offset })).items);
  expect(handles(seen)).toEqual(childHandles([1, 10, 11, 12, 13, 14, 15, 16, 17, 18]));
  // A page past the end is empty and still states the real total.
  const past = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 4, offset: 40 });
  expect(past.items).toEqual([]);
  expect(past.total).toBe(10);
  expect(past.hasMore).toBe(false);
  // The last partial page (offset 8 of 10, limit 4) holds the two remaining rows and says there is no more.
  const last = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 4, offset: 8 });
  expect(last.items).toHaveLength(2);
  expect(last.hasMore).toBe(false);
});

it('an exactly full last page says there is no more (the comparison is `>` the page size, not `>=`, #10143)', async () => {
  const all = childHandles([1, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  // Ten matches: a page of 5 at offset 5 is the last page and it is exactly full.
  const last = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 5, offset: 5 });
  expect(last.items).toHaveLength(5);
  expect(last.total).toBe(10);
  expect(last.hasMore).toBe(false);
  // The first of the two full pages still says there is more, and one page of exactly ten is both first and last.
  expect((await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 5, offset: 0 })).hasMore).toBe(true);
  const whole = await page({ parentTaskRef: parent.id, text: `${parent.handle}.1`, limit: 10 });
  expect(handles(whole.items)).toEqual(all);
  expect(whole.hasMore).toBe(false);
});

it('matches case-insensitively and by a fragment of the handle', async () => {
  const lower = await page({ parentTaskRef: parent.id, text: `${parent.handle}.18`.toLowerCase() });
  expect(handles(lower.items)).toEqual(childHandles([18]));
  expect(lower.total).toBe(1);
  // The child number alone is part of the handle: ".7" is AT<n>.7 only (no AT<n>.7x child exists).
  expect(handles((await page({ parentTaskRef: parent.id, text: '.7' })).items)).toEqual(childHandles([7]));
});

it('still matches the title and the description', async () => {
  await task('Fix the Login Page', { parentTaskId: parent.id });
  await task('Other', { parentTaskId: parent.id, description: 'the LOGIN flow' });
  const p = await page({ parentTaskRef: parent.id, text: 'login' });
  expect(p.items.map((i) => i.title).sort()).toEqual(['Fix the Login Page', 'Other']);
  expect(p.total).toBe(2);
});

it('is ANDed with the other filters: a handle text and a status that the row does not have match nothing', async () => {
  const started = await task('going', { parentTaskId: parent.id, status: 'started', assigneeUserId: userId, assignedAt: new Date(), startedAt: new Date() });
  const p = await page({ parentTaskRef: parent.id, text: `${parent.handle}.`, status: ['STARTED'] });
  expect(p.items.map((i) => i.id)).toEqual([started.id]);
  expect(p.total).toBe(1);
  // A task under another parent, whose handle does not contain the text, in each status the row asks for: the row fails if `text` is dropped
  // (two STARTED rows then; a CANCELLED row where none existed before, #10143).
  const elsewhere = await task('Elsewhere');
  const foreign = await task('also going', { parentTaskId: elsewhere.id, status: 'started', assigneeUserId: userId, assignedAt: new Date(), startedAt: new Date() });
  const dropped = await task('dropped', { parentTaskId: elsewhere.id, status: 'cancelled', cancelledAt: new Date() });
  for (const t of [foreign, dropped]) {
    expect(t.handle).toBeTruthy(); // present: the precondition below is not vacuous on a null handle
    expect(t.handle!.includes(`${parent.handle}.`)).toBe(false);
  }
  // Nothing under the parent is cancelled, so 0 here is the text at work: a cancelled task exists in the App, and without the text it is found.
  expect((await page({ text: `${parent.handle}.1`, status: ['CANCELLED'] })).total).toBe(0);
  expect((await page({ status: ['CANCELLED'] })).items.map((i) => i.id)).toEqual([dropped.id]);
  const startedMatchingText = await page({ text: `${parent.handle}.`, status: ['STARTED'] });
  expect(startedMatchingText.items.map((i) => i.id)).toEqual([started.id]);
  expect(startedMatchingText.total).toBe(1);
  expect((await page({ status: ['STARTED'] })).total).toBe(2);
});

it('LIKE wildcards in the input stay literal: % and _ match no handle', async () => {
  expect((await page({ parentTaskRef: parent.id, text: '%' })).total).toBe(0);
  expect((await page({ parentTaskRef: parent.id, text: '_' })).total).toBe(0);
  expect((await page({ parentTaskRef: parent.id, text: `${parent.handle}_1` })).total).toBe(0);
  expect((await page({ parentTaskRef: parent.id, text: `${parent.handle}%` })).total).toBe(0);
  expect((await page({ parentTaskRef: parent.id, text: '\\' })).total).toBe(0);
});

it('inside the read gate: a non-participant is refused as for an absent App, with a handle text, valid or not', async () => {
  for (const text of [`${parent.handle}.1`, '', 'x'.repeat(201)]) {
    await expect(page({ parentTaskRef: parent.id, text }, outsider())).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    await expect(list({ text }, outsider())).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
  }
});

it('AT0, the platform\'s bookkeeping row, is never listed or counted, whatever the handle text', async () => {
  const zeroId = await ensureProjectZero(db, appId, { userId });
  const under = await task('no project', { parentTaskId: zeroId });
  expect(under.handle).toBe('AT0.1');
  for (const run of [() => page({ text: 'AT0' }), () => page({ text: 'at0', limit: 1 })]) {
    const p = await run();
    expect(p.items.map((i) => i.handle)).toEqual(['AT0.1']); // the task under AT0, never AT0 itself
    expect(p.total).toBe(1);
  }
  expect((await list({ text: 'AT0' })).map((i) => i.handle)).toEqual(['AT0.1']);
  expect((await page({ text: 'AT0', limit: 0 })).total).toBe(1);
});

it('another App\'s task with the same handle text is neither listed nor counted', async () => {
  const other = await tree(otherAppId);
  expect(other.handle).toBe(parent.handle); // the same handle in another App
  const p = await page({ text: `${parent.handle}.1` });
  expect(p.total).toBe(10);
  expect(p.items).toHaveLength(10); // `every` and `some` below pass on an empty array (#10143)
  const ids = new Set((await db.agentTask.findMany({ where: { appId: otherAppId }, select: { id: true } })).map((r) => r.id));
  expect(p.items.some((i) => ids.has(i.id))).toBe(false);
  const own = new Set((await db.agentTask.findMany({ where: { appId }, select: { id: true } })).map((r) => r.id));
  expect(p.items.every((i) => own.has(i.id))).toBe(true); // every listed id belongs to the App
});

it('the list and the page agree on the handle text, through GraphQL as well', async () => {
  const api = new ApolloServer<Context>({ typeDefs, resolvers });
  await api.start();
  try {
    const r = await api.executeOperation({
      query: 'query($app:ID!,$p:ID,$t:String){agentTasksPage(appRef:$app,parentTaskRef:$p,text:$t){total items{handle}} agentTasks(appRef:$app,parentTaskRef:$p,text:$t){handle}}',
      variables: { app: appId, p: parent.id, t: `${parent.handle}.1` },
    }, { contextValue: ctx() });
    if (r.body.kind !== 'single') throw new Error('unexpected body');
    expect(r.body.singleResult.errors).toBeUndefined();
    const data = r.body.singleResult.data as any;
    expect(data.agentTasksPage.total).toBe(10);
    expect(handles(data.agentTasksPage.items)).toEqual(childHandles([1, 10, 11, 12, 13, 14, 15, 16, 17, 18]));
    expect(handles(data.agentTasks)).toEqual(handles(data.agentTasksPage.items));
  } finally { await api.stop(); }
});
