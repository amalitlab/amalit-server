/**
 * #8888 (#6382 piece 2, slice C4): the membership API's gates, red first. Plan:
 * hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge sections 5.3 and 5.4, with the join
 * gate as QAGQ = A set it (read access; Vera, team chat #213338 and #213345). The reader-only member is Proposed, for
 * Holger to confirm (Vera writes it in the membership rule); a No re-gates item 2 only.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, Kind, type ObjectTypeDefinitionNode } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { endChannelMember, ensureChannelMember } from '../../../lib/channelMembers.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { recordCredentialSwitchOn, resetCredentialSwitchOnMemo } from '../../../lib/workerSessionCredential.js';
import { resolveCredentialContextWithStatus } from '../../../../auth/middleware/auth.js';
import { serveAgentBootPrompt } from '../../../test/servedBootPrompt.js';
import type { Request } from 'express';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;
const ChannelF = resolvers.Channel as any;
const MemberF = resolvers.ChannelMember as any;

type Row = { id: string };
let org: { id: string; urn: string };
let owner: Row, reader: Row, writer: Row, stranger: Row, foreigner: Row;
let app: Row, agentA: Row, agentB: Row, workerA: Row, workerB: Row;
let personal: Row, privateMem: Row, orgMem: Row;
let pc: Row, vc: Row, oc: Row;

const ctx = (userId?: string, extra: Partial<Context> = {}): Context =>
  ({ db, userId, roles: ['READER'], workerCredential: null, ...extra }) as Context;
const code = (p: Promise<unknown>, c: string) => expect(p).rejects.toMatchObject({ extensions: { code: c } });
const join = (who: Row, ch: Row = pc) => M.joinChannel({}, { channelRef: ch.id }, ctx(who.id));
/** A reader may not join by themself, so a reader's membership is a writer's add (`by`: the owner unless named). */
const addReader = (ch: Row = pc, by: Row = owner) => M.addChannelMember({}, { channelRef: ch.id, userRef: reader.id }, ctx(by.id));
const members = async (who: Row, ch: Row = pc) => {
  const row = await db.channel.findUniqueOrThrow({ where: { id: ch.id } });
  return ChannelF.members(row, { first: 50 }, ctx(who.id));
};

/**
 * A database client for the join that runs a step of the test at one chosen point of the restoring write: just before it, or
 * just after it (with its row count). The step uses the real client, so it is a second connection. Only the restoring write
 * (`removedAt: null` in its data) is hooked.
 */
