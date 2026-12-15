/** #6154: the read-only audit of owner-role members of an organization's App who are not live members of it. */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { main as audit } from './audit-non-org-app-owners-6154.js';

const TAG = 'db.non_org_app_owners_audit';
const run = async (...argv: string[]) => {
  const lines: string[] = [];
  const code = await audit(argv, { env: process.env, log: (l) => lines.push(l) });
  return { code, lines };
};
const user = async (h: string) => (await db.user.create({ data: { id: generateId(), handle: h } })).id;
const app = async (urn: string, owner: { organizationId: string } | { ownerUserId: string }) =>
  (await db.app.create({ data: { id: generateId(), urn, name: urn, ...owner } })).id;

let org: string;
beforeEach(async () => {
  await cleanDb(db);
  org = (await db.organization.create({ data: { id: generateId(), name: 'aud', urn: 'aud' } })).id;
});

describe('#6154 scripts/db/audit-non-org-app-owners-6154.ts', () => {
  it('lists a seeded non-org owner; counts a soft-deleted membership as none; skips org members, other roles and user-owned Apps; writes nothing', async () => {
    const orgApp = await app('aud:app', { organizationId: org });
    const stranger = await user('stranger'); const insider = await user('insider'); const gone = await user('gone');
    const guide = await user('guide'); const solo = await user('solo');
    await db.orgMember.create({ data: { organizationId: org, userId: insider, role: 'READER' } });
    await db.orgMember.create({ data: { organizationId: org, userId: gone, role: 'ADMIN', deletedAt: new Date() } });
    const userApp = await app('aud:uapp', { ownerUserId: solo });
    await db.appMember.createMany({ data: [
      { appId: orgApp, userId: stranger, role: 'owner' }, { appId: orgApp, userId: insider, role: 'owner' },
      { appId: orgApp, userId: gone, role: 'owner' }, { appId: orgApp, userId: guide, role: 'guide' },
      { appId: userApp, userId: stranger, role: 'owner' },
    ] });
    const before = await db.appMember.findMany({ orderBy: [{ appId: 'asc' }, { userId: 'asc' }] });

    const r = await run();
    const found = r.lines.filter((l) => l.startsWith(`${TAG}.owner `));
    expect(found.map((l) => l.match(/user=(\S+)/)![1]).sort()).toEqual([stranger, gone].sort());
    for (const l of found) expect(l).toContain(`app=${orgApp} org=${org} `);
    expect(r.lines.at(-1)).toBe(`${TAG} read_only found=2`);
    expect(r.code).toBe(1);
    expect(await db.appMember.findMany({ orderBy: [{ appId: 'asc' }, { userId: 'asc' }] })).toEqual(before);
  });

  it('reports nothing and exits 0 when every owner is a member', async () => {
    const a = await app('aud:ok', { organizationId: org });
    const m = await user('m');
    await db.orgMember.create({ data: { organizationId: org, userId: m, role: 'OWNER' } });
    await db.appMember.create({ data: { appId: a, userId: m, role: 'owner' } });
    expect(await run()).toEqual({ code: 0, lines: [`${TAG} read_only found=0`] });
  });

  it('counts a membership of the owning organization only, never of another one', async () => {
    const other = (await db.organization.create({ data: { id: generateId(), name: 'other', urn: 'other' } })).id;
    const a = await app('aud:app', { organizationId: org });
    const elsewhere = await user('elsewhere');
    await db.orgMember.create({ data: { organizationId: other, userId: elsewhere, role: 'OWNER' } });
    await db.appMember.create({ data: { appId: a, userId: elsewhere, role: 'owner' } });
    const r = await run();
    expect(r.lines.at(-1)).toBe(`${TAG} read_only found=1`);
    expect(r.lines[0]).toContain(`user=${elsewhere} `);
  });

  it('lists the owners of soft-deleted Apps and organizations too, and says which is deleted', async () => {
    const gone = (await db.organization.create({ data: { id: generateId(), name: 'gone', urn: 'gone', deletedAt: new Date() } })).id;
    const dead = await app('aud:dead', { organizationId: org });
    await db.app.update({ where: { id: dead }, data: { deletedAt: new Date() } });
    const inGone = await app('gone:app', { organizationId: gone });
    const x = await user('x'); const y = await user('y');
    // The grant guard counts no membership of a deleted organization, so neither does the audit.
    await db.orgMember.create({ data: { organizationId: gone, userId: y, role: 'OWNER' } });
    await db.appMember.createMany({ data: [{ appId: dead, userId: x, role: 'owner' }, { appId: inGone, userId: y, role: 'owner' }] });
    const r = await run();
    expect(r.lines.at(-1)).toBe(`${TAG} read_only found=2`);
    expect(r.lines.find((l) => l.includes(`app=${dead} `))).toContain('app_deleted=true org_deleted=false');
    expect(r.lines.find((l) => l.includes(`app=${inGone} `))).toContain('app_deleted=false org_deleted=true');
  });

  it('takes no arguments (no write flag exists)', async () => {
    expect((await run('--apply')).code).toBe(2);
  });
});
