/**
 * amalit-server#9197 item 1 (Victor, cor:dmo:060:01 "Remote images in a memory's content", Proposed; Xenophon's gate 8153779539):
 * a transfer of ownership turns authored remote images OFF, whatever the old value and whatever the target class. Not back to the class
 * default (that can turn them on: a knowledge memory moved into a person's own private one defaults ON though others wrote its text).
 *
 * In the transfer's own transaction: `false` is stored; the usual audit row is written when the stored value changes (actor: the person who
 * made the transfer), none when it was already off; the dryRun preview names it; a refused transfer and a dryRun change nothing; the new
 * manager can turn it on again.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

type Transfer = { memoryId: string; applied: boolean; canApply: boolean; dependents: Array<{ kind: string; count: number; handling: string }>; blockers: Array<{ code: string }> };
const R = resolvers as unknown as {
  Mutation: Record<string, (a: unknown, b: Record<string, unknown>, c: Context) => Promise<Record<string, unknown>>>;
  Memory: { authoredRemoteImages: (m: unknown, a: unknown, c: Context) => Promise<{ enabled: boolean; isSet: boolean } | null> };
};

let org: { id: string };
let org2: { id: string };
let owner: { id: string };
let newManager: { id: string };

const ctxOf = (userId: string, extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId, roles: ['READER'], ...extra } as Context);

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-9197', urn: 'org-9197.example' } });
  org2 = await db.organization.create({ data: { id: generateId(), name: 'org2-9197', urn: 'org2-9197.example' } });
  owner = await db.user.create({ data: { githubId: 919701, githubUsername: 'owner-9197', roles: ['READER'] } });
  newManager = await db.user.create({ data: { githubId: 919702, githubUsername: 'manager-9197', roles: ['READER'] } });
  for (const o of [org, org2]) await db.orgMember.create({ data: { organizationId: o.id, userId: owner.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org2.id, userId: newManager.id, role: 'ADMIN' } });
});

async function make(memoryClass: 'private' | 'knowledge') {
  return R.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-${generateId().slice(-6)}`, memoryClass }, ctxOf(owner.id)) as Promise<{ id: string }>;
}
const view = (id: string, c: Context = ctxOf(owner.id)) => db.memory.findUniqueOrThrow({ where: { id } }).then((row) => R.Memory.authoredRemoteImages(row, {}, c));
const set = (id: string, enabled: boolean | null, c: Context = ctxOf(owner.id)) => R.Mutation.setMemoryAuthoredRemoteImages(null, { ref: id, enabled }, c);
const toOrgKnowledge = (id: string, extra: Record<string, unknown> = {}) =>
  R.Mutation.transferMemoryOwnership(null, { memoryRef: id, orgRef: org2.id, targetClass: 'knowledge', ...extra }, ctxOf(owner.id)) as unknown as Promise<Transfer>;
const audits = (id: string) => db.memoryRemoteImagesAudit.findMany({ where: { memoryId: id }, orderBy: { createdAt: 'asc' } });

describe('#9197 a transfer turns remote images off', () => {
  it('explicitly on, a private memory moved into an organization\'s knowledge: off, one audit row by the person who moved it', async () => {
    const mem = await make('private');
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: false });
    await set(mem.id, true);
    const done = await toOrgKnowledge(mem.id);
    expect(done.applied).toBe(true);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
    expect((await audits(mem.id)).map((r) => [r.actorUserId, r.previousValue, r.newValue])).toEqual([[owner.id, null, true], [owner.id, true, false]]);
  });

  it('never set, a knowledge memory moved into a person\'s own private one: off, NOT the private default (which is on)', async () => {
    const mem = await make('knowledge');
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
    const done = await R.Mutation.transferMemoryOwnership(null, { memoryRef: mem.id, userRef: owner.id, targetClass: 'private' }, ctxOf(owner.id)) as unknown as Transfer;
    expect(done.applied).toBe(true);
    expect((await db.memory.findUniqueOrThrow({ where: { id: mem.id } })).class).toBe('private');
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
    expect((await audits(mem.id)).map((r) => [r.previousValue, r.newValue])).toEqual([[null, false]]);
  });

  it('explicitly off stays off, and no audit row is written for it', async () => {
    const mem = await make('private');
    await set(mem.id, false);
    const before = (await audits(mem.id)).length;
    await toOrgKnowledge(mem.id);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
    expect((await audits(mem.id)).length).toBe(before);
  });

  it('the new manager can turn it on again, in one step', async () => {
    const mem = await make('private');
    await set(mem.id, true);
    await toOrgKnowledge(mem.id);
    expect(await view(mem.id, ctxOf(newManager.id)), 'the transfer ran and turned it off').toEqual({ enabled: false, isSet: true });
    await set(mem.id, true, ctxOf(newManager.id));
    expect(await view(mem.id, ctxOf(newManager.id))).toEqual({ enabled: true, isSet: true });
  });

  it('the audit actor is always a real person: a transfer with no user, or by an impersonation, is refused first and writes nothing', async () => {
    // authorizeSource (outer and again inside the transaction) refuses a call with no userId or with an impersonation (the latter
    // concealed as not found, like any caller who may not move the memory), so the
    // audit insert (actor_user_id NOT NULL) never sees a missing or impersonated actor. A bound worker or run acts as a user and is
    // recorded as that user, as for every other write at this door.
    const mem = await make('private');
    await set(mem.id, true);
    const noUser = { workerCredential: null, db, roles: ['READER'] } as unknown as Context;
    await expect(R.Mutation.transferMemoryOwnership(null, { memoryRef: mem.id, orgRef: org2.id, targetClass: 'knowledge' }, noUser)).rejects.toBeTruthy();
    await expect(R.Mutation.transferMemoryOwnership(null, { memoryRef: mem.id, orgRef: org2.id, targetClass: 'knowledge' }, ctxOf(owner.id, { impersonation: { actorUserId: newManager.id } } as never))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    expect((await audits(mem.id)).length).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: mem.id } })).userId).toBe(owner.id);
  });

  it('a dryRun names it in the preview and changes nothing; a refused transfer changes nothing', async () => {
    const mem = await make('private');
    await set(mem.id, true);
    const preview = await toOrgKnowledge(mem.id, { dryRun: true });
    expect(preview.applied).toBe(false);
    expect(preview.dependents.find((d) => d.kind === 'Remote images')).toEqual({ kind: 'Remote images', count: 1, handling: 'REMOVE' });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    expect((await audits(mem.id)).length).toBe(1);

    const shared = await make('knowledge');
    await set(shared.id, true);
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: newManager.id, grantorId: owner.id, role: 'writer' } });
    await expect(toOrgKnowledge(shared.id)).rejects.toBeTruthy();
    expect(await view(shared.id)).toEqual({ enabled: true, isSet: true });
    expect((await audits(shared.id)).length).toBe(1);
    expect((await db.memory.findUniqueOrThrow({ where: { id: shared.id } })).organizationId).toBe(org.id);
  });
});
