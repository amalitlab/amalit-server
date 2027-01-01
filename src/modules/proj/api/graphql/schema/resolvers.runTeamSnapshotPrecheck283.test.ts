/** hadron-internal#283: the team snapshot grant doors judge the manager on the pooled connection before taking the App's locks; the in-transaction gate still decides. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let orgId: string, appId: string, triggerId: string, grantId: string;
let manager: string, member: string, outsider: string;
const ctx = (userId: string, database: unknown = db): Context => ({ db: database, userId, roles: ['READER'], workerCredential: null } as unknown as Context);
const M = resolvers.Mutation as Record<string, (...args: any[]) => Promise<any>>;
const Q = resolvers.Query as Record<string, (...args: any[]) => Promise<any>>;

const doors = {
  set: (c: Context) => M.setAutomationTeamSnapshotGrant!({}, { appRef: appId, triggerKind: 'SCHEDULE', triggerId }, c),
  get: (c: Context) => Q.automationTeamSnapshotGrant!({}, { id: grantId }, c),
};
/** What each door answers a caller who does not manage the App: the mutation's FORBIDDEN, the query's one NOT_FOUND. */
const refusal = { set: 'FORBIDDEN', get: 'NOT_FOUND' } as const;

/** Run `call` while another transaction holds the App row exclusively (a revoker); 'BLOCKED' if it queues behind it. */
async function underRevoker(call: () => Promise<unknown>): Promise<any> {
  let release!: () => void, locked!: () => void;
  const hold = new Promise<void>((r) => { release = r; }), ready = new Promise<void>((r) => { locked = r; });
  const revoker = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM apps WHERE id = ${appId} FOR UPDATE`;
    locked();
    await hold;
  }, { timeout: 30_000 });
  await ready;
  try {
    const pending = call().then(() => 'ALLOWED' as const, (e: unknown) => e);
    return await Promise.race([pending, new Promise((r) => setTimeout(() => r('BLOCKED'), 2000))]);
  } finally {
    release();
    await revoker;
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Precheck', urn: `precheck-${generateId().toLowerCase()}.example` } });
  orgId = org.id;
  const user = async () => (await db.user.create({ data: { handle: `pc-${generateId()}`, roles: ['READER'] } })).id;
  [manager, member, outsider] = await Promise.all([user(), user(), user()]);
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'CONTRIBUTOR' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId, name: 'Snapshot automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:precheck283.example:flows:report' } })).id;
  grantId = (await db.appAutomationTeamSnapshotGrant.create({ data: { appId, triggerKind: 'SCHEDULE', triggerId, grantedBy: manager } })).id;
});

describe.each(Object.entries(doors))('%s door: a refused caller takes no lock on the App', (name, door) => {
  const callers = { 'a signed-in stranger': () => outsider, 'an organization member who does not manage the App': () => member };
  it.each(Object.entries(callers))('%s is refused while a revoker holds the App row, with the refusal the free row gives', async (_who, who) => {
    const free = await door(ctx(who())).then(() => 'ALLOWED', (e: any) => e);
    expect(free).toMatchObject({ extensions: { code: refusal[name as keyof typeof refusal] } });
    const held = await underRevoker(() => door(ctx(who())));
    expect(held).not.toBe('BLOCKED');
    expect(held).toMatchObject({ message: free.message, extensions: { code: free.extensions.code } });
  });
});

describe.each(Object.entries(doors))('%s door: an admitted manager is not refused', (_name, door) => {
  it('answers the manager', async () => {
    const answer = await door(ctx(manager));
    expect(answer).toMatchObject({ appId });
  });
});

/** The first pass never decides: a manager it admits is judged again in the transaction, so a role removed in between refuses. */
describe.each(Object.entries(doors))('%s door: the in-transaction gate stays the authority', (name, door) => {
  it('refuses a manager whose role ends after the first pass', async () => {
    // The role ends when the transaction takes its row lock on the App: after the first pass, before the gate in the transaction.
    let revoked = false;
    const text = (q: unknown) => JSON.stringify((q as any)?.strings ?? (q as any)?.sql ?? q);
    const revoking = new Proxy(db, { get: (target, prop, recv) => prop !== '$transaction' ? Reflect.get(target, prop, recv)
      : (cb: (tx: any) => Promise<unknown>, ...rest: unknown[]) => (target as any).$transaction((tx: any) => cb(new Proxy(tx, { get: (t2, p2, r2) => {
        const v = Reflect.get(t2, p2, r2);
        if ((p2 !== '$queryRaw' && p2 !== '$executeRaw') || typeof v !== 'function') return v;
        return async (q: unknown, ...a: unknown[]) => {
          if (!revoked && /FROM apps WHERE id = .*FOR SHARE/i.test(text(q).replace(/\\n|","/g, ' '))) { revoked = true; await db.orgMember.deleteMany({ where: { organizationId: orgId, userId: manager } }); }
          return v.call(t2, q, ...a);
        };
      } })), ...rest) });
    await expect(door(ctx(manager, revoking))).rejects.toMatchObject({ extensions: { code: refusal[name as keyof typeof refusal] } });
    expect(revoked).toBe(true); // the role really ended between the first pass and the gate
  });
});
