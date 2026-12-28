/**
 * hadron-internal#135 (hrn:node:hadronmemory.com:specs:cor:dmo:050:13, hrn:node:hadronmemory.com:specs:cor:acl:140:08): the
 * standing the signer of a grant needs when what it names belongs to an Agent's own system memory. Signing asks
 * `requireActionIssuer`; reading asks both read gates, MCP (`canReadMemory`) and GraphQL (`getAccessibleMemoryIds`).
 *
 * Agent R is Acme's and Agent N is Ana's; both are installed in Acme's App, where the signing pins and the edit grant live. An App
 * whose holder is licensed for an installed Agent reads its system memory with no grant at all (cor:acl:010:01), so the read pins
 * use Beta's App `guest`: both Agents are installed there and Beta holds no licence, and only the grant opens their memories. The
 * ACTIVE rows are written around the signing ceremony (`insertGrantUnguarded`), so the read pins judge the read alone.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { getAccessibleMemoryIds, holdsContentReadIndependently } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { canReadMemory } from '../../../core/mcp/access-control.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { deleteUserAccount } from '../../../auth/controller/operations/deleteUser.js';
import { registerOwnRightReader } from '../appMemoryLinks.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import { upsertPlatformActions } from './actions.js';
import { requireActionIssuer } from './issuers.js';
import { hasUsableEditGrant } from './bootPromptGrant.js';
import { grantReadReachDetailFor } from './readGrant.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../test/grantFixtures3668.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
type Person = { id: string; roles: string[] };
type AgentRow = { id: string; systemMemoryId: string };

let acme: { id: string; urn: string };
let app: { id: string };
let guest: { id: string };
let keyId: string;
let ana: Person, pat: Person, olga: Person, admin: Person, owner: Person;
let agentN: AgentRow, agentR: AgentRow;

const ctxOf = (p: Person) => ({ db, userId: p.id, roles: p.roles }) as unknown as Context;
async function person(name: string, roles: string[] = []): Promise<Person> {
  const row = await db.user.create({ data: { id: generateId(), name, handle: `${name}-${generateId().slice(-6).toLowerCase()}`, roles: roles as never } });
  return { id: row.id, roles };
}
const setRole = (p: Person, role: 'READER' | 'CONTRIBUTOR' | 'ADMIN' | 'OWNER') => db.orgMember.upsert({
  where: { organizationId_userId: { organizationId: acme.id, userId: p.id } },
  create: { organizationId: acme.id, userId: p.id, role }, update: { role },
});
const sign = (p: Person, action: string, values: unknown) =>
  requireActionIssuer(ctxOf(p), action, app.id, values).then(() => 'OK', (e: any) => e?.extensions?.code ?? String(e));

const run = (appId = guest.id) => ({ appId, roles: [], clientId: 'run:r135' }) as unknown as AuthContext;
const key = () => ({ appId: guest.id, appKeyId: keyId, roles: [], clientId: `app:${guest.id}` }) as unknown as AuthContext;
/** What a userless run and a scoped key read of `memoryId`, on both gates: one answer, or the four that differ. */
async function reads(memoryId: string): Promise<boolean | boolean[]> {
  const all: boolean[] = [];
  for (const auth of [run(), key()]) {
    all.push(await canReadMemory(db as never, auth, memoryId));
    all.push((await getAccessibleMemoryIds({ db, ...auth } as unknown as Context, memoryId)).includes(memoryId));
  }
  return all.every((x) => x === all[0]) ? all[0]! : all;
}
const readGrant = (issuer: Person, values: Record<string, unknown>, appId = guest.id) => insertGrantUnguarded({ appId, userId: issuer.id } as World, {
  user_id: null, grantee_app_id: appId, issuer_user_id: issuer.id, action: 'memory.read', action_values: values as never,
  activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: issuer.id,
});
const deleteAccount = (p: Person) => deleteUserAccount(db as never, { targetUserId: p.id, actorUserId: p.id } as never);
const knowledge = () => db.memory.create({ data: {
  id: generateId(), class: 'knowledge', name: 'k', urn: `${acme.urn}:k-${generateId().slice(-8).toLowerCase()}`, organizationId: acme.id, visibility: 'ORGANIZATION',
} });
const node = (memoryId: string, loc: string) => db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'info', content: 'x' } as never });

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const tag = generateId().slice(-8).toLowerCase();
  acme = await db.organization.create({ data: { id: generateId(), name: 'Acme', urn: `acme-${tag}.example` } });
  [ana, pat, olga, admin, owner] = [
    await person('ana'), await person('pat', ['ADMIN']), await person('olga', ['OWNER']), await person('admin'), await person('owner'),
  ];
  await setRole(admin, 'ADMIN');
  await setRole(owner, 'OWNER');
  const r = await M.createAgent!({}, { orgRef: acme.id, name: 'Agent R' }, ctxOf(admin));
  const n = await M.createAgent!({}, { name: 'Agent N' }, ctxOf(ana));
  agentR = { id: r.id, systemMemoryId: r.systemMemoryId };
  agentN = { id: n.id, systemMemoryId: n.systemMemoryId };
  app = await db.app.create({ data: { id: generateId(), organizationId: acme.id, name: 'X', urn: `${acme.urn}:x` } as never });
  const beta = await db.organization.create({ data: { id: generateId(), name: 'Beta', urn: `beta-${tag}.example` } });
  guest = await db.app.create({ data: { id: generateId(), organizationId: beta.id, name: 'G', urn: `${beta.urn}:g` } as never });
  for (const a of [agentR, agentN]) for (const p of [app, guest]) await db.appAgent.create({ data: { appId: p.id, agentId: a.id } as never });
  await setRole(ana, 'CONTRIBUTOR'); // hadron-internal#125: an owner of an org App is a live member of it
  await db.appMember.create({ data: { appId: app.id, userId: ana.id, role: 'owner' } });
  keyId = (await db.appKey.create({ data: { appId: guest.id, keyHash: generateId(), keyPreview: 'k' } })).id;
  await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, (await person('host')).id);
});

