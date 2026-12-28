/**
 * amalit-server#9155 (cor:dmo:060:01, QAKO = memory): the per-memory switch for authored remote images.
 *
 * The acceptance rows of Victor's FIT (8142495679) and Xenophon's gate (8142538787):
 *   - each row of the default table, on a memory nobody has set (and `isSet` false);
 *   - a writer share on a personal memory changes nothing;
 *   - a bound worker session of the owner is refused, the owner in person is not; an App key, an impersonation and a run are refused too;
 *   - a reader without manage rights can read the setting and cannot change it (not found);
 *   - one audit row (who, old, new) per change; a clone starts empty; the default is read from the class, never from live grants.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { authoredRemoteImagesClassDefault } from '../../modules/core/lib/memory/authoredRemoteImages.js';

const R = resolvers as unknown as {
  Query: { memory: (a: unknown, b: { ref: string }, c: Context) => Promise<{ id: string }> };
  Mutation: Record<string, (a: unknown, b: Record<string, unknown>, c: Context) => Promise<{ id: string }>>;
  Memory: { authoredRemoteImages: (m: unknown, a: unknown, c: Context) => Promise<{ enabled: boolean; isSet: boolean } | null> };
};

let org: { id: string };
let owner: { id: string };
let reader: { id: string };
let other: { id: string };
let app: { id: string };
let agent: { id: string };

const ctxOf = (userId: string, extra: Partial<Context> = {}): Context => ({ workerCredential: null, db, userId, roles: ['READER'], ...extra } as Context);

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-9155', urn: 'org-9155.example' } });
  owner = await db.user.create({ data: { githubId: 915501, githubUsername: 'owner-9155', roles: ['READER'] } });
  reader = await db.user.create({ data: { githubId: 915502, githubUsername: 'reader-9155', roles: ['READER'] } });
  other = await db.user.create({ data: { githubId: 915503, githubUsername: 'other-9155', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: 'org-9155.example:app' } });
  agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: 'org-9155.example:agent', name: 'agent', type: 'CHATBOT', surfaces: ['api'] } });
});

async function make(memoryClass: 'personal' | 'private' | 'knowledge' | 'group', opts: { app?: boolean } = {}) {
  const mem = await R.Mutation.createMemory(null, { orgRef: org.id, name: `${memoryClass}-${generateId().slice(-6)}`, memoryClass }, ctxOf(owner.id));
  if (opts.app) await db.memory.update({ where: { id: mem.id }, data: { appId: app.id, userMemoryOfAgentId: agent.id } });
  return mem;
}
const view = (id: string, c: Context = ctxOf(owner.id)) => db.memory.findUniqueOrThrow({ where: { id } }).then((row) => R.Memory.authoredRemoteImages(row, {}, c));
const set = (id: string, enabled: boolean | null, c: Context = ctxOf(owner.id)) => R.Mutation.setMemoryAuthoredRemoteImages(null, { ref: id, enabled }, c);

describe('#9155 the default table, on a memory nobody has set', () => {
  it('private with no App and no Agent: ON; every other row: off; isSet is false everywhere', async () => {
    expect(await view((await make('private')).id)).toEqual({ enabled: true, isSet: false });
    expect(await view((await make('private', { app: true })).id)).toEqual({ enabled: false, isSet: false });
    expect(await view((await make('personal')).id)).toEqual({ enabled: false, isSet: false });
    expect(await view((await make('knowledge')).id)).toEqual({ enabled: false, isSet: false });
    expect(await view((await make('group')).id)).toEqual({ enabled: false, isSet: false });
  });

  it('the app and system rows are off (the one default table)', () => {
    for (const cls of ['app', 'system', 'knowledge', 'group', 'personal']) {
      expect(authoredRemoteImagesClassDefault({ class: cls, appId: null, userMemoryOfAgentId: null }), cls).toBe(false);
    }
    expect(authoredRemoteImagesClassDefault({ class: 'private', appId: null, userMemoryOfAgentId: null })).toBe(true);
    expect(authoredRemoteImagesClassDefault({ class: 'private', appId: 'a', userMemoryOfAgentId: null })).toBe(false);
    expect(authoredRemoteImagesClassDefault({ class: 'private', appId: null, userMemoryOfAgentId: 'g' })).toBe(false);
  });

  it('a writer share on a personal memory changes nothing', async () => {
    const mem = await make('personal');
    await db.memoryShare.create({ data: { memoryId: mem.id, granteeId: other.id, grantorId: owner.id, role: 'writer', createdBy: owner.id } });
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
  });
});

describe('#9155 setting it', () => {
  it('the owner sets it on and off, and null puts the class default back; the view says whether it was set', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    await set(mem.id, false);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
    await set(mem.id, null);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
    const priv = await make('private');
    await set(priv.id, false);
    expect(await view(priv.id)).toEqual({ enabled: false, isSet: true });
    await set(priv.id, null);
    expect(await view(priv.id)).toEqual({ enabled: true, isSet: false });
  });

  it('one audit row per change (who, old, new), none when nothing changes', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    await set(mem.id, true);
    await set(mem.id, null);
    const rows = await db.memoryRemoteImagesAudit.findMany({ where: { memoryId: mem.id }, orderBy: { createdAt: 'asc' } });
    expect(rows.map((r) => [r.actorUserId, r.previousValue, r.newValue])).toEqual([[owner.id, null, true], [owner.id, true, null]]);
  });

  it('a reader without manage rights can read the setting and cannot change it: not found, nothing written', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    expect(await view(mem.id, ctxOf(reader.id))).toEqual({ enabled: true, isSet: true });
    await expect(set(mem.id, false, ctxOf(reader.id))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    await expect(set(mem.id, false, ctxOf(other.id))).rejects.toBeTruthy();
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(1);
  });

  it('only a person acting as themselves: a worker session, an App key, an impersonation and a run are refused, the owner in person is not', async () => {
    const mem = await make('private');
    const refused: Array<[string, Partial<Context>]> = [
      ['worker session', { workerCredential: { workerId: 'w' } } as never],
      ['App key', { appKeyId: generateId() } as never],
      ['impersonation', { impersonation: { actorUserId: other.id } } as never],
      ['run', { clientId: 'run:abc' } as never],
    ];
    for (const [label, extra] of refused) {
      await expect(set(mem.id, false, ctxOf(owner.id, extra)), label).rejects.toBeTruthy();
    }
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: false });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(0);
    await set(mem.id, false);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
  });

  it('a cloned memory starts empty and takes its own class default', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    const clone = await R.Mutation.cloneMemory(null, { ref: mem.id, targetUrn: `org-9155.example::clone-${generateId().slice(-6)}` }, ctxOf(owner.id));
    expect(await view(clone.id)).toEqual({ enabled: false, isSet: false });
  });
});
