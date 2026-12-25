/**
 * #8390 (BLIND P2 on 8ac427d7): an ask for an agent holder and an install of the same agent serialize on ONE advisory key
 * (`grant-request-install:<app>:<agent>`, installRequests.ts), and both take their authority anchors before it. Pinned two ways:
 * the key itself (an ask waits behind a holder of it, then answers), and the race (an ask and the real install door at once never
 * deadlock and never leave two pending grants for one (holder, action, values)).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { lockWaitersBehind } from '../../../../shared/test/lockWait.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { grantCreateMutations } from '../../api/graphql/schema/resolvers.grantCreate.js';
import { upsertPlatformActions } from './actions.js';

vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
beforeAll(() => { vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true'); });
afterAll(() => { vi.unstubAllEnvs(); });

const M = resolvers.Mutation as any;
const ctxOf = (userId: string): Context => ({ db, userId, roles: ['READER'], clientId: `user:${userId}` }) as Context;
let orgId: string; let orgUrn: string; let admin: string; let appId: string;

async function agentWithRequest(slug: string) {
  const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}-system` } });
  const a = await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: slug, urn: `${orgUrn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
  await createDbAgentOrgGrant(db, orgId, a.id);
  const entry = (await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'processes:daily', name: 'd', content: 'x' } })).id;
  await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'grant-requests:daily', name: 'r', content: 'Needs to schedule daily', objectType: 'grant-request', properties: { action: 'schedule.create', values: { entryNode: entry } } } });
  return { id: a.id, entry };
}
const ask = (agentId: string, entry: string) => (grantCreateMutations.createGrant as any)(null, {
  input: { appRef: appId, action: 'schedule.create', values: { entryNode: entry }, holderKind: 'AGENT', holderRef: agentId, reason: 'asked' },
}, ctxOf(admin)).then((g: any) => ({ id: g.id as string }), (e: any) => ({ code: e.extensions?.code as string }));
const pending = (agentId: string) => db.$queryRawUnsafe<Array<{ id: string }>>('SELECT id FROM grants WHERE agent_id = $1 AND activated_at IS NULL AND revoked_at IS NULL', agentId);

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { id: generateId(), name: 'o8390', urn: `o8390-${sfx}.example` } });
  orgId = org.id; orgUrn = org.urn;
  admin = (await db.user.create({ data: { id: generateId(), handle: `adm-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { id: generateId(), name: 'A', urn: `${orgUrn}:a`, organizationId: orgId } })).id;
});

describe('#8390 an ask for an agent holder and an install share one lock', () => {
  it('an ask waits behind a holder of the install key, then answers once it is released', async () => {
    const a = await agentWithRequest('team');
    await db.appAgent.create({ data: { appId, agentId: a.id } });
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let holding!: (pid: number) => void;
    const holdingP = new Promise<number>((r) => { holding = r; });
    const blocker = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`grant-request-install:${appId}:${a.id}`}))`;
      holding((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
      await held;
    }, { timeout: 30_000 });
    try {
      const pid = await holdingP;
      const p = ask(a.id, a.entry);
      let waited = false;
      for (let i = 0; i < 400 && !waited; i++) {
        await new Promise((r) => setTimeout(r, 25));
        waited = (await lockWaitersBehind(db, pid)).size > 0;
      }
      expect(waited, 'the ask waited on the install key').toBe(true);
      release();
      await blocker;
      expect(await p).toMatchObject({ id: expect.any(String) });
    } finally { release(); await blocker.catch(() => undefined); }
    expect(await pending(a.id)).toHaveLength(1);
  });

  it('an ask racing the real install door never deadlocks and never leaves two pending grants', async () => {
    for (let round = 0; round < 6; round++) {
      const a = await agentWithRequest(`race${round}`);
      const [asked, installed] = await Promise.all([ask(a.id, a.entry), M.installAgentIntoApp(null, { appRef: appId, agentRef: a.id }, ctxOf(admin))]);
      expect(installed, `round ${round}`).toBeDefined();
      // Before the install commits the agent is not installed here, so the ask is refused as any holder it may not name; after, it answers the twin.
      if ('code' in asked) expect(asked.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
      expect((await pending(a.id)).length, `round ${round}`).toBeLessThanOrEqual(1);
      if (!('code' in asked)) expect((await pending(a.id)).map((r) => r.id)).toEqual([asked.id]);
    }
  });
});
