/** #6198: concurrent organization and memory renames retain the committed roots and aliases. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { pauseAfter, raceUnderPause, type Pause } from '../../../../shared/test/integration/orgRenameRaceHarness.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { resolveMemoryRef } from '../../lib/entityRef/memoryRef.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const M = resolvers.Mutation as any;
const OLD = 'old6198.test';
const NEW = 'new6198.test';
let orgId: string;
let memoryId: string;
let ctx: Context;
let pause: Pause | undefined;
beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const user = await db.user.create({ data: { handle: 'owner6198', roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Race', urn: OLD } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { organizationId: orgId, urn: `${OLD}:notes`, name: 'Notes', class: 'knowledge' } });
  memoryId = memory.id;
  ctx = { db, userId: user.id, roles: ['READER'] };
});
afterEach(() => { pause?.release(); pause?.restore(); pause = undefined; });
const renameOrg = () => M.updateOrganization({}, { ref: orgId, urn: NEW }, ctx);
const renameMemory = () => M.updateMemory({}, { ref: memoryId, urn: 'changed' }, ctx);

describe('#6198 memory and organization renames', () => {
  it('cascade first: memory uses the settled root and both held URNs resolve', async () => {
    pause = pauseAfter('UPDATE memories m');
    const result = await raceUnderPause(pause, renameOrg, renameMemory);
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).urn).toBe(`${NEW}:changed`);
    for (const urn of [`${OLD}:notes`, `${NEW}:notes`]) {
      await expect(resolveMemoryRef(db, `hrn:mem:${urn}`)).resolves.toMatchObject({ id: memoryId });
    }
    expect(await db.urnAlias.findFirst({ where: { entityType: 'MEMORY', entityId: memoryId, urn: `${OLD}:changed` } })).toBeNull();
  }, 60_000);
});
