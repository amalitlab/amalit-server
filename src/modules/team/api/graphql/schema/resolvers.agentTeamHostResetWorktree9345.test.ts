/**
 * amalit-server#9345 (server half of amalit-cli#4631): a per-host "reset worktree on start" setting on the host's
 * platform record (`AgentTeamHost.resetWorktreeOnStart`, nullable; null and false both mean OFF).
 *
 * Spec: hrn:node:hadronmemory.com:specs:cor:agt:070:06 (a host MAY bring a worker's existing worktree back to a clean base
 * when it starts the worker) and cor:agt:070:01 (the host's record carries its settings). Victor's FIT (issuecomment-8181009979)
 * binds four points: (1) a host removed and joined again starts with it OFF; (2) `host.updated` records the setting with its
 * old and new value; (3) only whoever manages the App sets it, never a host key; (4) a setting the host cannot read counts as off.
 * Point 4 and a stale `reset_on_start` in `host.yaml` belong to amalit-cli#4631.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

const ctx = (userId?: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra }) as Context;
async function refusal(p: Promise<unknown>): Promise<{ code?: string; message?: string; extensions?: Record<string, unknown> }> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    return { code: g.extensions?.code as string, message: g.message, extensions: g.extensions as Record<string, unknown> };
  }
  return {};
}
const code = async (p: Promise<unknown>) => (await refusal(p)).code;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let manager: { id: string };
let member: { id: string };

const keyCtx = (keyId: string, appId = app.id): Context => ({ workerCredential: null, db, appId, appKeyId: keyId, organizationId: org.id, roles: [] }) as Context;

const join = (input: Record<string, unknown>, c: Context = ctx(manager.id)) =>
  M.joinAgentTeamHost({}, { input: { appRef: app.id, ...input } }, c);
/**
 * An update, then a 5 ms gap (#9531): `updatedEvents()` orders by `createdAt`, so no two updates may share a millisecond, or the
 * order falls back to the random id and the positional reads below flake.
 */
const update = async (input: Record<string, unknown>, c: Context = ctx(manager.id)) => {
  try {
    return await M.updateAgentTeamHost({}, { input: { appRef: app.id, ...input } }, c);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const remove = (input: Record<string, unknown>, c: Context = ctx(manager.id)) =>
  M.removeAgentTeamHost({}, { input: { appRef: app.id, ...input } }, c);
const host = (hostId: string, c: Context) => Q.agentTeamHost({}, { appRef: app.id, hostId }, c);
const keyIdOf = async (rawKey: string) => (await db.appKey.findUniqueOrThrow({ where: { keyHash: hashAppKey(rawKey) }, select: { id: true } })).id;
const stored = (hostId: string) => db.agentTeamHost.findUniqueOrThrow({ where: { appId_hostId: { appId: app.id, hostId } } });
const updatedEvents = async () =>
  (await db.agentTeamEvent.findMany({ where: { appId: app.id, type: 'host.updated' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })).map((e) => e.payload as Record<string, any>);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Hosts', urn: `teamhost9345-${n}.example` }, select: { id: true, urn: true } });
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `th9345-${name}-${n}`, roles: ['READER'] }, select: { id: true } });
  manager = await u(91, 'manager');
  member = await u(93, 'member');
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
});

