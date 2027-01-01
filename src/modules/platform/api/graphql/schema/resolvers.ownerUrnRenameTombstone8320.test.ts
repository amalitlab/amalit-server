/**
 * #8320 — a handle rename (`updateMyProfile`) reclaims the soft-deleted Agents parked in the namespace it moves into, but
 * keeps a tombstone an install memory still records (`install_of_agent_id`), like the other three reclaim paths
 * (`agentTombstone.ts`, `cloneAgent.ts`, `mergeOwnerNamespacedUrns.ts`; cor:agt:040:06: an install memory outlives the
 * uninstall and keeps its record of its Agent). A detached install memory (the reference cleared by an erasure, R94)
 * reserves nothing. Everything runs through the real `updateMyProfile`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const ctx = (over: Partial<Context> = {}): Context => ({ db, workerCredential: null, ...over });

let userId: string;
let orgId: string;
let appId: string;

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { id: generateId(), name: 'Renamer', handle: 'old-handle', roles: ['READER'] } })).id;
  const org = await db.organization.create({ data: { id: generateId(), name: 'host-org', urn: `host-org-${generateId()}` } });
  orgId = org.id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'host-app', urn: `${org.urn}:host-app`, organizationId: org.id } })).id;
});

/** A soft-deleted Agent parked at `urn`, with an install memory that records it (`referenced`) or no longer does. */
async function tombstone(urn: string, kind: 'referenced' | 'detached' | 'unreferenced'): Promise<string> {
  const agentId = generateId();
  await db.agent.create({ data: { id: agentId, name: urn, urn, ownerUserId: userId, deletedAt: new Date() } });
  if (kind !== 'unreferenced') {
    await db.memory.create({
      data: {
        id: generateId(), class: 'system', appId, organizationId: orgId, isInstallMemory: true,
        installOfAgentId: kind === 'referenced' ? agentId : null, name: `install ${urn}`, urn: `${urn}-install`,
      },
    });
  }
  return agentId;
}

const rename = () => resolvers.Mutation.updateMyProfile({}, { handle: 'new-handle' }, ctx({ userId, roles: ['READER'] }));
const exists = async (id: string) => (await db.agent.count({ where: { id } })) === 1;

describe('#8320 — a handle rename keeps an Agent tombstone an install memory still records', () => {
  it('keeps a referenced tombstone and its install memory; reclaims an unreferenced one', async () => {
    const referenced = await tombstone('new-handle:kept', 'referenced');
    const unreferenced = await tombstone('new-handle:reclaimed', 'unreferenced');
    await rename();
    expect(await exists(referenced), 'referenced tombstone survives').toBe(true);
    expect((await db.memory.findFirstOrThrow({ where: { urn: 'new-handle:kept-install' } })).installOfAgentId).toBe(referenced);
    expect(await exists(unreferenced), 'unreferenced tombstone is reclaimed').toBe(false);
  });

  it('a detached install memory (reference cleared by an erasure) does not keep the tombstone', async () => {
    const detached = await tombstone('new-handle:detached', 'detached');
    await rename();
    expect(await exists(detached)).toBe(false);
    expect(await db.memory.count({ where: { urn: 'new-handle:detached-install' } }), 'the install memory itself stays').toBe(1);
  });
});

describe('#8320 — a kept tombstone meets a URN the rename moves in', () => {
  it('is refused as a taken name (CONFLICT), not an internal error, and nothing moves', async () => {
    const c = ctx({ userId, roles: ['READER'] });
    const agent = await resolvers.Mutation.createAgent({}, { name: 'My Agent' }, c);
    const kept = await tombstone('new-handle:my-agent', 'referenced');
    await expect(rename()).rejects.toMatchObject({
      message: 'The name "new-handle" is already taken.',
      extensions: { code: 'CONFLICT' },
    });
    expect(await exists(kept), 'the kept tombstone is untouched').toBe(true);
    expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).urn, 'the Agent did not move').toBe('old-handle:my-agent');
    expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).handle, 'the handle is unchanged').toBe('old-handle');
  });
});
