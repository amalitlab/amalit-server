/**
 * #6552 (deferred from #6530's security review, Rook P3-3): three guards of #5902's change that no test turned red
 * with a mutant. One pin each, each paired with the mutant it is written to catch (named in the test).
 *
 *   1. the `FOR SHARE` read of the Agent row in `mayEditViaAgentSetting` (resolvers.agentTask.ts): the setting is turned
 *      off while an edit waits on the row lock, and the edit must then be refused;
 *   2. the in-transaction ADMIN re-judge in `updateAgent` (resolvers.mutation.agent.ts): a manager demoted mid-call;
 *   3. `absentAsWorkerRefusal` on `updateAgent(mayEditAnyTask:)`: an absent Agent under a worker session answers the
 *      worker refusal, not not-found (cor:agt:080:35).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const REFUSED_SETTER = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';
let org: any, app: any, admin: any, owner: any, holder: any, agent: any, worker: any, ownerWorker: any, task: any;

const ctx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const asWorker = <T>(w: any, fn: () => Promise<T>) => runAsActor({ workerId: w.id, agentId: w.agentId }, fn);
const codeOf = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e: any) => e?.extensions?.code ?? String(e));
const flagOf = async () => (await db.agent.findUniqueOrThrow({ where: { id: agent.id } }) as any).mayEditAnyTask as boolean;

/** Resolves once a statement of another connection is waiting on a lock: the contention the test stages is real. */
async function waitForLockWaiter(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const [{ n }] = await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
    if (n > 0n) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('no statement ever waited on a lock: the contention the test stages did not happen');
}

/** Holds a transaction open (it runs `work` first) until `release()` commits it. */
function holdTx(work: (tx: any) => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let ready!: () => void;
  const readyP = new Promise<void>(r => { ready = r; });
  const done = db.$transaction(async tx => { await work(tx); ready(); await gate; }, { timeout: 30_000, maxWait: 10_000 });
  return { ready: readyP, release, done };
}

async function makeAgent(name: string) {
  const system = await db.memory.create({ data: { organizationId: org.id, name: `${name} system`, urn: `${org.urn}:${name}-system`, class: 'system' } });
  return db.agent.create({ data: { organizationId: org.id, name, urn: `${org.urn}:${name}`, systemMemoryId: system.id } });
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { name: 'GP', urn: `gp6552-${generateId()}.test` } });
  [admin, owner, holder] = await Promise.all(['admin', 'owner', 'holder'].map(h => db.user.create({ data: { handle: `gp6552-${h}` } })));
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'GP', urn: `${org.urn}:gp` } });
  for (const u of [owner, holder]) await db.appMember.create({ data: { appId: app.id, userId: u.id, role: 'member' } });
  agent = await makeAgent('pm');
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Petra', slug: 'petra', heldByUserId: holder.id } });
  ownerWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Rook', slug: 'rook', heldByUserId: holder.id } });
  task = await db.agentTask.create({ data: { appId: app.id, title: "Rook's task", source: 'fixed', ownerWorkerId: ownerWorker.id } });
  await db.agent.update({ where: { id: agent.id }, data: { mayEditAnyTask: true } as any });
});

describe('#6552 guards of #5902 that a mutant must turn red', () => {
  it('1. the setting turned off while an edit waits on the Agent row: the edit is refused (mutant: drop FOR SHARE from mayEditViaAgentSetting)', async () => {
    // The in-flight setting change holds the row (an uncommitted UPDATE). A FOR SHARE read waits for it and then sees
    // false; a plain read returns the committed true at once and the edit goes through.
    const off = holdTx(async tx => { await tx.$executeRaw`UPDATE agents SET may_edit_any_task = false WHERE id = ${agent.id}`; });
    await off.ready;
    const edit = codeOf(asWorker(worker, () => M.updateAgentTask({}, { taskRef: task.id, input: { title: 'Raced' } }, ctx(holder.id))));
    let settled = false;
    void edit.then(() => { settled = true; });
    try {
      await waitForLockWaiter();
      expect(settled).toBe(false); // still waiting on the row, not decided on the old value
    } finally { off.release(); await off.done; } // a failed assertion must not leave the row held for the next test
    expect(await edit).toBe('TASK_NOT_OWNER');
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: task.id } })).title).toBe("Rook's task");
  });

  it('2. a manager demoted while updateAgent waits on the authority anchors: refused, nothing written (mutant: drop requireAgentAccess(live, current, ADMIN))', async () => {
    // The demotion holds the org anchor exclusively; updateAgent has passed its first (outside-transaction) check and
    // waits for that anchor. When the demotion commits, only the in-transaction re-judge sees it.
    const demote = holdTx(async tx => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: org.id }], 'exclusive');
      await tx.orgMember.update({ where: { organizationId_userId: { organizationId: org.id, userId: admin.id } }, data: { role: 'CONTRIBUTOR' } });
    });
    await demote.ready;
    await db.agent.update({ where: { id: agent.id }, data: { mayEditAnyTask: false } as any });
    const update = codeOf(M.updateAgent({}, { ref: agent.id, mayEditAnyTask: true }, ctx(admin.id)));
    let settled = false;
    void update.then(() => { settled = true; });
    try {
      await waitForLockWaiter();
      expect(settled).toBe(false);
    } finally { demote.release(); await demote.done; }
    expect(await update).not.toBe('NO_ERROR');
    expect(await flagOf()).toBe(false);
  });

  it('3. an absent Agent under a worker session answers the worker refusal, outside one it answers not-found (mutant: resolve without absentAsWorkerRefusal)', async () => {
    const adminWorker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Ada', slug: 'ada', heldByUserId: admin.id } });
    const absent = `${org.urn}:no-such-agent`;
    expect(await codeOf(asWorker(adminWorker, () => M.updateAgent({}, { ref: absent, mayEditAnyTask: true }, ctx(admin.id))))).toBe(REFUSED_SETTER);
    // The control: the same call without a worker session is the ordinary not-found, so the refusal above is the guard's.
    const plain = await codeOf(M.updateAgent({}, { ref: absent, mayEditAnyTask: true }, ctx(admin.id)));
    expect(plain).not.toBe(REFUSED_SETTER);
    expect(plain).not.toBe('NO_ERROR');
  });

  it('4. (optional, Rook N1) a refused binding named null by a non-manager on createAgent gets the worker refusal first, as it does for a value', async () => {
    await db.orgMember.create({ data: { organizationId: org.id, userId: holder.id, role: 'CONTRIBUTOR' } });
    const refused = { ...ctx(holder.id), sessionBindingRefused: true } as Context;
    const before = await db.agent.count();
    expect(await codeOf(M.createAgent({}, { orgRef: org.id, name: 'NullFirst', mayEditAnyTask: null }, refused))).toBe(REFUSED_SETTER);
    expect(await codeOf(M.createAgent({}, { orgRef: org.id, name: 'ValueFirst', mayEditAnyTask: true }, refused))).toBe(REFUSED_SETTER);
    // The control: without the refused binding the same non-manager gets the ordinary person-gate refusal, not this one.
    const plain = await codeOf(M.createAgent({}, { orgRef: org.id, name: 'Plain', mayEditAnyTask: null }, ctx(holder.id)));
    expect(plain).not.toBe(REFUSED_SETTER);
    expect(await db.agent.count()).toBe(before);
  });
});
