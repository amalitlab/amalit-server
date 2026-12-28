/**
 * #8655: `deleteWorker` runs SERIALIZABLE, and Postgres aborts it (40001, or 40P01) when a concurrent transaction changes a row the door
 * has read or locks. That abort used to answer `WORKER_IN_USE`, the code of a TRUE reference ("retire it instead"), so a caller
 * could not tell "retry" from "this worker is referenced". It now answers `WORKER_CHANGED_CONCURRENTLY` with `extensions.retryable`,
 * in words that name no cause and promise nothing; `WORKER_IN_USE` stays for a reference the census found.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { backendPid, waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { addInstallWorker } from '../../../test/installWorker.js';

const M = resolvers.Mutation as any;
let ctx: Context;
let appId: string;
let agentId: string;
let otherMemoryId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Abort', urn: 'abort8655.com' } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 865500, githubUsername: 'abort8655' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  ctx = { workerCredential: null, db, userId: user.id, roles: ['READER'] };
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Abort role', personaRole: 'test-worker' }, ctx);
  agentId = agent.id;
  otherMemoryId = agent.systemMemoryId;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Abort team', urn: `${org.urn}:team` } });
  appId = app.id;
  await db.appAgent.create({ data: { appId, agentId } });
  // #8876: the install's own Worker, so retiring/deleting the cast one is not retiring the Agent's last (WORKER_LAST_OF_INSTALL)
  await addInstallWorker(db, appId, agentId);
  await serveEveryAgent(db);
});

const cast = () => M.castWorker({}, { appRef: appId, agentRef: agentId, name: 'Miscast' }, ctx);
const remove = (workerRef: string, c: Context = ctx) => M.deleteWorker({}, { workerRef, confirmNoExternalAttribution: true }, c);
const failure = (p: Promise<unknown>) => p.then(() => null, (e: any) => e as { message: string; extensions: Record<string, unknown> });

/** A context whose first transaction fails with `error`, and whose later ones are the real thing. */
function failsOnce(error: unknown): Context {
  let armed = true;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const value = (target as any)[prop];
      if (prop === '$transaction') {
        return async (...args: unknown[]) => {
          if (armed) { armed = false; throw error; }
          return value.apply(target, args);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...ctx, db: wrapped as typeof db };
}
const known = (code: string, sqlstate?: string) =>
  new Prisma.PrismaClientKnownRequestError('synthetic', { code, clientVersion: 'test', ...(sqlstate ? { meta: { code: sqlstate } } : {}) });

describe('#8655 a real serialization abort', () => {
  // Kills: the abort still answered WORKER_IN_USE. A concurrent committed update of the worker row, after the door's snapshot began and
  // while it waits for that row, makes Postgres refuse the door's own FOR UPDATE with 40001.
  it('answers WORKER_CHANGED_CONCURRENTLY, retryable, leaves the worker alive, and the retry deletes it', async () => {
    const worker = await cast();
    let release!: () => void;
    let locked!: (pid: number) => void;
    const lockedPromise = new Promise<number>((resolve) => { locked = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    const holder = db.$transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.$executeRaw`UPDATE workers SET name = name WHERE id = ${worker.id}`;
      locked(pid);
      await releasePromise;
    }, { timeout: 20_000 });
    const holderPid = await lockedPromise;
    const deletion = failure(remove(worker.id));
    try {
      await waitForLockWaitersBlockedBy(db as any, holderPid);
    } finally { release(); }
    await holder;
    const refused = (await deletion)!;
    expect(refused).not.toBeNull();
    expect(refused.extensions).toMatchObject({ code: 'WORKER_CHANGED_CONCURRENTLY', retryable: true, workerId: worker.id });
    expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
    expect(await remove(worker.id)).toBe(true);
    expect(await db.worker.findUnique({ where: { id: worker.id } })).toBeNull();
  }, 30_000);
});

describe('#8655 the mapping of the abort shapes', () => {
  // Kills: one of the three shapes left on WORKER_IN_USE, or the catch widened to any P2010.
  it.each([
    ['a model write (P2034)', known('P2034')],
    ['a raw statement, serialization failure (P2010, 40001)', known('P2010', '40001')],
    ['a raw statement, deadlock (P2010, 40P01)', known('P2010', '40P01')],
  ])('%s is WORKER_CHANGED_CONCURRENTLY and the retry runs', async (_name, error) => {
    const worker = await cast();
    const c = failsOnce(error);
    const refused = (await failure(remove(worker.id, c)))!;
    expect(refused.extensions).toMatchObject({ code: 'WORKER_CHANGED_CONCURRENTLY', retryable: true, workerId: worker.id });
    expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
    expect(await remove(worker.id, c)).toBe(true);
  });
  it('another database error passes through unmapped', async () => {
    const worker = await cast();
    const error = known('P2010', '23505');
    expect(await failure(remove(worker.id, failsOnce(error)))).toBe(error);
    const other = known('P2002');
    expect(await failure(remove(worker.id, failsOnce(other)))).toBe(other);
  });
});

describe('#8655 the words', () => {
  // Kills: a message that names a cause (a sibling, a grant, a reference), calls the worker unused, tells the caller to retire it,
  // or promises that a retry succeeds.
  it('name no cause, do not say "retire", and promise no success', async () => {
    const worker = await cast();
    const refused = (await failure(remove(worker.id, failsOnce(known('P2034')))))!;
    expect(refused.message).not.toMatch(/retire|in use|referenc|grant|sibling|spent|exhaust|unused|never[- ]used|will succeed|will be deleted/i);
    expect(refused.message).toMatch(/changed/i);
    expect(refused.message).toMatch(/may succeed or be refused|retry/i);
  });
});

describe('#8655 WORKER_IN_USE stays for a true reference', () => {
  // Kills: the new code taking over the census refusal.
  it('a persisted reference is still WORKER_IN_USE, with its own message, and it is not marked retryable', async () => {
    const worker = await cast();
    await db.node.create({ data: { id: generateId(), memoryId: otherMemoryId, loc: 'first-reference', name: 'First work', createdByWorkerId: worker.id } });
    const refused = (await failure(remove(worker.id)))!;
    expect(refused.extensions).toMatchObject({ code: 'WORKER_IN_USE', workerId: worker.id });
    expect(refused.extensions.retryable).toBeUndefined();
    expect(refused.message).toMatch(/Retire it instead/);
    expect(await db.worker.findUnique({ where: { id: worker.id } })).not.toBeNull();
  });
});
