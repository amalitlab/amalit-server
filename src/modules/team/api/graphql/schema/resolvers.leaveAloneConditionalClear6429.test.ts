/**
 * #6429 (follows #4224): `setWorkerLeaveAlone` can clear conditionally. A clear that names `expectedLeaveAloneAt`
 * (the `at` of the mark the caller means to remove) is refused with WORKER_LEAVE_ALONE_CHANGED when the mark now on
 * the worker is another one, so a rollback cannot erase a mark a manager set after it. Omitting the field keeps the
 * unconditional clear byte for byte. The refusal is judged after the permission and retired refusals (a caller who
 * does not manage the App learns nothing about the mark) and before any write.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';

const M = resolvers.Mutation as any;

let admin: { id: string };
let member: { id: string };
let outsider: { id: string };
let app: { id: string };
let worker: { id: string };

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const call = (leaveAlone: boolean, extra: Record<string, unknown> = {}, userId = admin.id) =>
  M.setWorkerLeaveAlone({}, { input: { worker: worker.id, leaveAlone, ...extra } }, ctx(userId)) as Promise<{
    leaveAlone: boolean; reason: string | null; by: string | null; at: Date | null;
  }>;
const iso = (d: Date | null) => d!.toISOString();

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    return e as GraphQLError;
  }
  throw new Error('expected a refusal');
}
const code = async (p: Promise<unknown>) => (await refusal(p)).extensions.code;

/** Everything a refused clear must leave alone: the worker's mark columns, and every team event of the App. */
const snapshot = async () => ({
  worker: await db.worker.findUnique({
    where: { id: worker.id },
    select: { leaveAlone: true, leaveAloneReason: true, leaveAloneBy: true, leaveAloneAt: true },
  }),
  events: await db.agentTeamEvent.count({ where: { appId: app.id } }),
});

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { id: generateId(), name: 'la', urn: `la6429-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { id: generateId(), githubId: 64_290_000 + k * 1000 + (n % 1000), githubUsername: `la-${name}-${n}`, handle: `la-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  admin = await u(1, 'admin');
  member = await u(2, 'member');
  outsider = await u(3, 'outsider');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Coordinator' }, ctx(admin.id))).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: 'Ada', slug: 'ada', heldByUserId: member.id, heldAt: new Date() },
    select: { id: true },
  });
});

describe('#6429: a conditional clear', () => {
  it('a clear naming an OLD mark after the mark was replaced is refused, and nothing changes', async () => {
    const first = await call(true, { reason: 'one' });
    await sleep(5);
    const second = await call(true, { reason: 'two' });
    expect(second.at!.getTime()).toBeGreaterThan(first.at!.getTime());
    const before = await snapshot();

    const err = await refusal(call(false, { expectedLeaveAloneAt: iso(first.at) }));
    expect(err.extensions.code).toBe('WORKER_LEAVE_ALONE_CHANGED');

    expect(await snapshot()).toEqual(before);
    expect(before.worker).toMatchObject({ leaveAlone: true, leaveAloneReason: 'two' });
  });

  it('a clear naming the CURRENT mark clears it, with its one event', async () => {
    await call(true, { reason: 'one' });
    await sleep(5);
    const second = await call(true, { reason: 'two' });
    const events = (await snapshot()).events;

    const out = await call(false, { expectedLeaveAloneAt: iso(second.at) });
    expect(out).toMatchObject({ leaveAlone: false, reason: null, by: null, at: null });
    expect((await snapshot()).worker).toMatchObject({ leaveAlone: false, leaveAloneAt: null });
    expect((await snapshot()).events).toBe(events + 1);
  });

  it('a clear without the field behaves as today: it removes whatever mark is there', async () => {
    await call(true, { reason: 'one' });
    await sleep(5);
    await call(true, { reason: 'two' });
    const out = await call(false);
    expect(out.leaveAlone).toBe(false);
    expect((await snapshot()).worker).toMatchObject({ leaveAlone: false, leaveAloneAt: null });
  });

  it('an already unmarked worker: a clear naming a mark answers unchanged, writes and records nothing', async () => {
    const first = await call(true);
    await call(false);
    const before = await snapshot();
    const out = await call(false, { expectedLeaveAloneAt: iso(first.at) });
    expect(out).toMatchObject({ leaveAlone: false, reason: null, by: null, at: null });
    expect(await snapshot()).toEqual(before);
  });

  it('the field is accepted only on a clear: BAD_USER_INPUT on a mark', async () => {
    const first = await call(true);
    expect(await code(call(true, { expectedLeaveAloneAt: iso(first.at) }))).toBe('BAD_USER_INPUT');
  });

  it('a value that is not a timestamp is BAD_USER_INPUT', async () => {
    await call(true);
    expect(await code(call(false, { expectedLeaveAloneAt: 'not-a-time' }))).toBe('BAD_USER_INPUT');
  });

  it('a stale expected mark is judged AFTER the permission and retired refusals', async () => {
    const first = await call(true, { reason: 'one' });
    await sleep(5);
    await call(true, { reason: 'two' });
    const stale = { expectedLeaveAloneAt: iso(first.at) };
    // A participant who does not manage the App, and one who is not a participant at all.
    expect(await code(call(false, stale, member.id))).toBe('WORKER_LEAVE_ALONE_NOT_PERMITTED');
    expect(await code(call(false, stale, outsider.id))).toBe('WORKER_NOT_FOUND');
    // A retired worker answers WORKER_RETIRED, not CHANGED.
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    expect(await code(call(false, stale))).toBe('WORKER_RETIRED');
  });
});

