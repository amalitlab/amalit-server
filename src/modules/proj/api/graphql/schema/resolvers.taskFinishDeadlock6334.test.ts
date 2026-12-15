/**
 * #6334 — a finish and a create in one App deadlock. The finish writes its event first, which holds the worker's
 * `worker_reference_fence_1162` row until commit, and then locks the finished task's parent `FOR UPDATE`
 * (`finishParentsWithChildren`). A create under the same parent takes its lock on that parent first and then the
 * same fence row. A task with no project is a child of AT0, so for those two ordinary calls are enough.
 *
 * The order is forced, not raced: the finish is held just before its parent lock until the create waits on a lock.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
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

const ctx = (): Context => ({ db, userId, roles: ['READER'] });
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

/** Finish `taskId` while `create` runs, the finish held just before it locks the parent until the create waits. */
async function finishAgainstCreate(taskId: string, create: string) {
  const parentId = (await db.agentTask.findUniqueOrThrow({ where: { id: taskId } })).parentTaskId!;
  let reached!: () => void;
  const atParentLock = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let paused = false;
  const orig = db.$transaction.bind(db) as any;
  const spy = vi.spyOn(db, '$transaction').mockImplementation(((fn: any, opts: any) =>
    orig(async (tx: any) => fn(new Proxy(tx, {
      get(target, key) {
        if (key === '$queryRaw') {
          return async (query: TemplateStringsArray, ...values: unknown[]) => {
            if (!paused && values[0] === parentId && query.join('?').includes('FOR UPDATE')) {
              paused = true;
              reached();
              await held;
            }
            return target.$queryRaw(query, ...values);
          };
        }
        const v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    })), opts)) as any);
  try {
    const finishing = asWorker(() => run(`mutation { ${finishField('x', taskId)} }`));
    // A fix may stop locking this parent at all: then the finish just completes and there is nothing to hold.
    await Promise.race([atParentLock, finishing]);
    const creating = asWorker(() => run(create));
    let done = false;
    void creating.finally(() => (done = true));
    for (let i = 0; paused && !done && i < 100; i++) {
      const [waiting] = await db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting!.n > 0n) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    const [finish, created] = await Promise.all([finishing, creating]);
    return { finish: finish.errors, create: created.errors };
  } finally {
    release();
    spy.mockRestore();
  }
}

describe('#6334 a finish and a create of one worker do not deadlock', () => {
  const open = async () => (await finishableParents(M, ctx(), appId, 1, { worker: workerId }, asWorker))[0]!;

  it('a finish of a task with no project, against a create of another such task', async () => {
    const task = await open();
    const errors = await finishAgainstCreate(task, `mutation { y: createAgentTask(input: { appRef: "${appId}", title: "y" }) { id } }`);
    expect(errors).toEqual({ finish: undefined, create: undefined });
  });

  it('a finish of a child task, against a create of a sibling', async () => {
    const top = await open();
    const child = await asWorker(() => M.createAgentTask({}, { input: { parentTaskRef: top, title: 'mid', assignee: { worker: workerId } } }, ctx()));
    await asWorker(() => M.startAgentTask({}, { taskRef: child.id }, ctx()));
    const errors = await finishAgainstCreate(child.id, `mutation { y: createAgentTask(input: { parentTaskRef: "${top}", title: "y" }) { id } }`);
    expect(errors).toEqual({ finish: undefined, create: undefined });
  });
});
