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
import { requirePersonAsThemselves } from '../../modules/auth/lib/auth/personAsThemselves.js';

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

  it('a reader without manage rights can read the setting (through Query.memory) and cannot change it: not found, nothing written', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    const asReader = ctxOf(reader.id);
    expect(await R.Memory.authoredRemoteImages(await R.Query.memory(null, { ref: mem.id }, asReader), {}, asReader)).toEqual({ enabled: true, isSet: true });
    await expect(set(mem.id, false, asReader)).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    await expect(set(mem.id, false, ctxOf(other.id))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(1);
  });

  it('the field reads through the record gate when its parent lacks the columns: a reader sees the setting, a non-reader sees null', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    expect(await R.Memory.authoredRemoteImages({ id: mem.id }, {}, ctxOf(reader.id))).toEqual({ enabled: true, isSet: true });
    expect(await R.Memory.authoredRemoteImages({ id: mem.id }, {}, ctxOf(other.id))).toBeNull();
  });

  it('a memory admin who is not the owner may change an org memory, and may not change a person\'s private memory', async () => {
    const admin = await db.user.create({ data: { githubId: 915504, githubUsername: 'admin-9155', roles: ['READER'] } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
    const shared = await make('knowledge');
    await set(shared.id, true, ctxOf(admin.id));
    expect(await view(shared.id)).toEqual({ enabled: true, isSet: true });
    const priv = await make('private');
    await expect(set(priv.id, false, ctxOf(admin.id))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    expect(await view(priv.id)).toEqual({ enabled: true, isSet: false });
  });

  it('only a person acting as themselves: a worker session and an App key are refused with FORBIDDEN (the manage gate passing); a run is refused as not found by the manage gate (hadron-internal#131); an impersonation is refused as not found by the manage gate; the owner in person is not', async () => {
    const mem = await make('private');
    const refused: Array<[string, Partial<Context>]> = [
      ['worker session', { workerCredential: { workerId: 'w' } } as never],
      ['App key', { appKeyId: generateId() } as never],
    ];
    for (const [label, extra] of refused) {
      await expect(set(mem.id, false, ctxOf(owner.id, extra)), label).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
    // hadron-internal#131: a run never reaches a private memory, so the manage gate refuses it first and the setter answers as for a missing memory.
    await expect(set(mem.id, false, ctxOf(owner.id, { clientId: 'run:abc' } as never))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    // The setter's own refusal of a run, behind a gate that admits it: a personal memory of the run's user (cor:acl:040:02).
    const personal = await make('personal');
    await expect(set(personal.id, false, ctxOf(owner.id, { clientId: 'run:abc' } as never))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: personal.id } })).toBe(0);
    await expect(set(mem.id, false, ctxOf(owner.id, { impersonation: { actorUserId: other.id } } as never))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: false });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(0);
    await set(mem.id, false);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
  });

  it('an impersonating org admin is refused even on an org memory they would otherwise manage, and nothing is written (#9166 item 1)', async () => {
    // The code answers "not found", not FORBIDDEN: the memory-manage gate (canManageMemoryConfig, run first and again inside the
    // transaction) refuses any impersonation outright, so the person gate's own impersonation arm is never the one that answers here.
    // Pinned as the code answers; either refusal would keep the switch out of an impersonator's hands.
    const mem = await make('knowledge');
    await expect(set(mem.id, true, ctxOf(owner.id, { impersonation: { actorUserId: other.id } } as never))).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(0);
  });

  it('the person gate, called directly with an impersonating context, refuses it (the setter\'s own check, not through the manage gate) (#9197 item 3)', async () => {
    // The setter's check is `requirePersonAsThemselves` with a FORBIDDEN refusal. Through the setter the memory-manage gate refuses an
    // impersonation first (see the case above), so this calls the person gate itself: delete its impersonation arm and this fails.
    // (`requireInPerson` is private to the resolver; exporting it would change a production file.)
    const refuse = () => new Error('Only a person acting as themselves can change this setting.');
    const impersonated = { ...ctxOf(owner.id, { impersonation: { actorUserId: other.id } } as never), db } as unknown as Parameters<typeof requirePersonAsThemselves>[0];
    await expect(requirePersonAsThemselves(impersonated, refuse)).rejects.toThrow('Only a person acting as themselves');
    // The control: the same person without the impersonation is let through and named.
    await expect(requirePersonAsThemselves({ ...ctxOf(owner.id), db } as unknown as Parameters<typeof requirePersonAsThemselves>[0], refuse)).resolves.toBe(owner.id);
  });

  it('a call with `enabled: undefined` (a direct resolver call, as GraphQL never sends undefined) is refused like an omitted one and clears nothing (#9166 item 2)', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    await expect(R.Mutation.setMemoryAuthoredRemoteImages(null, { ref: mem.id, enabled: undefined }, ctxOf(owner.id))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(1);
  });

  it('a non-reader asking Query.memory gets null, never the memory or its setting (#9166 item 3)', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    expect(await R.Query.memory(null, { ref: mem.id }, ctxOf(other.id))).toBeNull();
    expect(await R.Memory.authoredRemoteImages({ id: mem.id }, {}, ctxOf(other.id))).toBeNull();
  });

  it('omitting `enabled` is refused and clears nothing; an explicit null is the reset', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    await expect(R.Mutation.setMemoryAuthoredRemoteImages(null, { ref: mem.id }, ctxOf(owner.id))).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    await set(mem.id, null);
    expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
  });

  describe('the checks asked again inside the write transaction', () => {
    /** A db whose transaction first runs `before` (the world changing after the outer gate), and whose tx may answer its session reads. */
    const racing = (before: () => Promise<void>, session?: { id: string } | null): Context['db'] => new Proxy(db, {
      get(target, key, receiver) {
        if (key !== '$transaction') return Reflect.get(target, key, receiver);
        return async (fn: (tx: unknown) => unknown, options?: unknown) => {
          await before();
          return (target.$transaction as (f: unknown, o?: unknown) => Promise<unknown>)((tx: object) => fn(session === undefined ? tx : new Proxy(tx, {
            get(t, k, r) { return k === 'session' ? { findFirst: async () => session } : Reflect.get(t, k, r); },
          })), options);
        };
      },
    }) as never;

    it('a manage right lost after the outer gate refuses the write: not found, nothing written', async () => {
      const mem = await make('knowledge');
      const admin = await db.user.create({ data: { githubId: 915505, githubUsername: 'late-9155', roles: ['READER'] } });
      await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
      const c = { ...ctxOf(admin.id), db: racing(async () => { await db.orgMember.update({ where: { organizationId_userId: { organizationId: org.id, userId: admin.id } }, data: { role: 'READER' } }); }) } as Context;
      await expect(set(mem.id, true, c)).rejects.toMatchObject({ name: 'MemoryNotFoundError' });
      expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
      expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(0);
    });

    it('a session found to be worker-bound inside the write transaction refuses it: FORBIDDEN, nothing written', async () => {
      const mem = await make('knowledge');
      const c = { ...ctxOf(owner.id, { sessionId: generateId() } as never), db: racing(async () => undefined, { id: 'bound' }) } as Context;
      await expect(set(mem.id, true, c)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(await view(mem.id)).toEqual({ enabled: false, isSet: false });
      expect(await db.memoryRemoteImagesAudit.count({ where: { memoryId: mem.id } })).toBe(0);
    });
  });

  describe('the other paths that make, move or fill a memory do not carry the setting; a transfer turns it off (#9166 item 4, #9197)', () => {
    // Read: no memory creator spreads a source row (a search of every non-test `memory.create` found explicit columns only), so a copy
    // starts unset; a config template touches other columns; a transfer keeps the row but turns the setting off (#9197). One case per path where the value could travel.
    it('a merge fills the target from the source\'s nodes and does not carry the setting either way', async () => {
      const source = await make('knowledge');
      const target = await make('knowledge');
      await set(source.id, true);
      await db.node.create({ data: { id: generateId(), memoryId: source.id, loc: 'merged-in', name: 'merged-in', tags: [] } });
      await R.Mutation.mergeMemories(null, { input: { source: source.id, target: target.id } }, ctxOf(owner.id));
      expect(await db.node.count({ where: { memoryId: target.id, loc: 'merged-in', deletedAt: null } }), 'the merge ran').toBe(1);
      expect(await view(target.id)).toEqual({ enabled: false, isSet: false });
      await set(target.id, false);
      // The second merge brings a node of its own, so a second merge that did nothing leaves it out and fails here (#9197 item 2).
      await db.node.create({ data: { id: generateId(), memoryId: source.id, loc: 'merged-in-again', name: 'merged-in-again', tags: [] } });
      await R.Mutation.mergeMemories(null, { input: { source: source.id, target: target.id } }, ctxOf(owner.id));
      expect(await db.node.count({ where: { memoryId: target.id, loc: 'merged-in-again', deletedAt: null } }), 'the second merge ran').toBe(1);
      expect(await view(target.id)).toEqual({ enabled: false, isSet: true });
      expect(await view(source.id)).toEqual({ enabled: true, isSet: true });
    });

    it('extracting a parent node into a new memory starts that memory unset, whatever the source holds', async () => {
      const source = await make('knowledge');
      await set(source.id, true);
      const parent = await db.node.create({ data: { id: generateId(), memoryId: source.id, loc: 'p', name: 'p', tags: [] } });
      const extracted = await R.Mutation.extractParentNodeToMemory(null, { parentRef: parent.id, targetUrn: `hrn:mem:org-9155.example:extracted-${generateId().slice(-6)}` }, ctxOf(owner.id));
      expect(await view(extracted.id)).toEqual({ enabled: false, isSet: false });
      expect(await view(source.id)).toEqual({ enabled: true, isSet: true });
    });

    it('a transfer of ownership keeps the same row, but turns the setting off (#9197)', async () => {
      const org2 = await db.organization.create({ data: { id: generateId(), name: 'org2-9155', urn: 'org2-9155.example' } });
      await db.orgMember.create({ data: { organizationId: org2.id, userId: owner.id, role: 'ADMIN' } });
      const mem = await make('knowledge');
      await set(mem.id, true);
      await R.Mutation.transferMemoryOwnership(null, { memoryRef: mem.id, orgRef: org2.id, targetClass: 'knowledge' }, ctxOf(owner.id));
      expect((await db.memory.findUniqueOrThrow({ where: { id: mem.id } })).organizationId).toBe(org2.id);
      expect(await view(mem.id)).toEqual({ enabled: false, isSet: true });
    });

    it('applying a config template to a memory does not touch the setting', async () => {
      const mem = await make('knowledge');
      await set(mem.id, true);
      const tpl = await R.Mutation.createMemoryConfigTemplate(null, { ownerType: 'ORGANIZATION', ownerRef: org.id, input: { name: 'tpl-9166' } }, ctxOf(owner.id)) as unknown as { template: { id: string } };
      const applied = await R.Mutation.applyMemoryConfigTemplate(null, { templateRef: tpl.template.id, memoryRef: mem.id }, ctxOf(owner.id)) as unknown as { memoryId: string };
      expect(applied.memoryId, 'the template was applied to this memory').toBe(mem.id);
      expect(await view(mem.id)).toEqual({ enabled: true, isSet: true });
    });
  });

  it('a cloned memory starts empty and takes its own class default', async () => {
    const mem = await make('knowledge');
    await set(mem.id, true);
    const clone = await R.Mutation.cloneMemory(null, { ref: mem.id, targetUrn: `org-9155.example::clone-${generateId().slice(-6)}` }, ctxOf(owner.id));
    expect(await view(clone.id)).toEqual({ enabled: false, isSet: false });
  });
});
