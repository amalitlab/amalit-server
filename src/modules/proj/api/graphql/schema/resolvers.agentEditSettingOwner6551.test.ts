/**
 * #6551 (hrn:node:hadronmemory.com:specs:cor:agt:050:09, "Only an Agent of the App's own organization"; QKC = A,
 * QKP = A; scenarios S9, S13): the "edit any task" setting counts only when the Agent and the App belong to the same
 * organization, or to the same person. The owner PAIR is compared: two null organization ids are not a match.
 *
 * Every case here installs AND licenses the Agent in the App, so only the owner comparison can refuse it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { isAgentInstalledAndLicensed } from '../../../../platform/lib/appAgent.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
type Owner = { organizationId: string } | { ownerUserId: string };

let orgA: any, orgB: any, holder: any, u1: any, u2: any;

const ctx = (): Context => ({ workerCredential: null, db, userId: holder.id, roles: ['READER'] });
const errorOf = async (p: Promise<unknown>): Promise<{ message: string; code: unknown } | 'NO_ERROR'> =>
  p.then(() => 'NO_ERROR' as const, (e: any) => ({ message: e?.message, code: e?.extensions?.code }));

beforeEach(async () => {
  await cleanDb(db);
  const mkOrg = (n: string) => db.organization.create({ data: { name: n, urn: `${n}6551-${generateId()}.test` } });
  [orgA, orgB] = await Promise.all([mkOrg('a'), mkOrg('b')]);
  [holder, u1, u2] = await Promise.all(['holder', 'u1', 'u2'].map(h => db.user.create({ data: { handle: `eo6551-${h}` } })));
});

/**
 * An App of `appOwner`, an Agent of `agentOwner` with the setting on, installed and licensed in it, a worker of that
 * Agent held by `holder`, and a task no other rule admits the worker to (another worker owns it, nobody is assigned).
 */
async function scene(appOwner: Owner, agentOwner: Owner) {
  const tag = generateId();
  const app = await db.app.create({ data: { ...appOwner, name: 'EO', urn: `eo6551.test:app-${tag}` } });
  await db.appMember.create({ data: { appId: app.id, userId: holder.id, role: 'member' } });
  const system = await db.memory.create({ data: { ...('organizationId' in agentOwner ? agentOwner : { userId: null, organizationId: orgA.id }), name: `s-${tag}`, urn: `eo6551.test:sys-${tag}`, class: 'system' } });
  const agent = await db.agent.create({ data: { ...agentOwner, name: 'pm', urn: `eo6551.test:agent-${tag}`, systemMemoryId: system.id, mayEditAnyTask: true, visibility: 'PUBLIC' } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  if ('organizationId' in appOwner) {
    if (!('organizationId' in agentOwner) || agentOwner.organizationId !== appOwner.organizationId) {
      await db.agentOrgGrant.create({ data: { orgId: appOwner.organizationId, agentId: agent.id, activatedAt: new Date() } });
    }
  } else if (!('ownerUserId' in agentOwner) || agentOwner.ownerUserId !== appOwner.ownerUserId) {
    await db.agentSubscription.create({ data: { userId: appOwner.ownerUserId, agentId: agent.id, activatedAt: new Date() } });
  }
  const mkWorker = (name: string) => db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: holder.id } });
  const [worker, ownerWorker] = [await mkWorker('Petra'), await mkWorker('Rook')];
  const task = await db.agentTask.create({ data: { appId: app.id, title: 'Theirs', source: 'fixed', ownerWorkerId: ownerWorker.id } });
  // The fixture's own premise: without it a refusal would prove the installation rule, not the owner rule.
  expect(await isAgentInstalledAndLicensed(db, app.id, agent.id)).toBe(true);
  const edit = () => runAsActor({ workerId: worker.id, agentId: agent.id },
    () => M.updateAgentTask({}, { taskRef: task.id, input: { title: 'Fixed' } }, ctx()));
  const title = async () => (await db.agentTask.findUniqueOrThrow({ where: { id: task.id } })).title;
  const events = () => db.agentTeamEvent.findMany({ where: { taskId: task.id, type: 'task.edited' } });
  return { agent, edit, title, events };
}

async function expectRefusedAsWithTheSettingOff(appOwner: Owner, agentOwner: Owner) {
  const { agent, edit, title, events } = await scene(appOwner, agentOwner);
  const on = await errorOf(edit());
  expect(await title()).toBe('Theirs');
  expect(await events()).toHaveLength(0);
  await db.agent.update({ where: { id: agent.id }, data: { mayEditAnyTask: false } });
  const off = await errorOf(edit());
  expect(off).toMatchObject({ code: 'TASK_NOT_OWNER' });
  expect(on).toEqual(off);
}

async function expectAdmittedWithTheMarker(appOwner: Owner, agentOwner: Owner) {
  const { edit, title, events } = await scene(appOwner, agentOwner);
  await edit();
  expect(await title()).toBe('Fixed');
  const [ev, ...more] = await events();
  expect(more).toHaveLength(0);
  expect(ev!.payload).toEqual({ fields: ['title'], authority: 'agent-property' });
}

describe('the edit-any-task setting counts only for an Agent with the App\'s own owner (#6551)', () => {
  it('S13: another organization\'s Agent is refused exactly as with the setting off', async () => {
    await expectRefusedAsWithTheSettingOff({ organizationId: orgB.id }, { organizationId: orgA.id });
  });

  it('S9: the App\'s own organization\'s Agent is admitted, with the setting marker', async () => {
    await expectAdmittedWithTheMarker({ organizationId: orgA.id }, { organizationId: orgA.id });
  });

  it('two users: both organization ids are null and that is not a match', async () => {
    await expectRefusedAsWithTheSettingOff({ ownerUserId: u2.id }, { ownerUserId: u1.id });
  });

  it('an organization\'s Agent in a user\'s App is refused', async () => {
    await expectRefusedAsWithTheSettingOff({ ownerUserId: u1.id }, { organizationId: orgA.id });
  });

  it('a user\'s Agent in an organization\'s App is refused', async () => {
    await expectRefusedAsWithTheSettingOff({ organizationId: orgA.id }, { ownerUserId: u1.id });
  });

  it('the same person owns both: admitted, with the setting marker (QKP = A)', async () => {
    await expectAdmittedWithTheMarker({ ownerUserId: u1.id }, { ownerUserId: u1.id });
  });

  it('a person\'s own Agent in their own App with the setting off stays refused', async () => {
    const { agent, edit, title } = await scene({ ownerUserId: u1.id }, { ownerUserId: u1.id });
    await db.agent.update({ where: { id: agent.id }, data: { mayEditAnyTask: false } });
    expect(await errorOf(edit())).toMatchObject({ code: 'TASK_NOT_OWNER' });
    expect(await title()).toBe('Theirs');
  });
});
