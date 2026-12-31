/**
 * #9286 item 4 (QAQH = A, Holger 2026-12-30; hrn:node:hadronmemory.com:specs:cor:dmo:090:00): an impersonating caller and a
 * run principal are judged as the PERSON they act as, for a member's own fields (`notify`, `lastSeenSeq`). Neither is a Worker
 * and neither is "itself": the row the person owns is "own" to them, and another member's row stays null. This pins today's
 * behaviour; nothing here changes it. The shared file `resolvers.channelMemberOwnFields9213.test.ts` pins the plain person and the Worker.
 *
 * What an impersonating caller may CHANGE is NOT "as the person": every mutation of an impersonated session is read-only
 * (IMPERSONATION_READ_ONLY at the endpoint, FORBIDDEN in the door, `requireWritingCaller`), so it reads the person's own
 * fields and writes nothing. The run principal changes the person's own row as the person does.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ensureChannelWithRoot } from '../../../lib/channels.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

const M = resolvers.Mutation as any;
const MemberF = resolvers.ChannelMember as any;

type Row = { id: string };
let owner: Row, reader: Row, writer: Row;
let app: Row, pc: Row;

const base = (userId: string) => ({ db, userId, roles: ['READER'], workerCredential: null }) as Context;
/** An impersonation of `target` by an admin: userId is the TARGET, roles are [] and the impersonation context is set, with the admin behind it as `actorUserId` as the real context carries (`ImpersonationContext`). */
const impersonating = (target: string) => ({ ...base(target), roles: [], impersonation: { sessionId: generateId(), actorUserId: generateId(), readOnly: true }, clientId: `impersonation:${generateId()}` }) as unknown as Context;
/** A run principal acting for `userId` on behalf of its App: the run client id, the App, the person, no session and no roles, as `runAuthContext` builds it. */
const asRun = (userId: string) => ({ ...base(userId), roles: [], appId: app.id, clientId: `run:${generateId()}` }) as unknown as Context;
const field = async (name: 'notify' | 'lastSeenSeq', row: Record<string, unknown>, c: Context) => (MemberF[name] ? MemberF[name](row, {}, c) : row[name]);
const view = async (row: Record<string, unknown>, c: Context) => ({ notify: await field('notify', row, c), lastSeenSeq: await field('lastSeenSeq', row, c) });
const rowOf = async (userId: string) => (await db.channelMember.findFirstOrThrow({ where: { channelId: pc.id, userId } })) as Record<string, unknown>;
const NULLED = { notify: null, lastSeenSeq: null };
const OWNERS_OWN = { notify: 'ALL', lastSeenSeq: 9 };

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const t = generateId().toLowerCase();
  const org = await db.organization.create({ data: { name: 'cal', urn: `cal-${t}.example` } });
  const user = (tag: string) => db.user.create({ data: { handle: `cal-${tag}-${t}` } });
  [owner, reader, writer] = [await user('owner'), await user('reader'), await user('writer')];
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'CONTRIBUTOR' } });
  for (const u of [reader, writer]) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'READER' } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha`, visibility: 'ORGANIZATION' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'cal-app', urn: `${org.urn}:cal-app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  // The host memory is the owner's personal memory of the App's Agent: an App-scoped credential (a run) reaches only memory of its own App.
  const personal = await db.memory.create({ data: { organizationId: org.id, urn: `${org.urn}:notes`, name: 'notes', class: 'personal', userId: owner.id, visibility: null, appId: app.id, userMemoryOfAgentId: agent.id } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: reader.id, grantorId: owner.id, role: 'reader' } });
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: writer.id, grantorId: owner.id, role: 'writer' } });
  pc = (await ensureChannelWithRoot(db, { memoryId: personal.id, loc: 'chats:journal', name: 'chats:journal', createdBy: owner.id })).channel;
  await db.channel.update({ where: { id: pc.id }, data: { lastSeq: 9 } });
  // The person under test is the host memory's owner, who joins as themself. A run reaches only the memory of its own App and not what is
  // shared with a person, so the owner is the one person a run can act for here. The reader (who may only read) and the writer are the others' rows.
  await M.joinChannel({}, { channelRef: pc.id }, base(owner.id));
  await M.addChannelMember({}, { channelRef: pc.id, userRef: reader.id }, base(owner.id));
  await M.joinChannel({}, { channelRef: pc.id }, base(writer.id));
  await db.channelMember.updateMany({ where: { userId: reader.id }, data: { lastSeenSeq: 4, notify: 'MENTIONS' } });
});

describe('#9286 an impersonating caller is judged as the person', () => {
  it('sees both fields on the impersonated person\'s own row', async () => {
    expect(await view(await rowOf(owner.id), impersonating(owner.id))).toEqual(OWNERS_OWN);
  });

  it('sees null for both fields on another member\'s row', async () => {
    expect(await view(await rowOf(reader.id), impersonating(owner.id))).toEqual(NULLED);
  });

  it('changes nothing: updateChannelMember on the person\'s own row is refused FORBIDDEN and the row is unchanged', async () => {
    const mine = await rowOf(owner.id);
    await expect(M.updateChannelMember({}, { memberId: mine.id, notify: 'NONE' }, impersonating(owner.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect((await rowOf(owner.id)).notify).toBe('ALL');
  });
});

describe('#9286 a run principal is judged as the person it acts for', () => {
  it('sees both fields on the person\'s own row', async () => {
    expect(await view(await rowOf(owner.id), asRun(owner.id))).toEqual(OWNERS_OWN);
  });

  it('sees null for both fields on another member\'s row', async () => {
    expect(await view(await rowOf(reader.id), asRun(owner.id))).toEqual(NULLED);
  });

  it('changes the person\'s own notify, and the answer shows it', async () => {
    const mine = await rowOf(owner.id);
    const answer = await M.updateChannelMember({}, { memberId: mine.id, notify: 'NONE' }, asRun(owner.id));
    expect(await view(answer, asRun(owner.id))).toEqual({ notify: 'NONE', lastSeenSeq: 9 });
    expect((await rowOf(owner.id)).notify).toBe('NONE');
  });

  it('cannot change another member\'s row: it is refused FORBIDDEN and the row is unchanged', async () => {
    const theirs = await rowOf(reader.id);
    await expect(M.updateChannelMember({}, { memberId: theirs.id, notify: 'NONE' }, asRun(owner.id))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect((await rowOf(reader.id)).notify).toBe('MENTIONS');
  });
});
