/**
 * #9139: the write transaction of `searchReplaceInNodes` (the door behind `amalit_replace_text`) carries an explicit
 * timeout. A 101-node replace did its work in one interactive transaction on Prisma's 5 s default, so a slow runner
 * expired it ("Transaction already closed", P2028) and the tool answered an error for a write that was fine.
 *
 * The slowdown is real, not mocked: a trigger on `nodes` sleeps on every changed row, so the write takes longer than the
 * old 5 s default whatever the machine's speed. The trigger is dropped after each test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const NODES = 101; // the smallest write that goes past the 100-node lint cap of amalit_replace_text (bulkWriteTools.ts)
const SLEEP_SECONDS = 0.06; // 101 rows x 60 ms = 6.1 s of waiting: past the 5 s default, far under the explicit limit

let userId: string;
let memoryId: string;
const ctx = (): Context => ({ workerCredential: null, db, userId, roles: [], clientId: `user:${userId}` });

async function slowEveryContentWrite(): Promise<void> {
  await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION slow_node_write_9139() RETURNS trigger AS $$
    BEGIN PERFORM pg_sleep(${SLEEP_SECONDS}); RETURN NEW; END; $$ LANGUAGE plpgsql`);
  await db.$executeRawUnsafe(`CREATE TRIGGER slow_node_write_9139 BEFORE UPDATE OF content ON nodes
    FOR EACH ROW WHEN (NEW.content IS DISTINCT FROM OLD.content) EXECUTE FUNCTION slow_node_write_9139()`);
}

async function dropSlowdown(): Promise<void> {
  await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS slow_node_write_9139 ON nodes');
  await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS slow_node_write_9139()');
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'rt-org', urn: 'rt-org-9139' } });
  const user = await db.user.create({ data: { githubId: 913900, githubUsername: 'rt-admin', handle: 'rt-admin' } });
  userId = user.id;
  await db.orgMember.create({ data: { organizationId: org.id, userId, role: 'ADMIN' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'rt-org-9139:mem', name: 'mem', class: 'knowledge' },
  })).id;
  await db.node.createMany({
    data: Array.from({ length: NODES }, (_, i) => ({ id: generateId(), memoryId, loc: `n${i}`, name: `n${i}`, content: 'REPLACE_ME' })),
  });
});

afterEach(dropSlowdown);

describe('#9139: a 101-node replace is not expired by a slow write', () => {
  it('commits all 101 rows when the write takes longer than the old 5 s default', async () => {
    await slowEveryContentWrite();
    const started = Date.now();
    const result = await resolvers.Mutation.searchReplaceInNodes(null, {
      input: { memoryRefs: [memoryId], fields: ['content'], oldText: 'REPLACE_ME', newText: 'DONE', dryRun: false },
    }, ctx());
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeGreaterThan(5_000); // the case really is past the old default
    expect(result.nodesChanged).toBe(NODES);
    expect(await db.node.count({ where: { memoryId, content: 'DONE' } })).toBe(NODES);
    expect(await db.node.count({ where: { memoryId, content: 'REPLACE_ME' } })).toBe(0);
  }, 60_000);
});
