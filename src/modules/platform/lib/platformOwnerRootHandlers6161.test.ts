/**
 * #7237 (Local F2 / Blind F2 of #7221): the platform half of an owner's root change, run ALONE. The three wrappers
 * (`renameOwnerNamespacedUrns`, `mergeOwnerNamespacedUrns`, `propagateOrgUrnRename`) run core's half and then
 * platform's, and production reaches the halves through the hooks; this pins what the platform handlers do by
 * themselves: they move and alias the Agents and Apps, and leave the memories to core.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { platformOwnerRootRenamed, platformUsersMerged } from './ownerRootHandlers.js';

let user: { id: string };
let other: { id: string };
let org: { id: string };
const T = `${Date.now()}`.slice(-6);
const old = `old${T}`, fresh = `new${T}`, orgOld = `orgold${T}`, orgNew = `orgnew${T}`;

beforeEach(async () => {
  await cleanDb(db);
  user = await db.user.create({ data: { id: generateId(), githubId: 6161_000 + Math.floor(Math.random() * 900), githubUsername: `src${T}`, handle: old } });
  other = await db.user.create({ data: { id: generateId(), githubId: 6161_900 + Math.floor(Math.random() * 90), githubUsername: `tgt${T}`, handle: fresh } });
  org = await db.organization.create({ data: { id: generateId(), name: orgOld, urn: orgOld } });
});

const urns = async (ids: { memory: string; agent: string; app: string }) => ({
  memory: (await db.memory.findUniqueOrThrow({ where: { id: ids.memory } })).urn,
  agent: (await db.agent.findUniqueOrThrow({ where: { id: ids.agent } })).urn,
  app: (await db.app.findUniqueOrThrow({ where: { id: ids.app } })).urn,
});

async function owned(root: string, own: { ownerUserId: string } | { organizationId: string }) {
  const memory = await db.memory.create({
    data: { id: generateId(), name: 'M', urn: `${root}:notes`, class: 'knowledge', ...own },
  });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'G', urn: `${root}:helper`, ...own } });
  const app = await db.app.create({ data: { id: generateId(), name: 'A', urn: `${root}:tool`, ...own } });
  return { memory: memory.id, agent: agent.id, app: app.id };
}

describe('the platform handlers alone (#6161)', () => {
  it('a user rename moves and aliases the Agent and the App, and leaves the memory for core', async () => {
    const ids = await owned(old, { ownerUserId: user.id });
    await db.$transaction((tx) => platformOwnerRootRenamed(tx, { owner: { kind: 'user', id: user.id }, oldRoot: old, newRoot: fresh }));
    expect(await urns(ids)).toEqual({ memory: `${old}:notes`, agent: `${fresh}:helper`, app: `${fresh}:tool` });
    const aliases = await db.urnAlias.findMany({ where: { entityId: { in: [ids.memory, ids.agent, ids.app] } } });
    expect(aliases.map((a) => [a.entityType, a.urn]).sort()).toEqual([['AGENT', `${old}:helper`], ['APP', `${old}:tool`]]);
  });

  it('an organization rename moves and aliases the Agent and the App, and leaves the memory for core', async () => {
    const ids = await owned(orgOld, { organizationId: org.id });
    await db.$transaction((tx) =>
      platformOwnerRootRenamed(tx, { owner: { kind: 'organization', id: org.id }, oldRoot: orgOld, newRoot: orgNew, actor: user.id }),
    );
    expect(await urns(ids)).toEqual({ memory: `${orgOld}:notes`, agent: `${orgNew}:helper`, app: `${orgNew}:tool` });
    const aliases = await db.urnAlias.findMany({ where: { entityId: { in: [ids.memory, ids.agent, ids.app] } } });
    expect(aliases.map((a) => [a.entityType, a.urn]).sort()).toEqual([['AGENT', `${orgOld}:helper`], ['APP', `${orgOld}:tool`]]);
  });

  it('a merge moves the source Agent and App under the target root, and leaves the memory for core', async () => {
    const ids = await owned(old, { ownerUserId: user.id });
    await db.$transaction((tx) =>
      platformUsersMerged(tx, { sourceUserId: user.id, targetUserId: other.id, targetHandle: fresh, sourceHandle: old, memoryRemap: [] }),
    );
    const after = await urns(ids);
    expect(after.memory).toBe(`${old}:notes`);
    expect(after.agent.startsWith(`${fresh}:`)).toBe(true);
    expect(after.app.startsWith(`${fresh}:`)).toBe(true);
    expect((await db.agent.findUniqueOrThrow({ where: { id: ids.agent } })).ownerUserId).toBe(other.id);
  });

  it('a merge without core\'s memory remap is refused, not run as a no-op', async () => {
    const ids = await owned(old, { ownerUserId: user.id });
    await expect(
      db.$transaction((tx) => platformUsersMerged(tx, { sourceUserId: user.id, targetUserId: other.id, targetHandle: fresh, sourceHandle: old })),
    ).rejects.toThrow('core merge handler did not provide memory remaps');
    expect((await urns(ids)).agent).toBe(`${old}:helper`);
  });
});