describe('who signs a memory.read grant on an Agent\'s system memory', () => {
  it('the Agent\'s managers in their own right sign it, alone and in a list', async () => {
    const k = await knowledge();
    for (const p of [pat, olga]) {
      for (const a of [agentR, agentN]) {
        expect(await sign(p, 'memory.read', { memory: a.systemMemoryId })).toBe('FORBIDDEN');
        expect(await sign(p, 'memory.read', { memory: [k.id, a.systemMemoryId] })).toBe('FORBIDDEN');
      }
    }
    expect(await sign(ana, 'memory.read', { memory: agentN.systemMemoryId })).toBe('OK');
    for (const p of [admin, owner]) expect(await sign(p, 'memory.read', { memory: agentR.systemMemoryId })).toBe('OK');
  });

  it('a platform admin who is made an ADMIN of the organization signs as that, for its Agent only', async () => {
    await setRole(pat, 'ADMIN');
    expect(await sign(pat, 'memory.read', { memory: agentR.systemMemoryId })).toBe('OK');
    expect(await sign(pat, 'memory.read', { memory: agentN.systemMemoryId })).toBe('FORBIDDEN');
  });
});

describe('who signs a bootprompt.source.edit grant', () => {
  it('on a source in an Agent\'s own system memory: the Agent\'s managers in their own right', async () => {
    const [ofR, ofN] = [await node(agentR.systemMemoryId, 'boot:source'), await node(agentN.systemMemoryId, 'boot:source')];
    for (const p of [pat, olga]) {
      for (const s of [ofR, ofN]) expect(await sign(p, 'bootprompt.source.edit', { sourceNode: s.id })).toBe('FORBIDDEN');
    }
    for (const p of [admin, owner]) expect(await sign(p, 'bootprompt.source.edit', { sourceNode: ofR.id })).toBe('OK');
    expect(await sign(ana, 'bootprompt.source.edit', { sourceNode: ofN.id })).toBe('OK'); // manages N, and the App as its owner member
    await setRole(pat, 'ADMIN');
    expect(await sign(pat, 'bootprompt.source.edit', { sourceNode: ofR.id })).toBe('OK');
  });

  it('a list of sources is judged by each of them', async () => {
    const [ofR, other] = [await node(agentR.systemMemoryId, 'boot:source'), await node((await knowledge()).id, 'boot:source')];
    expect(await sign(pat, 'bootprompt.source.edit', { sourceNode: [other.id, ofR.id] })).toBe('FORBIDDEN');
    expect(await sign(admin, 'bootprompt.source.edit', { sourceNode: [other.id, ofR.id] })).toBe('OK');
  });

  it('a deleted source node is judged like a live one', async () => {
    const s = await node(agentR.systemMemoryId, 'boot:source');
    await db.node.update({ where: { id: s.id }, data: { deletedAt: new Date() } });
    expect(await sign(pat, 'bootprompt.source.edit', { sourceNode: s.id })).toBe('FORBIDDEN');
    expect(await sign(admin, 'bootprompt.source.edit', { sourceNode: s.id })).toBe('OK');
  });

  it('on a source in the App\'s install memory nothing changes: whoever manages the App', async () => {
    const install = await db.memory.create({ data: {
      id: generateId(), class: 'system', name: 'install', urn: `${acme.urn}:install`, organizationId: acme.id, appId: app.id,
      installOfAgentId: agentR.id, isInstallMemory: true,
    } as never });
    const s = await node(install.id, 'boot:source');
    for (const p of [pat, admin, ana]) expect(await sign(p, 'bootprompt.source.edit', { sourceNode: s.id })).toBe('OK');
    expect(await sign(await person('stranger'), 'bootprompt.source.edit', { sourceNode: s.id })).toBe('FORBIDDEN');
    // Nor in a memory of another class: Ana manages the App, not this memory.
    const other = await node((await knowledge()).id, 'boot:source');
    expect(await sign(ana, 'bootprompt.source.edit', { sourceNode: other.id })).toBe('OK');
  });
});