type RestoreHooks = { before?: () => Promise<void>; after?: (count: number) => Promise<void>; beforeCreate?: () => Promise<void> };
function racedDb(hooks: RestoreHooks): typeof db {
  const wrap = (client: any): any => new Proxy(client, {
    get(target, prop) {
      // A transaction client has no `$transaction`, and the double must not give it one: `restore` asks which it holds.
      if (prop === '$transaction' && typeof target.$transaction === 'function') {
        return (fn: unknown, ...rest: unknown[]) => (typeof fn === 'function' ? target.$transaction((tx: unknown) => (fn as (t: unknown) => unknown)(wrap(tx)), ...rest) : target.$transaction(fn, ...rest));
      }
      if (prop === 'channelMember') {
        const delegate = target.channelMember;
        return new Proxy(delegate, {
          get(dTarget, dProp) {
            if (dProp === 'updateMany') {
              return async (args: { data?: { removedAt?: unknown } }) => {
                const restoring = args.data?.removedAt === null;
                if (restoring) await hooks.before?.();
                const result = await dTarget.updateMany(args);
                if (restoring) await hooks.after?.(result.count);
                return result;
              };
            }
            // #9401: the add writes with createMany (ON CONFLICT DO NOTHING) inside its transaction; `create` stays hooked for
            // any path that still uses it.
            if (dProp === 'create' || dProp === 'createMany') {
              return async (args: unknown) => {
                await hooks.beforeCreate?.();
                return dTarget[dProp](args);
              };
            }
            const v = dTarget[dProp];
            return typeof v === 'function' ? v.bind(dTarget) : v;
          },
        });
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return wrap(db);
}

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = generateId().toLowerCase();
  org = await db.organization.create({ data: { name: 'cm', urn: `cm-${t}.example` } });
  const user = (tag: string, name?: string) => db.user.create({ data: { handle: `cm-${tag}-${t}`, ...(name ? { name } : {}) } });
  [owner, reader, writer, stranger] = [await user('owner'), await user('reader'), await user('writer'), await user('stranger')];
  foreigner = await user('foreigner', 'Fran Foreign');
  for (const u of [owner, stranger]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'CONTRIBUTOR' } });
  // A share on a memory that carries the org counts only for a live member of that org (granteeShareAccess).
  for (const u of [reader, writer]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });

  agentA = await db.agent.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha`, visibility: 'ORGANIZATION' } });
  agentB = await db.agent.create({ data: { organizationId: org.id, name: 'Beta', urn: `${org.urn}:beta`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'cm-app', urn: `${org.urn}:cm-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agentA.id } });
  await db.appMember.create({ data: { appId: app.id, userId: owner.id, role: 'admin' } });
  // Beta reaches the App only through Alpha's import, and its licence (the grant) is revoked: an unlicensed derived install.
  await db.agentOrgGrant.create({ data: { orgId: org.id, agentId: agentB.id, activatedAt: new Date(), revokedAt: new Date() } });
  await db.agentImport.create({
    data: { parentAgentId: agentA.id, importedAgentId: agentB.id, position: 100, required: true, agentOrgGrantOrgId: org.id, agentOrgGrantAgentId: agentB.id },
  });
  const worker = (agentId: string, name: string, extra: Record<string, unknown> = {}) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), ...extra } });
  workerA = await worker(agentA.id, 'Ada');
  // The derived install's Worker carries its importer (#8878); the shared predicate hides it while the licence is unusable.
  workerB = await worker(agentB.id, 'Bea', { viaImportOfAgentId: agentA.id });

  const memory = (name: string, cls: string, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:${name}`, name, class: cls as never, ...extra } });
  personal = await memory('notes', 'personal', { userId: owner.id, visibility: null });
  privateMem = await memory('secret', 'private', { userId: owner.id, visibility: null });
  orgMem = await memory('handbook', 'knowledge', { visibility: 'ORGANIZATION' });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: writer.id, grantorId: owner.id, role: 'writer' } });
  const channel = async (memoryId: string, loc: string) =>
    (await ensureChannelWithRoot(db, { memoryId, loc, name: loc, createdBy: owner.id })).channel;
  pc = await channel(personal.id, 'chats:journal');
  vc = await channel(privateMem.id, 'chats:vault');
  oc = await channel(orgMem.id, 'chats:hall');
});

describe('#8888: joining needs write access to the host memory', () => {
  it('a reader who may not write the host memory is refused CHANNEL_MEMBER_WRITE_REQUIRED, and no row is made', async () => {
    await code(join(reader), 'CHANNEL_MEMBER_WRITE_REQUIRED');
    expect(await db.channelMember.count()).toBe(0);
  });

  it('a writer may still ADD a reader, with canPost false, and the reader is listed with a read position at the head', async () => {
    await db.channel.update({ where: { id: pc.id }, data: { lastSeq: 7 } });
    const row = await addReader();
    expect(row).toMatchObject({ channelId: pc.id, userId: reader.id, canPost: false, active: true, removedAt: null, lastSeenSeq: 7 });
    expect((await members(owner)).items.map((m: { userId: string }) => m.userId)).toEqual([reader.id]);
  });

  it('an added reader still cannot post: the host memory write gate refuses', async () => {
    await addReader();
    await code(M.createChannelMessage({}, { channelRef: pc.id, body: 'hi' }, ctx(reader.id)), 'FORBIDDEN');
  });

  it('a reader who leaves cannot come back by themself; a writer\'s add restores them', async () => {
    const row = await addReader();
    expect(await M.leaveChannel({}, { channelRef: pc.id }, ctx(reader.id))).toBe(true);
    await code(join(reader), 'CHANNEL_MEMBER_WRITE_REQUIRED');
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).removedAt).not.toBeNull();
    expect(await addReader()).toMatchObject({ id: row.id, removedAt: null, canPost: false });
  });

  it('a person who may not write the host memory cannot add someone else: FORBIDDEN, and no row is made', async () => {
    await code(M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, ctx(reader.id)), 'FORBIDDEN');
    expect(await db.channelMember.count()).toBe(0);
  });

  it('a Channel that does not exist is CHANNEL_NOT_FOUND before any write check, and makes no row', async () => {
    await code(M.joinChannel({}, { channelRef: generateId() }, ctx(writer.id)), 'CHANNEL_NOT_FOUND');
    expect(await db.channelMember.count()).toBe(0);
  });

  it('a writer of the host memory joins with canPost true', async () => {
    expect(await join(writer)).toMatchObject({ userId: writer.id, canPost: true });
  });

  it('a person who cannot read the host memory gets the Channel no-match answer, never a membership code', async () => {
    await code(join(stranger), 'CHANNEL_NOT_FOUND');
  });

  it('a second join is a no-op that returns the same row', async () => {
    const first = await join(writer);
    expect((await join(writer)).id).toBe(first.id);
    expect(await db.channelMember.count({ where: { channelId: pc.id } })).toBe(1);
  });

  it('two joins at once leave one row', async () => {
    const [a, b] = await Promise.all([join(writer), join(writer)]);
    expect(a.id).toBe(b.id);
  });

  it('leaving keeps the row and its mark; joining again brings it back', async () => {
    const row = await join(writer);
    await db.channelMember.update({ where: { id: row.id }, data: { lastSeenSeq: 3 } });
    expect(await M.leaveChannel({}, { channelRef: pc.id }, ctx(writer.id))).toBe(true);
    const left = await db.channelMember.findUniqueOrThrow({ where: { id: row.id } });
    expect(left.removedAt).not.toBeNull();
    expect(left.removedBy).toBe(writer.id); // #9180: a self-leave is stamped with the member themselves (the moderator's removal: see Q17 below)
    expect((await members(owner)).items).toEqual([]);
    const back = await join(writer);
    expect(back).toMatchObject({ id: row.id, removedAt: null, lastSeenSeq: 3 });
  });

  it('a person removed by someone else joins again, active, mark kept', async () => {
    const row = await join(writer);
    await db.channelMember.update({ where: { id: row.id }, data: { lastSeenSeq: 2 } });
    await M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id));
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).removedBy).toBe(owner.id);
    expect(await join(writer)).toMatchObject({ id: row.id, removedAt: null, removedBy: null, active: true, lastSeenSeq: 2, canPost: true });
  });

  it('a reader removed by someone else is refused for the write gate, not for the removal; a writer adds them back', async () => {
    const row = await addReader();
    await db.channelMember.update({ where: { id: row.id }, data: { lastSeenSeq: 2 } });
    await M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id));
    await code(join(reader), 'CHANNEL_MEMBER_WRITE_REQUIRED');
    expect(await addReader()).toMatchObject({ id: row.id, removedAt: null, lastSeenSeq: 2, canPost: false });
  });

  it('a removed writer who adds themself is a member again, mark kept', async () => {
    const row = await join(writer);
    await db.channelMember.update({ where: { id: row.id }, data: { lastSeenSeq: 4 } });
    await M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id));
    expect(await M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, ctx(writer.id))).toMatchObject({
      id: row.id, removedAt: null, active: true, lastSeenSeq: 4,
    });
  });

  it('a removal racing a join leaves one row, in one of the two end states, and the join always answers with an active row', async () => {
    const row = await join(writer);
    const [joined, removed] = await Promise.all([join(writer), M.removeChannelMember({}, { memberId: row.id }, ctx(owner.id))]);
    expect(joined).toMatchObject({ id: row.id, removedAt: null });
    expect(removed).toBe(true);
    const rows = await db.channelMember.findMany({ where: { channelId: pc.id } });
    expect(rows).toHaveLength(1);
    // Either the join came first and the removal ended it, or the removal came first and the join restored the row.
    const [end] = rows;
    const removedLast = end!.removedAt !== null && end!.removedBy === owner.id;
    const restoredLast = end!.removedAt === null && end!.removedBy === null;
    expect(removedLast || restoredLast, `end state ${JSON.stringify({ removedAt: end!.removedAt, removedBy: end!.removedBy })}`).toBe(true);
  });

  describe('#9368: the restoring write answers truthfully when it races another write', () => {
    /** A writer whose row is removed, as by leaving. */
    async function removedWriterRow() {
      const row = await join(writer);
      await M.leaveChannel({}, { channelRef: pc.id }, ctx(writer.id));
      return row;
    }
    const joinWith = (client: typeof db) => M.joinChannel({}, { channelRef: pc.id }, ctx(writer.id, { db: client }));

    it('control, no race: the join restores the row and answers with the active row', async () => {
      const row = await removedWriterRow();
      expect(await joinWith(racedDb({}))).toMatchObject({ id: row.id, removedAt: null, removedBy: null, active: true, canPost: true });
    });

    it('a removal that lands right after the restoring write never makes the join answer with a removed row', async () => {
      const row = await removedWriterRow();
      let removed: boolean | null = null;
      const answer = await joinWith(racedDb({
        // The removal runs on a second connection, between the restoring write and the read of its row, and is awaited to
        // its end. It does not wait on the restore: the committed row is still removed, so it matches nothing.
        after: async () => { removed = await endChannelMember(db, row.id, owner.id); },
      }));
      expect(answer.removedAt).toBeNull();
      // On this path the write and the read share the door's transaction. Were the restore committed before the read, the
      // removal would end the row on every attempt and the join would be refused.
      expect(removed).toBe(false);
      expect(await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ removedAt: null, removedBy: null });
      // A removal after the join committed ends the row, as any removal of an active member does.
      expect(await endChannelMember(db, row.id, owner.id)).toBe(true);
    });

    it('a restore that already happened (the write counts 0) answers with that active row, and its canPost stays as the other restore set it', async () => {
      const row = await removedWriterRow();
      const answer = await joinWith(racedDb({
        before: async () => { await db.channelMember.update({ where: { id: row.id }, data: { removedAt: null, removedBy: null, canPost: false } }); },
      }));
      expect(answer).toMatchObject({ id: row.id, removedAt: null, canPost: false });
      expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).canPost).toBe(false);
    });

    it('a first join that meets a row another join made and a removal ended restores that row, and answers with an active row', async () => {
      let planted: { id: string } | null = null;
      const answer = await joinWith(racedDb({
        beforeCreate: async () => {
          // A removal ends a row and leaves `active` as it was (#9212: `active = false` on a returning row is a pause, kept).
          planted = await db.channelMember.create({ data: { channelId: pc.id, userId: writer.id, removedAt: new Date(), removedBy: owner.id } });
        },
      }));
      expect(answer).toMatchObject({ id: planted!.id, removedAt: null, active: true, canPost: true });
      expect(await db.channelMember.count({ where: { channelId: pc.id } })).toBe(1);
    });

    it('adding a Worker that meets the row its first read mark made, already ended, restores it and answers with an active row', async () => {
      let planted: { id: string } | null = null;
      const client = racedDb({
        beforeCreate: async () => {
          // The row a read mark makes (#8887): ended with no remover, cannot post, notify NONE, no pause record. Not a pause (#9212).
          planted = await db.channelMember.create({ data: { channelId: pc.id, workerId: workerA.id, active: false, canPost: false, notify: 'NONE', removedAt: new Date() } });
        },
      });
      const answer = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id, { db: client }));
      expect(answer).toMatchObject({ id: planted!.id, workerId: workerA.id, removedAt: null, active: true });
    });

    it('a restore that fails on the first attempt only is answered by the second attempt', async () => {
      const row = await removedWriterRow();
      let attempts = 0;
      const client = racedDb({
        before: async () => {
          if (++attempts === 1) await db.channelMember.update({ where: { id: row.id }, data: { removedAt: null, removedBy: null } });
        },
        after: async (count) => {
          if (attempts === 1 && count === 0) await endChannelMember(db, row.id, owner.id);
        },
      });
      expect(await joinWith(client)).toMatchObject({ id: row.id, removedAt: null, active: true });
      expect(attempts).toBe(2);
    });

    it('a row restored and removed again around every attempt is refused with the retryable CHANNEL_MEMBER_RESTORE_RACE, never answered as a join', async () => {
      const row = await removedWriterRow();
      const client = racedDb({
        before: async () => { await db.channelMember.update({ where: { id: row.id }, data: { removedAt: null, removedBy: null } }); },
        after: async (count) => { if (count === 0) await endChannelMember(db, row.id, owner.id); },
      });
      await expect(joinWith(client)).rejects.toMatchObject({ extensions: { code: 'CHANNEL_MEMBER_RESTORE_RACE', retryable: true } });
      expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).removedAt).not.toBeNull();
    });

    it('#9447: adding a person whose row is restored and removed again around every attempt is refused with CHANNEL_MEMBER_RESTORE_RACE', async () => {
      const row = await removedWriterRow();
      let attempts = 0;
      const client = racedDb({
        before: async () => {
          attempts++;
          await db.channelMember.update({ where: { id: row.id }, data: { removedAt: null, removedBy: null } });
        },
        after: async (count) => { if (count === 0) await endChannelMember(db, row.id, owner.id); },
      });
      await expect(M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, ctx(owner.id, { db: client })))
        .rejects.toMatchObject({ extensions: { code: 'CHANNEL_MEMBER_RESTORE_RACE', retryable: true } });
      expect(attempts).toBe(2);
      expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).removedAt).not.toBeNull();
    });

    it('#9447: given a full client, restore opens its own transaction, so a removal cannot land before the read', async () => {
      const row = await removedWriterRow();
      const { id: channelId, lastSeq, incarnation } = await db.channel.findUniqueOrThrow({ where: { id: pc.id } });
      let removed: boolean | null = null;
      // The doors pass their transaction client, so only a direct call reaches the transaction `restore` opens itself.
      const client = racedDb({ after: async () => { removed = await endChannelMember(db, row.id, owner.id); } });
      const answer = await ensureChannelMember(client, { channelId, lastSeq, incarnation }, { userId: writer.id }, { canPost: true, addedBy: writer.id });
      expect(answer).toMatchObject({ id: row.id, removedAt: null });
      expect(removed).toBe(false);
    });

    it('#9447: given a transaction client, the restore runs in the caller\'s transaction and rolls back with it', async () => {
      const row = await removedWriterRow();
      const { id: channelId, lastSeq, incarnation } = await db.channel.findUniqueOrThrow({ where: { id: pc.id } });
      const rollback = new Error('roll back');
      await expect(db.$transaction(async (tx) => {
        const answer = await ensureChannelMember(tx, { channelId, lastSeq, incarnation }, { userId: writer.id }, { canPost: true, addedBy: writer.id });
        expect(answer).toMatchObject({ id: row.id, removedAt: null });
        throw rollback;
      })).rejects.toBe(rollback);
      expect((await db.channelMember.findUniqueOrThrow({ where: { id: row.id } })).removedAt).not.toBeNull();
    });
  });

  describe('#9199: a REAL worker-session credential, whose reach covers the host memory', () => {
    const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
    let saved: string | undefined;
    // The switch-on memo outlives `cleanDb` (it can stay true after the row is deleted), so it is reset with the env, as
    // `workerSessionCredentialSwitchOn1880` does.
    beforeEach(() => { saved = process.env[SWITCH]; process.env[SWITCH] = 'true'; resetCredentialSwitchOnMemo(); });
    afterEach(() => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; resetCredentialSwitchOnMemo(); });

    /**
     * The context the token step builds for the credential `startSession` issued to `owner` for Ada: not built by hand, so
     * it carries what a live credential carries (the holder's id, the App, the session, the narrowed reach). The Channel's
     * host memory is an App memory of that App, which the credential reaches.
     */
    async function credentialContext() {
      await recordCredentialSwitchOn(db);
      await serveAgentBootPrompt(db, agentA.id, 'Test boot prompt.');
      const host = await db.memory.create({ data: { organizationId: org.id, appId: app.id, urn: `${org.urn}:appmem`, name: 'appmem', class: 'app' as never } });
      const { channel } = await ensureChannelWithRoot(db, { memoryId: host.id, loc: 'chats:desk', name: 'desk', createdBy: owner.id });
      const session = await M.startSession({}, { input: { id: generateId(), workerRef: workerA.id, appRef: app.id } }, ctx(owner.id));
      const raw = (resolvers as any).Session.credential(session) as string;
      const req = { headers: { authorization: `Bearer ${raw}` }, ip: '127.0.0.1', get: () => undefined } as unknown as Request;
      const { auth, credentialStatus } = await resolveCredentialContextWithStatus(req, db);
      expect(credentialStatus).toBe('authenticated');
      expect(auth.workerCredential).toMatchObject({ workerId: workerA.id });
      expect(auth.userId).toBe(owner.id);
      return { channel, wctx: { ...auth, db } as unknown as Context };
    }

    it('the session adds its removed holder back, read mark kept', async () => {
      const { channel, wctx } = await credentialContext();
      await db.appMember.create({ data: { appId: app.id, userId: writer.id, role: 'admin' } });
      const row = await db.channelMember.create({ data: { channelId: channel.id, userId: owner.id, canPost: true, addedBy: writer.id, lastSeenSeq: 3 } });
      await db.channelMember.update({ where: { id: row.id }, data: { removedAt: new Date(), removedBy: writer.id } });
      expect(await M.addChannelMember({}, { channelRef: channel.id, userRef: owner.id }, wctx)).toMatchObject({
        id: row.id, removedAt: null, removedBy: null, lastSeenSeq: 3,
      });
    });
  });

  it('a person who removed their own row may join again', async () => {
    const row = await join(writer);
    await M.removeChannelMember({}, { memberId: row.id }, ctx(writer.id));
    expect(await join(writer)).toMatchObject({ id: row.id, removedAt: null });
  });

  it('leaving a Channel you are not a member of → NOT_CHANNEL_MEMBER', async () => {
    await code(M.leaveChannel({}, { channelRef: pc.id }, ctx(reader.id)), 'NOT_CHANNEL_MEMBER');
  });

  it('a Worker never joins by itself → CHANNEL_MEMBER_WORKER_CANNOT_JOIN', async () => {
    const wctx = ctx(owner.id, { workerCredential: { id: generateId(), sessionId: generateId(), workerId: workerA.id } } as Partial<Context>);
    await code(M.joinChannel({}, { channelRef: pc.id }, wctx), 'CHANNEL_MEMBER_WORKER_CANNOT_JOIN');
    expect(await db.channelMember.count()).toBe(0);
  });

  it('a caller whose organization membership is deleted cannot join an organization memory\'s Channel', async () => {
    expect(await M.joinChannel({}, { channelRef: oc.id }, ctx(stranger.id))).toMatchObject({ userId: stranger.id });
    await M.leaveChannel({}, { channelRef: oc.id }, ctx(stranger.id));
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: stranger.id }, data: { deletedAt: new Date() } });
    await code(M.joinChannel({}, { channelRef: oc.id }, ctx(stranger.id)), 'CHANNEL_NOT_FOUND');
  });

  it('impersonation never joins', async () => {
    await code(M.joinChannel({}, { channelRef: pc.id }, ctx(owner.id, { impersonation: { orgId: org.id } } as Partial<Context>)), 'FORBIDDEN');
  });
});

describe('#8888 a private memory (D-004)', () => {
  it('a person who does not own it cannot join (they cannot see it)', async () => {
    await code(join(stranger, vc), 'CHANNEL_NOT_FOUND');
  });

  it('its owner joins and adds a Worker', async () => {
    expect(await join(owner, vc)).toMatchObject({ userId: owner.id });
    expect(await M.addChannelMember({}, { channelRef: vc.id, workerRef: workerA.id }, ctx(owner.id))).toMatchObject({ workerId: workerA.id });
  });

  it('its owner cannot add another person → CHANNEL_MEMBER_PRIVATE_MEMORY', async () => {
    await code(M.addChannelMember({}, { channelRef: vc.id, userRef: reader.id }, ctx(owner.id)), 'CHANNEL_MEMBER_PRIVATE_MEMORY');
  });
});

describe('#8888 adding someone else needs the host memory\'s write gate', () => {
  it('a reader who may not write adds a Worker → refused', async () => {
    await code(M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(reader.id)), 'FORBIDDEN');
  });

  it('the owner adds a Worker, whose mark starts at the head', async () => {
    await db.channel.update({ where: { id: pc.id }, data: { lastSeq: 4 } });
    const row = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id, notify: 'MENTIONS' }, ctx(owner.id));
    expect(row).toMatchObject({ workerId: workerA.id, notify: 'MENTIONS', lastSeenSeq: 4, addedBy: owner.id });
  });

  it('a person added who can only read the memory is added with canPost false', async () => {
    expect(await M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id }, ctx(owner.id))).toMatchObject({ userId: reader.id, canPost: false });
    expect(await M.addChannelMember({}, { channelRef: pc.id, userRef: writer.id }, ctx(owner.id))).toMatchObject({ userId: writer.id, canPost: true });
  });

  it('a person who cannot read the memory is not added', async () => {
    await code(M.addChannelMember({}, { channelRef: pc.id, userRef: stranger.id }, ctx(owner.id)), 'FORBIDDEN');
  });

  it('a person whose organization membership is deleted is not added', async () => {
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: stranger.id }, data: { deletedAt: new Date() } });
    await code(M.addChannelMember({}, { channelRef: oc.id, userRef: stranger.id }, ctx(owner.id)), 'FORBIDDEN');
  });

  it('exactly one of userRef and workerRef', async () => {
    await code(M.addChannelMember({}, { channelRef: pc.id }, ctx(owner.id)), 'BAD_USER_INPUT');
    await code(M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id, workerRef: workerA.id }, ctx(owner.id)), 'BAD_USER_INPUT');
  });

  it('an unlicensed derived Worker cannot be named', async () => {
    await code(M.addChannelMember({}, { channelRef: pc.id, workerRef: workerB.id }, ctx(owner.id)), 'WORKER_NOT_FOUND');
  });
});

describe('#8888 updating and removing: the member themself, or a writer of the host memory', () => {
  it('a person removes another person\'s row by passing its id → refused', async () => {
    const theirs = await join(writer);
    await addReader();
    await code(M.removeChannelMember({}, { memberId: theirs.id }, ctx(reader.id)), 'FORBIDDEN');
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: theirs.id } })).removedAt).toBeNull();
  });

  it('a member removes their own row; a writer removes anyone\'s', async () => {
    const mine = await addReader();
    expect(await M.removeChannelMember({}, { memberId: mine.id }, ctx(reader.id))).toBe(true);
    const again = await addReader();
    expect(await M.removeChannelMember({}, { memberId: again.id }, ctx(owner.id))).toBe(true);
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: again.id } })).removedBy).toBe(owner.id);
  });

  it('a reader changes their own notify but cannot give themself posting', async () => {
    const mine = await addReader();
    expect(await M.updateChannelMember({}, { memberId: mine.id, notify: 'NONE' }, ctx(reader.id))).toMatchObject({ notify: 'NONE' });
    await code(M.updateChannelMember({}, { memberId: mine.id, canPost: true }, ctx(reader.id)), 'FORBIDDEN');
  });

  it('a writer cannot give a reader posting (Jimmy BLIND P2 1): canPost stays capped at the reader\'s own gate', async () => {
    const theirs = await addReader();
    expect(await M.updateChannelMember({}, { memberId: theirs.id, canPost: true }, ctx(owner.id))).toMatchObject({ canPost: false });
    const w = await join(writer);
    await M.updateChannelMember({}, { memberId: w.id, canPost: false }, ctx(owner.id));
    expect(await M.updateChannelMember({}, { memberId: w.id, canPost: true }, ctx(owner.id))).toMatchObject({ canPost: true });
  });

  it('a person updates another person\'s row by passing its id → refused (Lyle LOCAL)', async () => {
    const theirs = await join(writer);
    await addReader();
    await code(M.updateChannelMember({}, { memberId: theirs.id, notify: 'NONE' }, ctx(reader.id)), 'FORBIDDEN');
    expect((await db.channelMember.findUniqueOrThrow({ where: { id: theirs.id } })).notify).toBe('ALL');
  });

  it('a writer pauses another member', async () => {
    const theirs = await addReader();
    expect(await M.updateChannelMember({}, { memberId: theirs.id, active: false }, ctx(owner.id))).toMatchObject({ active: false });
  });
});

describe('#8888 item 3: every door conceals a Channel the caller cannot read', () => {
  it('the five writes and three reads answer as a missing Channel (or member)', async () => {
    const row = await addReader();
    await code(join(stranger), 'CHANNEL_NOT_FOUND');
    await code(M.leaveChannel({}, { channelRef: pc.id }, ctx(stranger.id)), 'CHANNEL_NOT_FOUND');
    await code(M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(stranger.id)), 'CHANNEL_NOT_FOUND');
    await code(M.updateChannelMember({}, { memberId: row.id, notify: 'NONE' }, ctx(stranger.id)), 'NOT_FOUND');
    await code(M.removeChannelMember({}, { memberId: row.id }, ctx(stranger.id)), 'NOT_FOUND');
    await code(members(stranger), 'CHANNEL_NOT_FOUND');
    await code(Q.myChannelMembership({}, { channelRef: pc.id }, ctx(stranger.id)), 'CHANNEL_NOT_FOUND');
    // myChannels lists only the caller's own rows, in Channels they can read.
    expect((await Q.myChannels({}, {}, ctx(stranger.id))).items).toEqual([]);
  });

  it('a member the memory no longer admits keeps the row and no longer sees the Channel', async () => {
    await addReader();
    await db.memoryShare.deleteMany({ where: { granteeId: reader.id } });
    expect((await Q.myChannels({}, {}, ctx(reader.id))).items).toEqual([]);
    await code(Q.myChannelMembership({}, { channelRef: pc.id }, ctx(reader.id)), 'CHANNEL_NOT_FOUND');
    expect(await db.channelMember.count({ where: { userId: reader.id, removedAt: null } })).toBe(1);
  });
});

describe('#9905 myChannelMembership: a missing and an unreadable Channel answer identically', () => {
  it('the error is equal in code and message; a readable non-member is null, not an error', async () => {
    const fail = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: { message: string; extensions: { code: string } }) => e);
    const missing = await fail(Q.myChannelMembership({}, { channelRef: '00000000-0000-4000-8000-000000000000' }, ctx(stranger.id)));
    const unreadable = await fail(Q.myChannelMembership({}, { channelRef: pc.id }, ctx(stranger.id)));
    expect(missing.extensions.code).toBe('CHANNEL_NOT_FOUND');
    expect(unreadable.extensions.code).toBe('CHANNEL_NOT_FOUND');
    expect(unreadable.message).toBe(missing.message);
    expect(await Q.myChannelMembership({}, { channelRef: pc.id }, ctx(reader.id))).toBeNull();
  });
});

describe('#8888 the reads', () => {
  it('myChannelMembership answers your row, or null', async () => {
    expect(await Q.myChannelMembership({}, { channelRef: pc.id }, ctx(reader.id))).toBeNull();
    const row = await addReader();
    expect((await Q.myChannelMembership({}, { channelRef: pc.id }, ctx(reader.id))).id).toBe(row.id);
  });

  it('myChannels pages oldest first', async () => {
    const a = await join(stranger, oc);
    const b = await addReader(oc);
    const c = await addReader(pc);
    const p1 = await Q.myChannels({}, { first: 1 }, ctx(reader.id));
    expect(p1.items.map((m: Row) => m.id)).toEqual([b.id]);
    expect(p1.hasNextPage).toBe(true);
    const p2 = await Q.myChannels({}, { first: 1, after: p1.endCursor }, ctx(reader.id));
    expect(p2.items.map((m: Row) => m.id)).toEqual([c.id]);
    expect(p2.hasNextPage).toBe(false);
    expect(a.userId).toBe(stranger.id);
  });

  it('myChannels runs every row through the Channel read gate (Jimmy BLIND P2 3): a lapsed org membership hides it', async () => {
    // The caller keeps their row and their memory share; only the org membership the share depends on lapses, so the
    // row is dropped by the per-row read gate and by nothing earlier (Jimmy's BLIND delta P2).
    const row = await addReader();
    expect((await Q.myChannels({}, {}, ctx(reader.id))).items.map((m: Row) => m.id)).toEqual([row.id]);
    await db.orgMember.updateMany({ where: { organizationId: org.id, userId: reader.id }, data: { deletedAt: new Date() } });
    expect(await db.channelMember.count({ where: { userId: reader.id, removedAt: null } })).toBe(1);
    expect(await db.memoryShare.count({ where: { granteeId: reader.id } })).toBe(1);
    expect((await Q.myChannels({}, {}, ctx(reader.id))).items).toEqual([]);
  });

  it('Channel.members is nullable, so a refused member list does not fail a list of Channels (Jimmy BLIND P2 4)', () => {
    const def = parse(typeDefs).definitions.find(
      (d): d is ObjectTypeDefinitionNode => d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === 'Channel',
    );
    expect(def?.fields?.find((f) => f.name.value === 'members')?.type.kind).toBe(Kind.NAMED_TYPE);
  });

  it('an unlicensed derived Worker is absent from Channel.members for an ordinary reader', async () => {
    await db.channelMember.create({ data: { channelId: pc.id, workerId: workerB.id } });
    const licensed = await M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id));
    const ids = (await members(reader)).items.map((m: Row) => m.id);
    expect(ids).toEqual([licensed.id]);
    const hidden = await db.channelMember.findFirstOrThrow({ where: { workerId: workerB.id } });
    expect(await MemberF.worker(hidden, {}, ctx(reader.id))).toBeNull();
  });

  it('ChannelMember.user of another tenant\'s person is handle and display name only', async () => {
    const row = await db.channelMember.create({ data: { channelId: pc.id, userId: foreigner.id } });
    const u = await MemberF.user(row, {}, ctx(reader.id));
    expect(Object.keys(u).sort()).toEqual(['displayName', 'handle']);
    expect(u.displayName).toBe('Fran Foreign');
  });

  it('the projection types carry exactly their fields', () => {
    const fields = (name: string) => {
      const def = parse(typeDefs).definitions.find(
        (d): d is ObjectTypeDefinitionNode => d.kind === Kind.OBJECT_TYPE_DEFINITION && d.name.value === name,
      );
      return def?.fields?.map((f) => f.name.value).sort();
    };
    expect(fields('ChannelMemberUser')).toEqual(['displayName', 'handle']);
    expect(fields('ChannelMemberWorker')).toEqual(['agent', 'displayName', 'id', 'name', 'runBy']);
  });
});

describe('#8888 item 4: a closed encrypted host memory refuses membership reads and writes', () => {
  it('Channel.members refuses SESSION_EXPIRED while closed and answers once opened', async () => {
    await addReader();
    await db.memory.update({ where: { id: personal.id }, data: { isEncrypted: true } });
    await code(members(reader), 'SESSION_EXPIRED');
    await code(Q.myChannelMembership({}, { channelRef: pc.id }, ctx(reader.id)), 'SESSION_EXPIRED');
    await code(join(writer), 'SESSION_EXPIRED');
    // Lyle LOCAL: every membership write refuses as well, before it changes anything.
    const mine = await db.channelMember.findFirstOrThrow({ where: { userId: reader.id } });
    await code(M.updateChannelMember({}, { memberId: mine.id, notify: 'NONE' }, ctx(reader.id)), 'SESSION_EXPIRED');
    await code(M.removeChannelMember({}, { memberId: mine.id }, ctx(reader.id)), 'SESSION_EXPIRED');
    await code(M.leaveChannel({}, { channelRef: pc.id }, ctx(reader.id)), 'SESSION_EXPIRED');
    await code(M.addChannelMember({}, { channelRef: pc.id, workerRef: workerA.id }, ctx(owner.id)), 'SESSION_EXPIRED');
    expect(await db.channelMember.findUniqueOrThrow({ where: { id: mine.id } })).toMatchObject({ notify: 'ALL', removedAt: null });
    expect((await Q.myChannels({}, {}, ctx(reader.id))).items).toEqual([]);
    sessionKeyCache.set(generateId(), personal.id, generateDataKey(), { memoryClass: 'private' });
    expect((await members(reader)).items).toHaveLength(1);
  });
});
