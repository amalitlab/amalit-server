/**
 * hadron-internal#221: `detachMemoryFromApp` answers a caller whose only authority is managing the App, for a memory that has
 * no link in that App, as it answers for a memory the caller cannot open (cor:api:140:03), before any anchor is taken.
 * A memory that is linked in the App detaches as before, and so do the owner, organization-administrator and attacher arms.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';

const M = resolvers.Mutation as any;

let org: { id: string; urn: string };
let mgr: string; // manages their own user-owned App, belongs to no organization
let reader: string; // org reader and manager of the org App
let attacher: string; // org reader, member of the org App
let mgrApp: { id: string };
let orgApp: { id: string };

const asUser = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] } as Context);
const detach = (c: Context, memoryRef: string, appRef: string) => M.detachMemoryFromApp(null, { memoryRef, appRef }, c);
const attach = (c: Context, memoryRef: string, appRef: string) => M.attachMemoryToApp(null, { memoryRef, appRef }, c);
const codeOf = (e: any) => e?.extensions?.code ?? e?.code;
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: any) => ({ code: codeOf(e), message: String(e.message) }));
const links = (memoryId: string) => db.appMemoryLink.findMany({ where: { memoryId } });
const same = (r: { code: string; message: string } | null, ref: string) => r && { code: r.code, message: r.message.split(ref).join('<ref>') };

async function memory(data: Record<string, unknown>) {
  return db.memory.create({
    data: { id: generateId(), name: 'm', urn: `${org.urn}:m-${generateId().slice(-8)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...data } as never,
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'nolink221', graphName: 'base' });
  org = made.org;
  const person = async (n: number, h: string) =>
    (await db.user.create({ data: { id: generateId(), githubId: 221_000 + n, githubUsername: h, handle: `${h}-${generateId().slice(-6)}` } })).id;
  [mgr, reader, attacher] = [await person(1, 'mgr'), await person(2, 'reader'), await person(3, 'attacher')];
  for (const u of [reader, attacher]) await db.orgMember.create({ data: { organizationId: org.id, userId: u, role: 'READER' } });
  mgrApp = await db.app.create({ data: { id: generateId(), ownerUserId: mgr, name: 'MgrApp', urn: `mgr-${generateId().slice(-6)}:app` } as never });
  await db.appMember.create({ data: { appId: mgrApp.id, userId: mgr, role: 'owner' } });
  orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } as never });
  await db.appMember.create({ data: { appId: orgApp.id, userId: reader, role: 'owner' } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: attacher, role: 'member' } });
});

describe('detachMemoryFromApp: a manager of the App, a memory with no link in it', () => {
  it('a live memory of another tenant, a deleted one, one in a deleted organization and an unknown ref answer alike', async () => {
    const live = await memory({});
    const deleted = await memory({ deletedAt: new Date() });
    const orgGone = await db.organization.create({ data: { id: generateId(), name: 'gone-221', urn: 'gone-221.example', deletedAt: new Date() } });
    const inGoneOrg = await db.memory.create({
      data: { id: generateId(), name: 'g', urn: `${orgGone.urn}:g`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: orgGone.id } as never,
    });
    const unknown = generateId();
    const answers = [
      same(await refusal(detach(asUser(mgr), live.id, mgrApp.id)), live.id),
      same(await refusal(detach(asUser(mgr), deleted.id, mgrApp.id)), deleted.id),
      same(await refusal(detach(asUser(mgr), inGoneOrg.id, mgrApp.id)), inGoneOrg.id),
      same(await refusal(detach(asUser(mgr), unknown, mgrApp.id)), unknown),
    ];
    expect(answers[0]).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    for (const a of answers) expect(a).toEqual(answers[0]);
  });

  it('a memory linked only in another App answers as an unknown one, and its link stays', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const unknown = generateId();
    const elsewhere = same(await refusal(detach(asUser(mgr), m.id, mgrApp.id)), m.id);
    expect(elsewhere).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(elsewhere).toEqual(same(await refusal(detach(asUser(mgr), unknown, mgrApp.id)), unknown));
    expect(await links(m.id)).toHaveLength(1);
  });

  it('takes no anchor on the memory: a held memory lock is not waited for', async () => {
    const live = await memory({});
    let held!: () => void;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const isHeld = new Promise<void>((r) => { held = r; });
    const holder = db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'memory', id: live.id }], 'exclusive');
      held();
      await gate;
    }, { timeout: 20_000 });
    await isHeld;
    try {
      const outcome = await Promise.race([
        refusal(detach(asUser(mgr), live.id, mgrApp.id)),
        new Promise<string>((r) => setTimeout(() => r('waited'), 3000)),
      ]);
      expect(outcome).toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    } finally {
      release();
      await holder;
    }
  });

  it('a manager who can read the memory in their own right is refused FORBIDDEN, and nothing is written', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    const other = await memory({});
    expect(await refusal(detach(asUser(reader), other.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
    expect(await links(m.id)).toHaveLength(1);
    expect(await links(other.id)).toEqual([]);
  });

  it('a memory linked in the App still detaches, whoever attached it, and a second detach is then refused', async () => {
    const m = await memory({});
    await attach(asUser(attacher), m.id, orgApp.id);
    expect(await detach(asUser(reader), m.id, orgApp.id)).toBe(true);
    expect(await links(m.id)).toEqual([]);
    expect(await refusal(detach(asUser(reader), m.id, orgApp.id))).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('the owner and an organization administrator still succeed on a memory with no link', async () => {
    const owned = await memory({ ownerUserId: attacher, organizationId: null, visibility: null, urn: `own-221-${generateId().slice(-6)}:m` });
    expect(await detach(asUser(attacher), owned.id, orgApp.id)).toBe(true);
    const admin = (await db.user.create({ data: { id: generateId(), githubId: 221_900, githubUsername: 'adm', handle: `adm-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
    const m = await memory({});
    expect(await detach(asUser(admin), m.id, orgApp.id)).toBe(true);
  });
});