describe('a memory.read grant on an Agent\'s system memory reads while its signer could sign it', () => {
  const cases = () => [['R, by an ADMIN', admin, agentR], ['R, by an OWNER', owner, agentR], ['N, by its owner', ana, agentN]] as const;

  it('without a grant nothing is read where the App\'s holder has no licence; Acme\'s own App reads R by its installation', async () => {
    for (const a of [agentR, agentN]) expect(await reads(a.systemMemoryId)).toBe(false);
    expect(await canReadMemory(db as never, run(app.id), agentR.systemMemoryId)).toBe(true);
  });

  it('reads while the signer manages the Agent', async () => {
    for (const [name, signer, agent] of cases()) {
      await readGrant(signer, { memory: agent.systemMemoryId });
      expect(await reads(agent.systemMemoryId), name).toBe(true);
    }
  });

  it('a signer who never managed the Agent: nothing, also after the account is closed or its link is gone', async () => {
    for (const [name, agent] of [['R', agentR], ['N', agentN]] as const) {
      const signer = await person('platform', ['ADMIN']);
      const id = await readGrant(signer, { memory: agent.systemMemoryId });
      expect(await reads(agent.systemMemoryId), `${name}, live`).toBe(false);
      await db.user.update({ where: { id: signer.id }, data: { deletedAt: new Date() } });
      expect(await reads(agent.systemMemoryId), `${name}, closed`).toBe(false);
      await db.$executeRaw`UPDATE grants SET issuer_user_id = NULL WHERE id = ${id}`;
      expect(await reads(agent.systemMemoryId), `${name}, no link`).toBe(false);
    }
  });

  it('the account deletion itself ends the read, an ADMIN\'s or an OWNER\'s alike; the grant row stays, active and without its link', async () => {
    await setRole(await person('second-owner'), 'OWNER'); // the only OWNER's account cannot be deleted
    for (const [name, signer] of [['ADMIN', admin], ['OWNER', owner]] as const) {
      const id = await readGrant(signer, { memory: agentR.systemMemoryId });
      expect(await reads(agentR.systemMemoryId), name).toBe(true);
      await deleteAccount(signer);
      expect(await reads(agentR.systemMemoryId), `${name}, deleted`).toBe(false);
      expect(await db.grant.findUniqueOrThrow({ where: { id }, select: { issuerUserId: true, revokedAt: true } })).toEqual({ issuerUserId: null, revokedAt: null });
    }
  });

  it('only the grant stops: an App whose holder is licensed for the Agent reads on after the signer\'s account is deleted', async () => {
    const both = async () => [
      await canReadMemory(db as never, run(app.id), agentR.systemMemoryId),
      (await getAccessibleMemoryIds({ db, ...run(app.id) } as unknown as Context, agentR.systemMemoryId)).includes(agentR.systemMemoryId),
    ];
    for (const appId of [app.id, guest.id]) await readGrant(admin, { memory: agentR.systemMemoryId }, appId);
    expect([await both(), await reads(agentR.systemMemoryId)]).toEqual([[true, true], true]);
    await deleteAccount(admin);
    expect([await both(), await reads(agentR.systemMemoryId)]).toEqual([[true, true], false]);
  });

  it('a signer who is demoted, or removed from the organization: nothing, and again once they manage the Agent', async () => {
    await readGrant(admin, { memory: agentR.systemMemoryId });
    await setRole(admin, 'READER');
    expect(await reads(agentR.systemMemoryId), 'demoted').toBe(false);
    await setRole(admin, 'ADMIN');
    expect(await reads(agentR.systemMemoryId), 'ADMIN again').toBe(true);
    await db.orgMember.updateMany({ where: { organizationId: acme.id, userId: admin.id }, data: { deletedAt: new Date() } });
    expect(await reads(agentR.systemMemoryId), 'removed').toBe(false);
  });

  it('reading the memory is not enough: a signer who reads it and does not manage the Agent counts for nothing', async () => {
    // Today only an Agent's managers read its system memory in their own right, so the read alone would give the same answers. The
    // stand-in reader says yes to everyone, which leaves the managing rule as the only one that can refuse.
    const member = await person('member');
    await setRole(member, 'CONTRIBUTOR');
    registerOwnRightReader(async () => true);
    try {
      await readGrant(member, { memory: agentR.systemMemoryId });
      expect(await reads(agentR.systemMemoryId)).toBe(false);
      await setRole(member, 'ADMIN');
      expect(await reads(agentR.systemMemoryId)).toBe(true);
    } finally {
      registerOwnRightReader((ctx, memoryId) => holdsContentReadIndependently(ctx as unknown as Context, memoryId));
    }
  });

  it('a branch grant is judged alike', async () => {
    const branches = async () => [...(await grantReadReachDetailFor(db, run())).branches.keys()];
    await readGrant(admin, { memory: agentR.systemMemoryId, branch: 'docs' });
    expect(await branches()).toEqual([agentR.systemMemoryId]);
    await db.user.update({ where: { id: admin.id }, data: { deletedAt: new Date() } });
    expect(await branches()).toEqual([]);
  });

  it('another live manager\'s grant on the same memory still reads', async () => {
    await readGrant(admin, { memory: agentR.systemMemoryId });
    await readGrant(owner, { memory: agentR.systemMemoryId });
    await db.user.update({ where: { id: admin.id }, data: { deletedAt: new Date() } });
    expect(await reads(agentR.systemMemoryId)).toBe(true);
  });

  it('every other memory keeps the rule of cor:acl:140:08: one grant naming both kinds keeps the knowledge memory', async () => {
    const k = await knowledge();
    const id = await readGrant(admin, { memory: [agentR.systemMemoryId, k.id] });
    expect([await reads(agentR.systemMemoryId), await reads(k.id)]).toEqual([true, true]);
    await db.user.update({ where: { id: admin.id }, data: { deletedAt: new Date() } });
    expect([await reads(agentR.systemMemoryId), await reads(k.id)]).toEqual([false, true]);
    await db.$executeRaw`UPDATE grants SET issuer_user_id = NULL WHERE id = ${id}`;
    expect([await reads(agentR.systemMemoryId), await reads(k.id)]).toEqual([false, true]);
  });
});

