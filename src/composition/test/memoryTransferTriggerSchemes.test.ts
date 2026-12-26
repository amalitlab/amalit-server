/**
 * The trigger counts of `transferMemoryOwnership` (Schedules, Webhooks, Active web-fetch polls, Active
 * runs) count an entry node URN under every scheme the server reads, the legacy `urn:` included, as they do the current ones,
 * in the single-colon and the double-colon (`root::slug::loc`) form. Only the source tenant's live triggers count. The apply
 * (`dryRun: false`) refuses on the same counts.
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
let foreign: { id: string }; // another tenant

const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['READER'] });
const preview = () => resolvers.Mutation.transferMemoryOwnership(
  null, { memoryRef: memory.id, orgRef: dest.id, targetClass: 'knowledge', dryRun: true } as never, ctx());
const dependent = async (kind: string) => (await preview()).dependents.find((d: { kind: string }) => d.kind === kind);
const apply = () => resolvers.Mutation.transferMemoryOwnership(
  null, { memoryRef: memory.id, orgRef: dest.id, targetClass: 'knowledge', dryRun: false } as never, ctx());
const owningOrg = async () => (await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).organizationId;
const entry = (scheme: string) => `${scheme}:node:${SOURCE_ROOT}:specs:${LOC}`;
const doubleColon = (scheme: string) => `${scheme}:node:${SOURCE_ROOT}::specs::${LOC}`; // `root::slug::loc`, the form the counts also match

type Who = { orgId?: string; live?: boolean };
const addSchedule = (entryNodeUrn: string, o: Who = {}) => db.agentSchedule.create({ data: {
  id: generateId(), organizationId: o.orgId ?? source.id, appId: app.id, name: `s-${generateId()}`, cron: '0 * * * *', entryNodeUrn,
  ...(o.live === false ? { deletedAt: new Date() } : {}) } });
const addWebhook = (entryNodeUrn: string, o: Who = {}) => db.agentWebhook.create({ data: {
  id: generateId(), secret: generateId(), organizationId: o.orgId ?? source.id, appId: app.id, name: `w-${generateId()}`, entryNodeUrn,
  ...(o.live === false ? { deletedAt: new Date() } : {}) } });
const addPoll = async (entryNodeUrn: string, o: Who = {}) => {
  const run = await db.appRun.create({ data: {
    id: generateId(), organizationId: o.orgId ?? source.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: 'unrelated:x:start', status: 'COMPLETED' } as never });
  return db.webFetchPollBinding.create({ data: {
    jobId: generateId(), sourceRunId: run.id, organizationId: o.orgId ?? source.id, appId: app.id, entryNodeUrn, url: 'https://example.test/watch',
    ...(o.live === false ? { cancelledAt: new Date() } : {}) } });
};
const addActiveRun = (entryNodeUrn: string, o: Who = {}) => db.appRun.create({ data: {
  id: generateId(), organizationId: o.orgId ?? source.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn,
  status: o.live === false ? 'COMPLETED' : 'RUNNING' } as never });
// An Active run is also counted by the node it is standing on now, whatever its entry was.
const addRunStandingOn = (curNodeUrn: string, o: Who = {}) => db.appRun.create({ data: {
  id: generateId(), organizationId: o.orgId ?? source.id, appId: app.id, agentId: agent.id, triggerKind: 'MANUAL', entryNodeUrn: 'unrelated:x:start', curNodeUrn,
  status: 'RUNNING' } as never });

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { id: generateId(), githubId: 910_001, githubUsername: 'scheme-admin', handle: 'scheme-admin', roles: ['READER'] } });
  source = await db.organization.create({ data: { id: generateId(), name: 'Scheme Source', urn: SOURCE_ROOT } });
  dest = await db.organization.create({ data: { id: generateId(), name: 'Scheme Dest', urn: 'scheme-dest' } });
  foreign = await db.organization.create({ data: { id: generateId(), name: 'Scheme Foreign', urn: 'scheme-foreign' } });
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
  for (const [kind, add] of kinds) {
    for (const scheme of ['hrn', 'ama', 'urn']) {
      it(`${kind}: one ${scheme}: entry in the double-colon form is counted and blocks the transfer`, async () => {
        await add(doubleColon(scheme));
        expect(await dependent(kind)).toMatchObject({ count: 1, handling: 'REFUSE' });
        expect((await preview()).canApply).toBe(false);
      });
    }

    it(`${kind}: a double-colon entry of another memory is not counted`, async () => {
      await add(`urn:node:${SOURCE_ROOT}::other::${LOC}`);
      expect(await dependent(kind)).toMatchObject({ count: 0 });
    });

    it(`${kind}: another tenant's legacy-scheme entry counts 0 (CONTROL: the same entry of the source tenant counts 1)`, async () => {
      await add(entry('urn'), { orgId: foreign.id });
      await add(doubleColon('urn'), { orgId: foreign.id });
      expect(await dependent(kind)).toMatchObject({ count: 0 });
      expect((await preview()).canApply).toBe(true);
      await add(entry('urn'));
      expect(await dependent(kind)).toMatchObject({ count: 1 });
    });
  }

  for (const [kind, add] of kinds) {
    it(`${kind}: a trigger that is no longer live is not counted (CONTROL: live, it is)`, async () => {
      await add(entry('urn'), { live: false });
      expect(await dependent(kind)).toMatchObject({ count: 0 });
      await add(entry('urn'));
      expect(await dependent(kind)).toMatchObject({ count: 1 });
    });
  }

  it('Active runs: a run standing on a node of the memory is counted by that node, under every scheme and form; another tenant\'s is not', async () => {
    for (const urn of [entry('hrn'), entry('ama'), entry('urn'), doubleColon('urn')]) {
      await addRunStandingOn(urn);
      expect(await dependent('Active runs')).toMatchObject({ count: 1, handling: 'REFUSE' });
      await db.appRun.deleteMany({ where: { organizationId: source.id } });
    }
    await addRunStandingOn(entry('urn'), { orgId: foreign.id });
    expect(await dependent('Active runs')).toMatchObject({ count: 0 });
    await addRunStandingOn(`urn:node:${SOURCE_ROOT}:other:${LOC}`);
    expect(await dependent('Active runs')).toMatchObject({ count: 0 });
  });
});

describe('the apply refuses on the same counts', () => {
  it('CONTROL: with no trigger the apply moves the memory to the destination', async () => {
    await apply();
    expect(await owningOrg()).toBe(dest.id);
  });

  const kinds = [
    ['Schedules', addSchedule],
    ['Webhooks', addWebhook],
    ['Active web-fetch polls', addPoll],
    ['Active runs', addActiveRun],
  ] as const;

  for (const [kind, add] of kinds) {
    for (const [label, urn] of [['legacy urn: entry', entry('urn')], ['legacy urn: entry, double-colon form', doubleColon('urn')]] as const) {
      it(`${kind}: a ${label} refuses the apply and the memory stays with the source`, async () => {
        await add(urn);
        await expect(apply()).rejects.toMatchObject({
          message: `Remove or detach ${kind} (1) before transfer.`,
          extensions: { code: 'MEMORY_TRANSFER_DEPENDENTS' },
        });
        expect(await owningOrg()).toBe(source.id);
      });
    }
  }
});
