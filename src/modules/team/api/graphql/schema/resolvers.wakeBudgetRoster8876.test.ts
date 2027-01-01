/**
 * #8876 (#6382 W3, plan section 5.5; cor:agt:080:05): the default daily wake budget counts staffed Workers only (run by a
 * HOST). An install makes a nameless PLATFORM Worker, which adds nothing: installing three Agents leaves the budget as it was,
 * and a cast raises it as before.
 */
import { afterAll, beforeEach, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
let admin: { id: string }, org: { id: string; urn: string }, app: { id: string };
const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['READER'] });
const agent = (name: string): Promise<{ id: string }> =>
  M.createAgent({}, { orgRef: org.id, name, personaRole: name.toLowerCase() }, ctx());
const budget = async () => (await Q.appTickerSettings({}, { appRef: app.id }, ctx())) as { dailyWakeBudget: number; dailyWakeBudgetDerived: boolean };

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { handle: `wb-${generateId()}`, roles: ['READER'] } });
  org = await db.organization.create({ data: { name: 'Wake budget', urn: `wb-${generateId().toLowerCase()}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appMember.create({ data: { appId: app.id, userId: admin.id, role: 'owner' } });
});
afterAll(async () => { await cleanDb(db); });

it('installing three Agents leaves the default wake budget unchanged; a cast Worker still raises it', async () => {
  const [a, b, c] = [await agent('Alpha'), await agent('Beta'), await agent('Gamma')];
  await M.installAgentIntoApp({}, { appRef: app.id, agentRef: a.id }, ctx());
  const before = await budget();
  expect(before.dailyWakeBudgetDerived).toBe(true);
  await M.installAgentIntoApp({}, { appRef: app.id, agentRef: b.id }, ctx());
  await M.installAgentIntoApp({}, { appRef: app.id, agentRef: c.id }, ctx());
  // The installs made PLATFORM Workers (the pin is not vacuous) ...
  expect(await db.worker.count({ where: { appId: app.id, runBy: 'PLATFORM', retiredAt: null } })).toBe(3);
  // ... and the budget did not move.
  expect((await budget()).dailyWakeBudget).toBe(before.dailyWakeBudget);
  await M.castWorker({}, { appRef: app.id, agentRef: a.id, name: 'Iris' }, ctx());
  expect((await budget()).dailyWakeBudget).toBeGreaterThan(before.dailyWakeBudget);
});