describe('a bootprompt.source.edit grant on a source in an Agent\'s own system memory counts while its signer could sign it', () => {
  it('a live manager\'s does; one whose signer is demoted or whose account is deleted does not', async () => {
    const workerId = (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId: agentR.id, name: 'Iris', slug: 'iris' } })).id;
    const source = await node(agentR.systemMemoryId, 'boot:source');
    const usable = () => hasUsableEditGrant(db as never, workerId, { id: source.id, memoryId: agentR.systemMemoryId, loc: source.loc });
    await insertGrantUnguarded({ appId: app.id, userId: admin.id } as World, {
      user_id: null, worker_id: workerId, issuer_user_id: admin.id, action: 'bootprompt.source.edit', action_values: { sourceNode: source.id } as never,
      max_uses: 1, activated_at: raw(DB_NOW), expires_at: raw(`${DB_NOW} + interval '1 hour'`), verification_kind: 'PASSKEY', verified_by: admin.id,
    } as never);
    expect(await usable()).toBe(true);
    await setRole(admin, 'READER');
    expect(await usable(), 'demoted').toBe(false);
    await setRole(admin, 'ADMIN');
    expect(await usable(), 'ADMIN again').toBe(true);
    await deleteAccount(admin);
    expect(await usable(), 'deleted').toBe(false);
  });
});
