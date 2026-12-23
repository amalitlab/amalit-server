/**
 * #6334 — a finish and a create in one App deadlock. The finish writes its event first, which holds the worker's
 * `worker_reference_fence_1162` row until commit, and then locks the finished task's parent `FOR UPDATE`
 * (`finishParentsWithChildren`). A create under the same parent takes its lock on that parent first and then the
 * same fence row. A task with no project is a child of AT0, so for those two ordinary calls are enough.
 *
 * The order is forced, not raced: the finish is held just after its first event write, when it holds the fence row,
 * until the create is waiting on a lock the finish holds.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { lockWaitersBehind } from '../../../../../shared/test/lockWait.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { finishableParents, finishField } from '../../../../../shared/test/finishWarningCarrier.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { taskWarningsPlugin } from '../taskWarningsPlugin.js';
import type { TaskWarningsContext as Context } from './resolvers.taskWarnings.js';

const M = resolvers.Mutation as any;
const server = new ApolloServer<Context>({ typeDefs, resolvers, plugins: [taskWarningsPlugin] });

let userId: string;
let appId: string;
let agentId: string;
let workerId: string;

const ctx = (): Context => ({ workerCredential: null, db, userId, roles: ['READER'] });
const asWorker = <T>(fn: () => Promise<T>) => runAsActor({ workerId, agentId }, fn);
const run = async (query: string) => {
  const res = await server.executeOperation({ query }, { contextValue: ctx() });
  if (res.body.kind !== 'single') throw new Error('single expected');
  return res.body.singleResult;
};

beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().toLowerCase();
  const org = await db.organization.create({ data: { id: generateId(), name: 'dl-org', urn: `dl-${suffix}.example` } });
  const admin = await db.user.create({ data: { githubId: 633401, githubUsername: 'dl-admin', handle: 'dl-admin', roles: ['READER'] } });
  userId = admin.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx())).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } })).id;
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  await db.appAgent.create({ data: { appId, agentId } });
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: 'Anne', slug: 'anne' } })).id;
});

/** Finish `taskId` while `create` runs, the finish held after its first event until the create waits on it. */
async function finishAgainstCreate(taskId: string, create: string) {
  let reached!: () => void;
  const wrote = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let finishPid: number | null = null;
  const lockedForUpdate: unknown[] = [];
  const orig = db.$transaction.bind(db) as any;
  const spy = vi.spyOn(db, '$transaction').mockImplementation(((fn: any, opts: any) =>
    orig(async (tx: any) => fn(new Proxy(tx, {
      get(target, key) {
        if (key === '$queryRaw') {
          return (query: TemplateStringsArray, ...values: unknown[]) => {
            if (query.join('?').includes('FROM agent_tasks WHERE id = ? FOR UPDATE')) lockedForUpdate.push(values[0]);
            return target.$queryRaw(query, ...values);
          };
        }
        if (key === 'agentTeamEvent') {
          return new Proxy(target.agentTeamEvent, {
            get(model, method) {
              if (method !== 'create') return model[method].bind(model);
              return async (args: unknown) => {
                const row = await model.create(args);
                if (finishPid === null) {
                  const [me] = await target.$queryRaw`SELECT pg_backend_pid() AS pid`;
                  finishPid = me.pid as number;
                  reached();
                  await held;
                }
                return row;
              };
            },
          });
        }
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    })), opts)) as any);
  try {
    const finishing = asWorker(() => run(`mutation { ${finishField('x', taskId)} }`));
    await Promise.race([wrote, finishing]);
    const creating = asWorker(() => run(create));
    let createWaited = false;
    for (let i = 0; !createWaited && i < 250; i++) {
      createWaited = finishPid !== null && (await lockWaitersBehind(db, finishPid)).size > 0; // #8117: directly or queued behind another waiter
      if (!createWaited) await new Promise((r) => setTimeout(r, 20));
    }
    release();
    const [finish, created] = await Promise.all([finishing, creating]);
    return { createWaited, errors: { finish: finish.errors, create: created.errors }, lockedForUpdate };
  } finally {
    release();
    spy.mockRestore();
  }
}

const CLEAN = { finish: undefined, create: undefined };

describe('#6334 a finish and a create of one worker do not deadlock', () => {
  const open = async () => (await finishableParents(M, ctx(), appId, 1, { worker: workerId }, asWorker))[0]!;
  /** A started child of `parentTaskRef`, assigned to the worker. */
  const startedChild = async (parentTaskRef: string, extra: Record<string, unknown> = {}) => {
    const child = await asWorker<{ id: string }>(() => M.createAgentTask({}, { input: { parentTaskRef, title: 'child', assignee: { worker: workerId }, ...extra } }, ctx()));
    await asWorker(() => M.startAgentTask({}, { taskRef: child.id }, ctx()));
    return child.id;
  };
  const childOf = (parentTaskRef: string) => `mutation { y: createAgentTask(input: { parentTaskRef: "${parentTaskRef}", title: "y" }) { id } }`;

  it('a finish of a task with no project, against a create of another such task; AT0 is never locked', async () => {
    const task = await open();
    const at0 = (await db.agentTask.findUniqueOrThrow({ where: { appId_handle: { appId, handle: 'AT0' } } })).id;
    const out = await finishAgainstCreate(task, `mutation { y: createAgentTask(input: { appRef: "${appId}", title: "y" }) { id } }`);
    expect(out.errors).toEqual(CLEAN);
    expect(out.createWaited).toBe(true);
    // Locking AT0 before the first write could not deadlock, but would serialize every such finish on one row.
    expect(out.lockedForUpdate).toContain(task);
    expect(out.lockedForUpdate).not.toContain(at0);
  });

  it('a finish of a child task, against a create of a sibling', async () => {
    const top = await open();
    const child = await startedChild(top);
    const out = await finishAgainstCreate(child, childOf(top));
    expect(out.errors).toEqual(CLEAN);
    expect(out.createWaited).toBe(true);
  });

  it('a finish that also finishes its parent, against a create beside that parent', async () => {
    const top = await open();
    const parent = await startedChild(top, { finishWithChild: true });
    const child = await startedChild(parent);
    const out = await finishAgainstCreate(child, childOf(top));
    expect(out.errors).toEqual(CLEAN);
    expect(out.createWaited).toBe(true);
    expect((await db.agentTask.findUniqueOrThrow({ where: { id: parent } })).status).toBe('finished');
  });
});
