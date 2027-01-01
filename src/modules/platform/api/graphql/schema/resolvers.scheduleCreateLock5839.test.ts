/**
 * #5839 (the purge's blind seat, F2): `agent_schedules.agent_id` has no foreign key, so a schedule create must take part
 * in the lock protocol the purge relies on. The create takes the Agent's row FOR SHARE (the webhook door's
 * authorized transaction) and re-resolves the installed Agent on that transaction. A purge holds the row FOR UPDATE
 * and refuses an installed Agent, so the two serialize: whichever commits second sees the first.
 *
 * The pin holds the Agent's row FOR UPDATE, as the purge does, and uninstalls the Agent under it. The create must wait
 * for that lock and then refuse. Unlocked, the create's install check passes before the uninstall commits and the
 * schedule is written for an Agent that is no longer installed (and could be purged).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';


const M = resolvers.Mutation as any;
let orgId: string;
let appId: string;
let adminId: string;
let agentId: string;

const ctx = (): Context => ({ workerCredential: null, db, roles: ['READER'], userId: adminId });

/** How many backends of this database wait on a row or transaction lock. */
async function lockWaiters(): Promise<number> {
  const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  return Number(n);
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 's5839', urn: 's5839' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 's5839-app', urn: 's5839::s5839-app' } })).id;
  adminId = (await db.user.create({ data: { githubId: 5839, githubUsername: 's5839-admin', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'alpha-sys', urn: 's5839:alpha-sys', organizationId: orgId } });
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'alpha', urn: 's5839:alpha', organizationId: orgId, systemMemoryId: mem.id } })).id;
  await serveAgentBootPrompt(db, agentId, 'You are alpha.');
  await db.appAgent.create({ data: { appId, agentId } as never });
});

describe('#5839 F2: a schedule create serializes with a purge on the Agent row', () => {
  it('waits for a holder of the Agent row FOR UPDATE, then refuses the Agent uninstalled under it; nothing written', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockTaken = new Promise<void>((r) => { locked = r; });
    // #8875: the uninstall here is a raw row delete. A real uninstall locks the App row before it deletes (and its exclusive anchor waits for this door's shared one), and the uninstall trigger would now take that lock inside the delete, behind the waiter's FOR SHARE. With the App's main Agent cleared first, the trigger writes nothing and the race stays the one this test pins.
    await db.app.update({ where: { id: appId }, data: { mainAgentId: null } });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} FOR UPDATE`;
      locked();
      await held;
      await tx.appAgent.deleteMany({ where: { appId, agentId } });
    }, { timeout: 30_000 });
    let create: Promise<unknown> | undefined;
    let waiting = 0;
    try {
      await lockTaken;
      create = M.createAgentSchedule({}, {
        input: { appRef: appId, agentRef: agentId, name: 'nightly', cron: '0 6 * * *', entryNodeUrn: 's5839::mem::tasks:go' },
      }, ctx()).then(() => 'RESOLVED', (e: any) => e?.extensions?.code ?? e?.message);
      for (let i = 0; i < 120 && waiting < 1; i++) {
        waiting = await lockWaiters();
        if (waiting < 1) await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      release();
      await holder;
    }
    expect(waiting, 'the create must wait on the Agent row the purge holds').toBe(1);
    expect(await create).toBe('BAD_USER_INPUT');
    expect(await db.agentSchedule.count()).toBe(0);
  }, 20_000);
});