describe('#9345 resetWorktreeOnStart', () => {
  it('is off for a host that never set it: null on a fresh and on a pre-existing row, and the old fields read as before', async () => {
    const { host: joined } = await join({ hostId: 'mac1', label: 'Mac' });
    expect(joined).toMatchObject({ hostId: 'mac1', label: 'Mac', pollIntervalSeconds: null, deliveryEnabled: null, resetWorktreeOnStart: null });
    // A row written before the column existed: raw insert naming none of the new column.
    await db.$executeRaw`INSERT INTO agent_team_hosts (id, app_id, host_id, label) VALUES (${generateId()}, ${app.id}, 'old1', 'Old')`;
    expect((await stored('old1')).resetWorktreeOnStart).toBeNull();
    // Setting an old field leaves the new one alone, and the reverse.
    await update({ hostId: 'mac1', deliveryEnabled: false });
    expect(await stored('mac1')).toMatchObject({ deliveryEnabled: false, resetWorktreeOnStart: null });
  });

  it('a manager sets it, true then false then null; an unrelated member cannot, and the row is unchanged', async () => {
    await join({ hostId: 'mac1' });
    expect(await update({ hostId: 'mac1', resetWorktreeOnStart: true })).toMatchObject({ resetWorktreeOnStart: true });
    expect((await stored('mac1')).resetWorktreeOnStart).toBe(true);
    expect(await code(update({ hostId: 'mac1', resetWorktreeOnStart: false }, ctx(member.id)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect((await stored('mac1')).resetWorktreeOnStart).toBe(true);
    expect(await update({ hostId: 'mac1', resetWorktreeOnStart: false })).toMatchObject({ resetWorktreeOnStart: false });
    expect(await update({ hostId: 'mac1', resetWorktreeOnStart: null })).toMatchObject({ resetWorktreeOnStart: null });
  });

  it('the host\'s own key reads it and cannot set it', async () => {
    const key = await keyIdOf((await join({ hostId: 'mac1' })).rawKey);
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    expect(await host('mac1', keyCtx(key))).toMatchObject({ hostId: 'mac1', resetWorktreeOnStart: true });
    expect(await code(update({ hostId: 'mac1', resetWorktreeOnStart: false }, keyCtx(key)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect((await stored('mac1')).resetWorktreeOnStart).toBe(true);
  });

  it('host.updated records the setting with its old and new value, only for what changed, and never the label', async () => {
    await join({ hostId: 'mac1', label: 'Mac' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    await update({ hostId: 'mac1', resetWorktreeOnStart: false, deliveryEnabled: false });
    await update({ hostId: 'mac1', label: 'Studio' });
    const [first, second, third] = await updatedEvents();
    expect(first).toMatchObject({ hostId: 'mac1', changes: { resetWorktreeOnStart: { old: null, new: true } } });
    expect(second).toMatchObject({ hostId: 'mac1', changes: { resetWorktreeOnStart: { old: true, new: false }, deliveryEnabled: { old: null, new: false } } });
    expect(Object.keys(second.changes).sort()).toEqual(['deliveryEnabled', 'resetWorktreeOnStart']);
    // A change of the label alone records no setting change, and no event carries the label text.
    expect(third.changes).toEqual({});
    expect(JSON.stringify([first, second, third])).not.toContain('Studio');
  });

  it('a host removed and joined again starts with it OFF; joining a live host again with replace keeps it', async () => {
    await join({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    await join({ hostId: 'mac1', replace: true });
    expect((await stored('mac1')).resetWorktreeOnStart).toBe(true);
    await remove({ hostId: 'mac1' });
    const back = await join({ hostId: 'mac1' });
    expect(back.host.resetWorktreeOnStart).toBeNull();
    expect((await stored('mac1')).resetWorktreeOnStart).toBeNull();
  });

  it('an update that omits it keeps the stored value', async () => {
    await join({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    await update({ hostId: 'mac1', label: 'Mac2' });
    expect((await stored('mac1')).resetWorktreeOnStart).toBe(true);
  });

  it('a no-op update and one repeating the current value record no change', async () => {
    await join({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    await update({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true });
    // null over a never-set setting is no change either.
    await update({ hostId: 'mac1', deliveryEnabled: null });
    const events = await updatedEvents();
    expect(events.map((e) => e.changes)).toEqual([{ resetWorktreeOnStart: { old: null, new: true } }, {}, {}, {}]);
  });

  it('clearing a setting to null records new: null', async () => {
    await join({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true, pollIntervalSeconds: 30 });
    await update({ hostId: 'mac1', resetWorktreeOnStart: null, pollIntervalSeconds: null });
    const [, cleared] = await updatedEvents();
    expect(cleared.changes).toEqual({ resetWorktreeOnStart: { old: true, new: null }, pollIntervalSeconds: { old: 30, new: null } });
  });

  it('a refused update leaves no host.updated event and no change to the row', async () => {
    const key = await keyIdOf((await join({ hostId: 'mac1' })).rawKey);
    expect(await code(update({ hostId: 'mac1', resetWorktreeOnStart: true }, ctx(member.id)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect(await code(update({ hostId: 'mac1', resetWorktreeOnStart: true }, keyCtx(key)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect(await code(update({ hostId: 'mac1', pollIntervalSeconds: 0, resetWorktreeOnStart: true }))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
    expect(await code(update({ hostId: 'nosuch', resetWorktreeOnStart: true }))).toBe('HOST_NOT_FOUND');
    expect(await updatedEvents()).toEqual([]);
    expect(await stored('mac1')).toMatchObject({ resetWorktreeOnStart: null, pollIntervalSeconds: null });
  });

  it('a removed host that joins again starts with all three settings off, not only the new one', async () => {
    await join({ hostId: 'mac1' });
    await update({ hostId: 'mac1', resetWorktreeOnStart: true, pollIntervalSeconds: 30, deliveryEnabled: false });
    await remove({ hostId: 'mac1' });
    const back = await join({ hostId: 'mac1' });
    expect(back.host).toMatchObject({ resetWorktreeOnStart: null, pollIntervalSeconds: null, deliveryEnabled: null });
    expect(await stored('mac1')).toMatchObject({ resetWorktreeOnStart: null, pollIntervalSeconds: null, deliveryEnabled: null });
  });

  it('an App key is refused before its input is judged: invalid or missing input answers NOT_PERMITTED, never BAD_ARGS', async () => {
    const key = await keyIdOf((await join({ hostId: 'mac1' })).rawKey);
    expect(await code(update({ hostId: 'mac1', pollIntervalSeconds: 0 }, keyCtx(key)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect(await code(update({ hostId: '' }, keyCtx(key)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    expect(await code(M.updateAgentTeamHost({}, { input: undefined }, keyCtx(key)))).toBe('AGENT_TEAM_HOST_NOT_PERMITTED');
    // The same invalid input from a manager is judged, so the pin above is about the order and not about valid input.
    expect(await code(update({ hostId: 'mac1', pollIntervalSeconds: 0 }))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
    expect(await code(M.updateAgentTeamHost({}, { input: undefined }, ctx(manager.id)))).toBe('BAD_AGENT_TEAM_HOST_ARGS');
  });
});