describe('#6429 ruling: a mark replaced directly gets a later time than the mark it replaces', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('with the clock held constant, the replacement is later, so a stale clear is refused and the new mark stays', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T18:00:00.000Z'));
    const first = await call(true, { reason: 'one' });
    const second = await call(true, { reason: 'two' });
    expect(second.at!.getTime()).toBeGreaterThan(first.at!.getTime());
    expect(second.at!.getTime() - first.at!.getTime()).toBe(1);
    const before = await snapshot();

    expect(await code(call(false, { expectedLeaveAloneAt: iso(first.at) }))).toBe('WORKER_LEAVE_ALONE_CHANGED');
    expect(await snapshot()).toEqual(before);
    expect(before.worker).toMatchObject({ leaveAlone: true, leaveAloneReason: 'two' });
  });

  it('a clock that stepped back still yields a later time than the old mark', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T18:00:10.000Z'));
    const first = await call(true, { reason: 'one' });
    vi.setSystemTime(new Date('2026-12-14T18:00:05.000Z'));
    const second = await call(true, { reason: 'two' });
    expect(second.at!.getTime()).toBe(first.at!.getTime() + 1);
  });

  it('a mark on an unmarked worker keeps the current time (no bump)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-12-14T18:00:00.000Z');
    vi.setSystemTime(now);
    const first = await call(true, { reason: 'one' });
    expect(first.at!.getTime()).toBe(now.getTime());
  });
});

describe('#6485: expectedLeaveAloneAt through the schema', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
  const SET = `mutation Set($input: SetWorkerLeaveAloneInput!) { setWorkerLeaveAlone(input: $input) { leaveAlone at } }`;

  const send = async (leaveAlone: boolean, extra: Record<string, unknown> = {}) => {
    const res = await server.executeOperation(
      { query: SET, variables: { input: { worker: worker.id, leaveAlone, ...extra } } },
      { contextValue: ctx(admin.id) },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
    // Through JSON, as a client receives it.
    return JSON.parse(JSON.stringify(res.body.singleResult)) as {
      data?: { setWorkerLeaveAlone: { leaveAlone: boolean; at: string | null } } | null;
      errors?: { message: string; extensions?: Record<string, unknown> }[];
    };
  };

  it('the "at" of a mark, sent back as a variable, clears that mark', async () => {
    const marked = await send(true);
    expect(marked.errors).toBeUndefined();
    const at = marked.data!.setWorkerLeaveAlone.at!;
    const stored = (await snapshot()).worker!.leaveAloneAt!;
    expect(at).toBe(stored.toISOString());

    const cleared = await send(false, { expectedLeaveAloneAt: at });
    expect(cleared.errors).toBeUndefined();
    expect(cleared.data!.setWorkerLeaveAlone).toEqual({ leaveAlone: false, at: null });
    expect((await snapshot()).worker).toMatchObject({ leaveAlone: false, leaveAloneAt: null });
  });

  it('a malformed timestamp is refused as the variable is read, BAD_USER_INPUT, and nothing changes', async () => {
    await send(true);
    const before = await snapshot();

    const out = await send(false, { expectedLeaveAloneAt: 'not-a-time' });
    expect(out.data).toBeUndefined();
    expect(out.errors).toHaveLength(1);
    expect(out.errors![0].extensions).toEqual({ code: 'BAD_USER_INPUT', inputRefusal: 'VARIABLE_COERCION' });
    // formatGraphQLError replaces graphql-js's message, which echoes the value sent: this is all a client reads.
    expect(out.errors![0].message).toBe('Invalid GraphQL variable input.');
    expect(await snapshot()).toEqual(before);
  });
});
