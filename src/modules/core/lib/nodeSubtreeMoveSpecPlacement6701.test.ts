/**
 * #6701: a cross-memory subtree move judges the destination memory once, whatever the number of specs it carries.
 * The loop of #6228 / #6248 read the destination again for every spec (`assertSpecPlacement`, prior: null).
 * Both refusals keep their code and exact message (cor:dmo:060:01), and a refused move moves nothing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { moveNodeSubtree } from './nodeSubtreeMove.js';
import {
  SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE, SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE,
  SPEC_NOT_ALLOWED_IN_MEMORY_CODE, SPEC_NOT_ALLOWED_IN_MEMORY_MESSAGE,
} from './specPlacement.js';

let orgId: string;
let srcId: string;
let userId: string;

const mem = async (name: string, data: Record<string, unknown> = {}) =>
  (await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `mv6701:${name}`, name, class: 'knowledge', ...data } as never })).id;

/** A root node with `specs` spec children and one plain child, in the source memory. */
async function seedSubtree(specs: number) {
  const root = await db.node.create({ data: { id: generateId(), memoryId: srcId, loc: 'tree', name: 'tree' } });
  await db.node.create({ data: { id: generateId(), memoryId: srcId, loc: 'tree:plain', name: 'plain' } });
  for (let i = 0; i < specs; i++) await db.node.create({ data: { id: generateId(), memoryId: srcId, loc: `tree:s${i}`, name: `s${i}`, role: 'spec' } });
  return root;
}

/** Run the move; count the reads of the destination memory row through the transaction client. */
async function move(specs: number, destId: string): Promise<{ reads: number; error: { code?: string; message: string } | null }> {
  const source = await seedSubtree(specs);
  let reads = 0;
  const run = db.$transaction(async (tx) => {
    const counted = new Proxy(tx, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== 'memory') return typeof value === 'function' ? value.bind(target) : value;
        return new Proxy(value as object, {
          get(model, op) {
            const fn = (model as Record<string | symbol, unknown>)[op];
            if (typeof fn !== 'function') return fn;
            return (args: { where?: { id?: unknown } } | undefined) => {
              if (['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow'].includes(String(op)) && args?.where?.id === destId) reads++;
              return (fn as (a: unknown) => unknown).call(model, args);
            };
          },
        });
      },
    }) as Prisma.TransactionClient;
    await moveNodeSubtree(counted, { ownerLimitCaller: null, principal: null, source, destLoc: 'moved', destMemoryId: destId, editor: { userId } });
  }, { timeout: 15_000 });
  const error = await run.then(() => null, (e: { extensions?: { code?: string }; message: string }) => ({ code: e.extensions?.code, message: e.message }));
  return { reads, error };
}

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'mv6701', graphName: 'mv6701/src' });
  orgId = org.id;
  srcId = graph.id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'mv6701', roles: ['ADMIN'] } })).id;
});

describe('#6701 one read of the destination per move', () => {
  it('N = 1 and N = 5 specs read the destination memory the same number of times', async () => {
    const dest = await mem('dest');
    const one = await move(1, dest);
    expect(one.error).toBeNull();
    await db.node.deleteMany({});
    const five = await move(5, dest);
    expect(five.error).toBeNull();
    expect(five.reads).toBe(one.reads);
  });

  it('a subtree with no spec still moves', async () => {
    const dest = await mem('dest');
    const none = await move(0, dest);
    expect(none.error).toBeNull();
    expect(await db.node.count({ where: { memoryId: dest } })).toBe(2);
  });
});

describe('#6701 the refusals keep their code and message', () => {
  const cases: Array<[string, () => Promise<string>, string, string]> = [
    ['an Agent\'s own system memory', () => mem('sys', { class: 'system', acceptsUploads: false }), SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE, SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_MESSAGE],
    ['an App\'s install memory', async () => {
      const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, urn: 'mv6701:app', name: 'app' } as never });
      return mem('inst', { class: 'system', acceptsUploads: false, appId: app.id, isInstallMemory: true });
    }, SPEC_NOT_ALLOWED_IN_MEMORY_CODE, SPEC_NOT_ALLOWED_IN_MEMORY_MESSAGE],
    ['an App\'s knowledge memory', async () => {
      const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, urn: 'mv6701:app2', name: 'app2' } as never });
      return mem('appk', { appId: app.id });
    }, SPEC_NOT_ALLOWED_IN_MEMORY_CODE, SPEC_NOT_ALLOWED_IN_MEMORY_MESSAGE],
  ];
  it.each(cases)('into %s, with 1 and with 5 specs, moves nothing', async (_n, make, code, message) => {
    const dest = await make();
    for (const specs of [1, 5]) {
      const r = await move(specs, dest);
      expect(r.error).toEqual({ code, message });
      expect(await db.node.count({ where: { memoryId: dest } })).toBe(0);
      await db.node.deleteMany({});
    }
  });

  it('a missing destination refuses nothing at this step', async () => {
    const r = await move(2, generateId());
    expect(r.error?.code).not.toBe(SPEC_NOT_ALLOWED_IN_AGENT_MEMORY_CODE);
    expect(r.error?.code).not.toBe(SPEC_NOT_ALLOWED_IN_MEMORY_CODE);
  });
});
