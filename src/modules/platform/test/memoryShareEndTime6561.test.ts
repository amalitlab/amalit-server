/**
 * #6561 (hrn:node:hadronmemory.com:specs:cor:dmo:060:08): the doors of the share end time that live in `platform`: MCP (4, through
 * `prismaAuthDeps.getMemoryShare`), `effectiveAccess` (5) and a personal App key's reach through its owner's shares (6). The
 * GraphQL doors are in core's `resolvers.shareEndTime6561.test.ts`. Every "after T" moves the row's end time with SQL: no job.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { computeEffectiveAccess } from '../lib/auth/effectiveAccess.js';
import { personalAppKeyReadIds } from '../lib/auth/personalAppKeyRead.js';
import { prismaAuthDeps } from '../lib/auth/prismaAuthDeps.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let ada: { id: string };
let ben: { id: string };
let P: { id: string; urn: string };

const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
const mcp = () => createTestableMcpServer({ userId: ben.id, roles: [], clientId: `user:${ben.id}` } as never);
async function lapse() {
  await db.$executeRaw`UPDATE memory_shares SET ends_at = (clock_timestamp() AT TIME ZONE 'UTC') - interval '1 second' WHERE memory_id = ${P.id} AND grantee_id = ${ben.id}`;
}
const shareTo = (role: 'reader' | 'writer', endsAt: Date | null) =>
  db.memoryShare.create({ data: { memoryId: P.id, granteeId: ben.id, grantorId: ada.id, role, endsAt } });

beforeEach(async () => {
  await cleanDb(db);
  ada = await db.user.create({ data: { id: generateId(), githubId: 656201, githubUsername: 'ada6561p', handle: 'ada6561p' } });
  ben = await db.user.create({ data: { id: generateId(), githubId: 656202, githubUsername: 'ben6561p', handle: 'ben6561p' } });
  P = await db.memory.create({ data: { id: generateId(), urn: 'ada6561p:p', name: 'p', class: 'personal', userId: ada.id, ownerUserId: ada.id }, select: { id: true, urn: true } });
  await db.node.create({ data: { id: generateId(), memoryId: P.id, loc: 'probe', name: 'probe', content: 'sentinel6561p' } });
});

describe('#6561 door 4: MCP', () => {
  // `hadron_get_node` and the MCP write tools judge a personal memory by its owner alone and never admitted a share's grantee
  // (`canReadMemoryRow`: `auth.userId !== memory.userId`), so they have no share door to close. What MCP does serve a grantee is
  // search, which runs the GraphQL gate, and the `getMemoryShare` dep of the access predicate, which both read the end time.
  it('before T Ben searches P over MCP; after T the search finds nothing, as for a memory he was never given', async () => {
    await shareTo('reader', hours(1));
    const find = () => mcp().callToolText('hadron_find_nodes', { query: 'sentinel6561p', allMemories: true });
    expect(await find()).toContain(`hrn:node:${P.urn}:probe`);
    await lapse();
    const afterLapse = await find();
    expect(afterLapse).not.toContain(P.urn);
    await db.memoryShare.deleteMany({ where: { memoryId: P.id } });
    expect(await find()).toEqual(afterLapse);
  });

  it('the share lookup of the access predicate (getMemoryShare) answers the role before T and null after', async () => {
    await shareTo('writer', hours(1));
    const deps = prismaAuthDeps(db);
    expect(await deps.getMemoryShare(P.id, ben.id)).toEqual({ role: 'writer' });
    await lapse();
    expect(await deps.getMemoryShare(P.id, ben.id)).toBeNull();
  });

  it('5 control: a share with no end time searches on MCP as today', async () => {
    await shareTo('reader', null);
    expect(await mcp().callToolText('hadron_find_nodes', { query: 'sentinel6561p', allMemories: true })).toContain(`hrn:node:${P.urn}:probe`);
  });
});

describe('#6561 door 5: effectiveAccess', () => {
  it('reports the share\'s read before T and no access after', async () => {
    await shareTo('writer', hours(1));
    const row = (await db.memory.findUnique({ where: { id: P.id } }))!;
    const access = () => computeEffectiveAccess(db, { id: ben.id, roles: [] }, { kind: 'memory', memory: row as never });
    expect(await access()).toMatchObject({ canRead: true, canWrite: true });
    await lapse();
    expect(await access()).toMatchObject({ canRead: false, canWrite: false });
  });
});

describe('#6561 door 6: a personal App key reads its owner\'s shares', () => {
  it('the owner\'s personal App key reads P before T and stops after T', async () => {
    const app = await db.app.create({ data: { id: generateId(), name: 'ben app', urn: 'ben6561p:app', ownerUserId: ben.id } });
    const agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'ben6561p:agent', ownerUserId: ben.id } });
    await createDbAppAgent(db, app.id, agent.id);
    await shareTo('reader', hours(1));
    const auth = { appId: app.id, appKeyId: generateId(), roles: ['READER'], clientId: `app:${app.id}` } as never;
    expect(await personalAppKeyReadIds(db, auth)).toContain(P.id);
    expect(await createTestableMcpServer(auth).callToolText('hadron_list_memories', {})).toContain(P.urn);
    await lapse();
    expect(await personalAppKeyReadIds(db, auth)).not.toContain(P.id);
    expect(await createTestableMcpServer(auth).callToolText('hadron_list_memories', {})).not.toContain(P.urn);
  });
});
