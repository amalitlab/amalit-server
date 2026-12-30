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
import { authorityAnchorDomain } from '../../../auth/lib/auth/authorityAnchors.js';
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
    let p: Promise<unknown> | undefined;
    try {
      const pid = await holdingP;
      p = ask(a.id, a.entry);
      let waited = false;
      for (let i = 0; i < 400 && !waited; i++) {
        await new Promise((r) => setTimeout(r, 25));
        waited = (await lockWaitersBehind(db, pid)).size > 0;
      }
      expect(waited, 'the ask waited on the install key').toBe(true);
      release();
      await blocker;
      expect(await p).toMatchObject({ id: expect.any(String) });
    } finally {
      // A failed waiter check must not leave the ask running behind the next test: release the key, then settle the ask (#8518 item 3).
      release();
      await blocker.catch(() => undefined);
      if (p) await Promise.allSettled([p]);
    }
    expect(await pending(a.id)).toHaveLength(1);
  });

  // Steered: a blocker holds the App's authority anchor exclusively, both doors are started and wait on it, then it is released, so the two
  // always meet at the anchor instead of one finishing before the other starts. Which of the two takes the anchor first is the database's
  // call, so a given run may take only ONE of the two branches below (the ask refused, or the ask answering the install's grant): neither
  // start order guarantees either branch, and the test does not claim to run both; whichever ran is checked, and the second ask comes
  // after both settle (#8518 item 2).
  // What this race pins and what it does not (#8518 item 7): it does NOT fail with the grant-request-install lock dropped, because the
  // anchor blocker already serializes the two doors here. The exclusion itself is carried by the key-holding pins (the first test in this
  // file, for the agent key, and the `grant-ask` key test in resolvers.grantDuplicatePending8390.test.ts); this case pins no deadlock and
  // one pending grant once both doors have met.
  for (const first of ['ask', 'install'] as const) {
    it(`an ask and the real install door that both wait on the App anchor (${first} started first) never deadlock and leave one pending grant`, async () => {
      const a = await agentWithRequest(`race-${first}`);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let holding!: (pid: number) => void;
      const holdingP = new Promise<number>((r) => { holding = r; });
      const blocker = db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${authorityAnchorDomain('app')}), hashtext(${appId}))`;
        holding((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid);
        await held;
      }, { timeout: 30_000 });
      const waiters = async (pid: number, n: number) => {
        for (let i = 0; i < 400; i++) {
          if ((await lockWaitersBehind(db, pid)).size >= n) return;
          await new Promise((r) => setTimeout(r, 25));
        }
        throw new Error(`fewer than ${n} backends waited behind the anchor holder`);
      };
      const askP = () => ask(a.id, a.entry);
      const installP = () => M.installAgentIntoApp(null, { appRef: appId, agentRef: a.id }, ctxOf(admin));
      let asked: Awaited<ReturnType<typeof ask>>; let installed: unknown;
      const started: Array<Promise<unknown>> = [];
      try {
        const pid = await holdingP;
        const firstP = first === 'ask' ? askP() : installP();
        started.push(firstP);
        await waiters(pid, 1);
        const secondP = first === 'ask' ? installP() : askP();
        started.push(secondP);
        await waiters(pid, 2);
        expect(await pending(a.id)).toHaveLength(0); // neither has written: both are behind the anchor
        release();
        await blocker;
        [asked, installed] = first === 'ask' ? [await firstP, await secondP] : [await secondP, await firstP];
      } finally {
        // A failed waiter check must not leave either door running behind the next test: release the anchor, then settle both (#8518 item 3).
        release();
        await blocker.catch(() => undefined);
        await Promise.allSettled(started);
      }
      expect(installed).toBeDefined(); // the install succeeded whatever the ask did
      expect(await db.appAgent.count({ where: { appId, agentId: a.id } })).toBe(1);
      // Before the install commits the agent is not installed here, so the ask is refused as any holder it may not name; after, it answers the twin.
      if ('code' in asked) expect(asked.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
      // Exactly one pending grant in BOTH outcomes before the re-ask: the install wrote it from the agent's request (an ask refused before the
      // install committed wrote nothing), or the ask answered that very twin. `<= 1` would pass with the install writing no grant and the re-ask
      // creating it (#8518 item 1).
      expect(await pending(a.id), 'the install wrote the one pending grant').toHaveLength(1);
      // Both settled: the ask now answers, and the agent has exactly one pending grant, which is the one the ask names.
      const again = await ask(a.id, a.entry);
      expect(again, JSON.stringify(again)).toMatchObject({ id: expect.any(String) });
      const ids = (await pending(a.id)).map((r) => r.id);
      expect(ids).toEqual([(again as { id: string }).id]);
      if (!('code' in asked)) expect(asked.id).toBe(ids[0]);
    });
  }
});
