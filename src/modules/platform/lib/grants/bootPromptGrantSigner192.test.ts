/**
 * hadron-internal#192 (cor:dmo:050:13, cor:acl:140:02; QVF answer A): the use-time recheck of a `bootprompt.compile.approve` grant
 * applies the signing rule (`APP_MANAGER_OWN_RIGHT`) for every scope, so a signer who manages the App by a platform role alone admits nothing.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import { upsertPlatformActions } from './actions.js';
import { findBatchGrant, hasBatchGrant, BOOT_PROMPT_BATCH_ACTION } from './bootPromptGrant.js';
import { DB_NOW, insertGrantUnguarded, raw, type World } from '../../test/grantFixtures3668.js';

let orgId: string, appId: string, agentId: string, workerId: string, installId: string, agentMemId: string;
const nodes: Record<'WORKER' | 'APP_ROLE' | 'AGENT_SYSTEM', { id: string; memoryId: string; loc: string }> = {} as never;

const mkNode = async (memoryId: string, loc: string) => {
  const n = await db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'x', role: 'boot-prompt' } });
  return { id: n.id, memoryId, loc };
};
const user = (handle: string, roles: string[], org?: 'ADMIN' | 'OWNER', revoked = false) =>
  db.user.create({ data: { handle, roles: roles as never } }).then(async (u) => {
    if (org) await db.orgMember.create({ data: { organizationId: orgId, userId: u.id, role: org, ...(revoked ? { deletedAt: new Date() } : {}) } });
    return u;
  });
/** A live batch grant naming `nodeId`, signed by `issuer`; `ageMinutes` places the activation (a grant signed before #8149 is older). */
const grant = (nodeId: string, issuer: string, ageMinutes = 1) => insertGrantUnguarded({ appId, userId: issuer } as unknown as World, {
  user_id: null, worker_id: workerId, action: BOOT_PROMPT_BATCH_ACTION, action_values: { compiledNode: [nodeId] },
  activated_at: raw(`${DB_NOW} - interval '${ageMinutes} minutes'`), verification_kind: 'passkey', verified_by: issuer, issuer_user_id: issuer,
  expires_at: raw(`${DB_NOW} + interval '1 hour'`),
} as never);

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'O192', urn: 'o192.example' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), name: 'A192', urn: 'o192.example:app', organizationId: orgId } })).id;
  agentMemId = (await db.memory.create({ data: { id: generateId(), class: 'system', name: 'sys', urn: 'o192.example:sys', organizationId: orgId } })).id;
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'Ag', urn: 'o192.example:agent', organizationId: orgId, systemMemoryId: agentMemId } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  installId = (await db.memory.create({
    data: { id: generateId(), class: 'system', name: 'inst', urn: 'o192.example:inst', organizationId: orgId, appId, installOfAgentId: agentId, isInstallMemory: true },
  })).id;
  workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: 'W', slug: 'w192' } })).id;
  nodes.WORKER = await mkNode(installId, `boot:workers:${workerId}:compiled`);
  nodes.APP_ROLE = await mkNode(installId, 'boot:compiled');
  nodes.AGENT_SYSTEM = await mkNode(agentMemId, 'boot:compiled');
});

const SCOPES = ['AGENT_SYSTEM', 'APP_ROLE', 'WORKER'] as const;

describe.each(SCOPES)('use time, scope %s', (scope) => {
  it('a signer with their own right (org ADMIN): honoured', async () => {
    const s = await user('own', [], 'ADMIN');
    const g = await grant(nodes[scope].id, s.id);
    expect(await findBatchGrant(db, workerId, nodes[scope])).toBe(g);
  });

  it('a signer who manages the App by a platform role alone: not honoured', async () => {
    const s = await user('plat', ['ADMIN']);
    await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });

  it('a grant signed by a platform role alone before #8149 (older activation): not honoured', async () => {
    const s = await user('plat-old', ['OWNER']);
    await grant(nodes[scope].id, s.id, 50);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });

  it('a signer who lost their own right but keeps a platform role: not honoured', async () => {
    const s = await user('lost', ['ADMIN'], 'ADMIN', true);
    await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });

  it('a platform role AND their own right: honoured', async () => {
    const s = await user('both', ['ADMIN'], 'ADMIN');
    await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(true);
  });

  // #9249 item 2: neither route (no platform role, no organization role, no App membership).
  it('a signer who manages the App by neither route: not honoured', async () => {
    const stranger = await user('stranger', []);
    const contributor = await user('contrib', [], undefined);
    await db.orgMember.create({ data: { organizationId: orgId, userId: contributor.id, role: 'CONTRIBUTOR' } });
    for (const s of [stranger, contributor]) await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });
});

// #9249 item 3: a user-owned App (no organization): its owner manages it in their own right, a platform role never does.
describe.each(['APP_ROLE', 'WORKER'] as const)('use time, a user-owned App, scope %s', (scope) => {
  let ownerId: string;
  beforeEach(async () => {
    ownerId = (await db.user.create({ data: { handle: 'owner192', roles: [] } })).id;
    appId = (await db.app.create({ data: { id: generateId(), name: 'U192', urn: 'owner192:app', ownerUserId: ownerId } })).id;
    agentId = (await db.agent.create({ data: { id: generateId(), name: 'UAg', urn: 'owner192:agent', ownerUserId: ownerId } })).id;
    await db.appAgent.create({ data: { appId, agentId } });
    installId = (await db.memory.create({
      data: { id: generateId(), class: 'system', name: 'uinst', urn: 'owner192:inst', ownerUserId: ownerId, appId, installOfAgentId: agentId, isInstallMemory: true },
    })).id;
    workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId, name: 'UW', slug: 'uw192' } })).id;
    nodes.WORKER = await mkNode(installId, `boot:workers:${workerId}:compiled`);
    nodes.APP_ROLE = await mkNode(installId, 'boot:compiled');
  });

  it('its owner: honoured', async () => {
    const g = await grant(nodes[scope].id, ownerId);
    expect(await findBatchGrant(db, workerId, nodes[scope])).toBe(g);
  });

  it('a platform admin who does not own it: not honoured', async () => {
    const s = await user('plat-u', ['ADMIN']);
    await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });

  it('a signer who manages it by neither route: not honoured', async () => {
    const s = await user('stranger-u', []);
    await grant(nodes[scope].id, s.id);
    expect(await hasBatchGrant(db, workerId, nodes[scope])).toBe(false);
  });
});
