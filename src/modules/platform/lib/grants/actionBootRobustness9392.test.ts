/**
 * amalit-server#9392 (PR 2 of 3, follow-ups of #9298): the boot path of the action meanings stays inside its limits and reads clearly.
 *   - the deploy's write runs under an explicit transaction timeout, not Prisma's 5 s default;
 *   - an install asks `registeredDefinition` once per action name, not once per request node (the one place it runs per row);
 *   - the test fixture says what is wrong when it meets drift it did not set up.
 * `registeredDefinition` elsewhere runs once per act (grant creation, the issuer gate, the ceremony's sentence), not per row: no cache there.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAgentOrgGrant } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { ActionMeaningChangedError, PLATFORM_ACTIONS, UPSERT_TRANSACTION_TIMEOUT_MS, upsertPlatformActions } from './actions.js';
import { ensureTestAction } from '../../test/grantFixtures3668.js';

const calls = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock('./actions.js', async (orig) => {
  const real = await orig<typeof import('./actions.js')>();
  return { ...real, registeredDefinition: async (d: never, name: string) => { calls.names.push(name); return real.registeredDefinition(d, name); } };
});

const M = resolvers.Mutation as any;

describe('the deploy write runs under an explicit transaction timeout', () => {
  it('passes a timeout well above the 5 s default to the transaction', async () => {
    const seen: unknown[] = [];
    const client = { $transaction: async (_run: unknown, options: unknown) => { seen.push(options); throw new Error('stop'); } };
    await expect(upsertPlatformActions(client as never)).rejects.toThrow('stop');
    expect(seen).toEqual([{ timeout: UPSERT_TRANSACTION_TIMEOUT_MS }]);
    expect(UPSERT_TRANSACTION_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
  });
});

describe('ensureTestAction meets drift it did not set up', () => {
  beforeEach(async () => { await cleanDb(db); await upsertPlatformActions(db); });

  it('names the action, the field and what to do, with the deploy refusal as the cause', async () => {
    const name = PLATFORM_ACTIONS[0]!.name;
    const original = (await db.$queryRawUnsafe<Array<{ summary_template: string }>>(`SELECT summary_template FROM actions WHERE name = $1`, name))[0]!.summary_template;
    await db.$executeRawUnsafe(`UPDATE actions SET summary_template = 'drifted wording' WHERE name = $1`, name);
    try {
      const error = await ensureTestAction(name).then(() => null, (e: unknown) => e as Error);
      expect(error?.message).toContain(`ensureTestAction(${name})`);
      expect(error?.message).toContain('summaryTemplate');
      expect(error?.message).toContain('Reset the drifted fields of the stored row directly');
      expect(error?.cause).toBeInstanceOf(ActionMeaningChangedError);
    } finally {
      await db.$executeRawUnsafe(`UPDATE actions SET summary_template = $2 WHERE name = $1`, name, original);
    }
  });
});

describe('an install asks registeredDefinition once per action name', () => {
  it("three requests for one action: the loop asks once for the name (plus one for the grant written), not once per request", async () => {
    await cleanDb(db);
    await upsertPlatformActions(db);
    const sfx = generateId().slice(-8);
    const org = await db.organization.create({ data: { id: generateId(), name: 'o9392', urn: `o9392-${sfx}.example` } });
    const admin = (await db.user.create({ data: { id: generateId(), handle: `adm-${sfx}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
    const app = await db.app.create({ data: { id: generateId(), name: 'A', urn: `${org.urn}:a`, organizationId: org.id } });
    const mem = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: org.id, name: 'team', urn: `${org.urn}:team-system` } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'team', urn: `${org.urn}:team`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
    await createDbAgentOrgGrant(db, org.id, agent.id);
    const entry = (await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc: 'processes:daily', name: 'daily', content: 'x' } })).id;
    const ask = (loc: string, action: string, values: Record<string, string>) => db.node.create({ data: {
      id: generateId(), memoryId: mem.id, loc: `grant-requests:${loc}`, name: loc, content: `Needs ${loc}`, objectType: 'grant-request', properties: { action, values },
    } });
    for (const loc of ['a', 'b', 'c']) await ask(loc, 'schedule.create', { entryNode: entry });
    await ask('d', 'not.a.registered.action', {});
    calls.names.length = 0;
    await M.installAgentIntoApp(null, { appRef: app.id, agentRef: agent.id }, { db, userId: admin, roles: ['READER'], clientId: `user:${admin}` } as Context);
    // The loop asks once per name (without the cache: three times for schedule.create); grant creation asks once more for the
    // one grant written (the other two requests are duplicates of it and write none).
    // This one passes with or without the cache (one request carries the name); the `schedule.create` count below is what pins it.
    expect(calls.names.filter((n) => n === 'not.a.registered.action')).toHaveLength(1);
    expect(calls.names.filter((n) => n === 'schedule.create')).toHaveLength(2);
  });
});
