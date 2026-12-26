/**
 * The trigger counts of `transferMemoryOwnership` (Schedules, Webhooks, Active web-fetch polls, Active
 * runs) count an entry node URN under every scheme the server reads, the legacy `urn:` included, as they do the current ones.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const SOURCE_ROOT = 'scheme-src';
const LOC = 'flows:daily';

let admin: { id: string };
let source: { id: string };
let dest: { id: string };
let memory: { id: string };
let app: { id: string };
let agent: { id: string };

const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['READER'] });
const preview = () => resolvers.Mutation.transferMemoryOwnership(
  null, { memoryRef: memory.id, orgRef: dest.id, targetClass: 'knowledge', dryRun: true } as never, ctx());
const dependent = async (kind: string) => (await preview()).dependents.find((d: { kind: string }) => d.kind === kind);
const entry = (scheme: string) => `${scheme}:node:${SOURCE_ROOT}:specs:${LOC}`;

const addSchedule = (entryNodeUrn: string) => db.agentSchedule.create({ data: {
  id: generateId(), organizationId: source.id, appId: app.id, name: `s-${generateId()}`, cron: '0 * * * *', entryNodeUrn } });
const addWebhook = (entryNodeUrn: string) => db.agentWebhook.create({ data: {
  id: generateId(), secret: generateId(), organizationId: source.id, appId: app.id, name: `w-${generateId()}`, entryNodeUrn } });
const addPoll = async (entryNodeUrn: string) => {
  const run = await db.appRun.create({ data: {
    id: generateId(), organizationId: source.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: 'unrelated:x:start', status: 'COMPLETED' } as never });
  return db.webFetchPollBinding.create({ data: {
    jobId: generateId(), sourceRunId: run.id, organizationId: source.id, appId: app.id, entryNodeUrn, url: 'https://example.test/watch' } });
};
const addActiveRun = (entryNodeUrn: string) => db.appRun.create({ data: {
  id: generateId(), organizationId: source.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn, status: 'RUNNING' } as never });

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { id: generateId(), githubId: 910_001, githubUsername: 'scheme-admin', handle: 'scheme-admin', roles: ['READER'] } });
  source = await db.organization.create({ data: { id: generateId(), name: 'Scheme Source', urn: SOURCE_ROOT } });
  dest = await db.organization.create({ data: { id: generateId(), name: 'Scheme Dest', urn: 'scheme-dest' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: source.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: dest.id, userId: admin.id, role: 'ADMIN' } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: source.id, urn: `${SOURCE_ROOT}:specs`, name: 'Specs', class: 'knowledge', visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: source.id, urn: `${SOURCE_ROOT}:tool`, name: 'Tool' } });
  const sysMem = await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: 'scheme-sys:m', organizationId: source.id } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'ag', urn: 'scheme-ag:agent', organizationId: source.id, systemMemoryId: sysMem.id } });
});

describe('transfer trigger counts read every entry URN scheme', () => {
  const kinds = [
    ['Schedules', addSchedule],
    ['Webhooks', addWebhook],
    ['Active web-fetch polls', addPoll],
    ['Active runs', addActiveRun],
  ] as const;

  for (const [kind, add] of kinds) {
    it(`${kind}: none allows the transfer`, async () => {
      expect(await dependent(kind)).toMatchObject({ count: 0 });
      expect((await preview()).canApply).toBe(true);
    });

    for (const scheme of ['hrn', 'ama', 'urn']) {
      it(`${kind}: one ${scheme}: entry is counted and blocks the transfer`, async () => {
        await add(entry(scheme));
        expect(await dependent(kind)).toMatchObject({ count: 1, handling: 'REFUSE' });
        const plan = await preview();
        expect(plan.canApply).toBe(false);
      });
    }

    it(`${kind}: an entry of another memory under the legacy scheme is not counted`, async () => {
      await add(`urn:node:${SOURCE_ROOT}:other:${LOC}`);
      expect(await dependent(kind)).toMatchObject({ count: 0 });
    });
  }
});
