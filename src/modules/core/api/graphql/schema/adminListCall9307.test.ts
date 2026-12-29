/**
 * #9307: the call site. `adminCandidateWhere` is pinned on its own (memberAppSpaceCandidates9051.test.ts); this pins that the
 * platform admin's branch of GraphQL `getAccessibleMemoryIds` hands `findMany` the foreign-identity exclusion, inside `AND`,
 * for the whole list and for a point read. The row gate refuses foreign rows later, so a lost exclusion is invisible to the
 * ids the caller gets; only the `where` shows it.
 */
import { beforeEach, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { foreignIdentityScopedMemoryFilter } from '../../../lib/auth/memoryOwnership.js';
import { memberAppSpaceWhere } from '../../../lib/auth/memberAppSpaceCandidates.js';
import { getAccessibleMemoryIds } from './resolvers.helpers.js';
import type { Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let adminId: string;
/** What the admin branch builds for a person: the exclusion, or the member arm of an App they belong to (#8991). */
const EXCLUSION = () => [{ OR: [{ NOT: foreignIdentityScopedMemoryFilter(adminId) }, memberAppSpaceWhere({ userId: adminId })] }];
beforeEach(async () => {
  await cleanDb(db);
  adminId = generateId();
  await db.user.create({ data: { id: adminId, githubId: 93_070, githubUsername: `adm-${Date.now()}`, handle: `adm${Date.now() % 100000}`, roles: ['ADMIN'] } });
});

/** The `where` of every `memory.findMany` the call makes, read through a wrapper around the real client. */
async function wheresOf(only?: string): Promise<any[]> {
  const wheres: any[] = [];
  const spy = new Proxy(db, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (key !== 'memory') return value;
      return new Proxy(value, {
        get(model, method, r) {
          const fn = Reflect.get(model, method, r);
          return method === 'findMany' ? (args: any) => { wheres.push(args?.where); return fn.call(model, args); } : fn;
        },
      });
    },
  });
  await getAccessibleMemoryIds({ db: spy, userId: adminId, roles: ['ADMIN'] } as unknown as Context, only);
  return wheres;
}

it('the admin list passes the foreign-identity exclusion inside AND, and a live-only filter', async () => {
  const where = (await wheresOf()).find((w) => w?.AND);
  expect(where).toBeDefined();
  expect(where.deletedAt).toBeNull();
  expect(where.AND).toStrictEqual(EXCLUSION());
});

it('a point read keeps its id filter next to the exclusion', async () => {
  const id = generateId();
  const where = (await wheresOf(id)).find((w) => w?.AND);
  expect(where).toBeDefined();
  expect(where.id).toBeDefined();
  expect(where.AND).toStrictEqual(EXCLUSION());
});
