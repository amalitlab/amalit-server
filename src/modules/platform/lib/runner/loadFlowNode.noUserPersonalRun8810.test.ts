/**
 * hadron-server#8810: a run with no user (`app_runs.user_id` null, `owner_user_id` set: the shape an App-key launch of a
 * person's App produces, #5077) reads the App's OWN shared app-class memory under the run principal, as an organization's
 * App's run does (hrn:node:hadronmemory.com:specs:cor:acl:010:01, "In a personal App the key carries its owner's rights").
 *
 * Red on main: `canReadMemory` admits the own-App arm to a pure App key but never to a run ("a run keeps exactly what it had",
 * `appOwnMemory.ts`), and the user-owned branch then refuses the person-owned App memory, so `loadFlowNode` throws
 * "Flow memory not readable under the run principal.".
 *
 * Hard limits (cor:acl:010:01 FIT, Vera on #8810), green on main and pinned so the fix cannot move them: such a run cannot read
 * another person's personal or private memory, nor an organization's knowledge memory, and is no admin bypass of a
 * strict-owner memory. Its OWNER's own personal/private memory stays refused too: not ruled, needs Holger first.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { personalApp, type PersonalApp } from '../../test/personalAppFixture.js';
import { mintAppRun } from '../../jobs/appRuns.js';
import { runContext } from '../../jobs/appRunDeps.js';
import { loadFlowNode } from './loadFlowNode.js';
import { requireOwnerRefOf } from '../../../auth/lib/owner.js';
import { canReadMemory } from '../../../core/mcp/access-control.js';
import { generateId } from '../../../../shared/lib/id.js';

const ON = 'PERSONAL_APP_RUNS_ENABLED';
let saved: string | undefined;
beforeEach(async () => {
  saved = process.env[ON];
  process.env[ON] = 'true';
  await cleanDb(db);
});
afterEach(() => {
  if (saved === undefined) delete process.env[ON]; else process.env[ON] = saved;
});

async function noUserRun(p: PersonalApp, withUser = false) {
  const minted = await mintAppRun(db, {
    owner: { userId: p.user.id }, appId: p.app.id, agentId: p.agent.id, triggerKind: 'MANUAL',
    entryNodeUrn: p.entryUrn, publish: false, ...(withUser ? { userId: p.user.id } : {}),
  } as never);
  return db.appRun.findUniqueOrThrow({ where: { id: minted.id } });
}

describe('#8810 a no-user run on a person\'s App', () => {
  it('shape: the run has no user and the App owner as its owner', async () => {
    const a = await personalApp(db, 'a8810');
    const run = await noUserRun(a);
    expect(run.userId).toBeNull();
    expect(run.ownerUserId).toBe(a.user.id);
    expect(run.organizationId).toBeNull();
  });

  it('loads the App\'s own entry node (red on main)', async () => {
    const a = await personalApp(db, 'a8810');
    const run = await noUserRun(a);
    const loaded = await loadFlowNode(db, a.entryUrn, requireOwnerRefOf(run), runContext(db, run));
    expect(loaded.node.id).toBe(a.entryId);
  });

  it('reads the App\'s own app-class memory through canReadMemory (red on main)', async () => {
    const a = await personalApp(db, 'a8810');
    const run = await noUserRun(a);
    expect(await canReadMemory(db, runContext(db, run), a.memory.id)).toBe(true);
  });

  describe('hard limits', () => {
    async function setup() {
      const a = await personalApp(db, 'a8810');
      const b = await personalApp(db, 'b8810');
      const run = await noUserRun(a);
      return { a, b, ctx: runContext(db, run), run };
    }
    const mem = (data: Record<string, unknown>) =>
      db.memory.create({ data: { id: generateId(), name: `m-${generateId()}`, urn: `u8810:${generateId()}`, ...data } as never });

    it('person B\'s app-class memory is not read, even when it carries A\'s App id', async () => {
      const { a, b, ctx } = await setup();
      expect(await canReadMemory(db, ctx, b.memory.id)).toBe(false);
      const forged = await mem({ class: 'app', appId: a.app.id, ownerUserId: b.user.id });
      expect(await canReadMemory(db, ctx, forged.id)).toBe(false);
    });

    it('another App of the same owner is not the run\'s App', async () => {
      const { a, ctx } = await setup();
      const app2 = await db.app.create({ data: { name: 'second', urn: 'a8810:app2', ownerUserId: a.user.id } });
      const other = await mem({ class: 'app', appId: app2.id, ownerUserId: a.user.id });
      expect(await canReadMemory(db, ctx, other.id)).toBe(false);
    });

    it('person B\'s personal and private memory are not read', async () => {
      const { a, b, ctx } = await setup();
      for (const klass of ['personal', 'private'] as const) {
        const free = await mem({ class: klass, userId: b.user.id, ownerUserId: b.user.id });
        const inA = await mem({ class: klass, userId: b.user.id, ownerUserId: b.user.id, appId: a.app.id, userMemoryOfAgentId: a.agent.id });
        expect(await canReadMemory(db, ctx, free.id)).toBe(false);
        expect(await canReadMemory(db, ctx, inA.id)).toBe(false);
      }
    });

    it('the owner\'s OWN personal and private memory stay refused (unruled, needs Holger)', async () => {
      const { a, ctx } = await setup();
      for (const klass of ['personal', 'private'] as const) {
        const free = await mem({ class: klass, userId: a.user.id, ownerUserId: a.user.id });
        const inA = await mem({ class: klass, userId: a.user.id, ownerUserId: a.user.id, appId: a.app.id, userMemoryOfAgentId: a.agent.id });
        expect(await canReadMemory(db, ctx, free.id)).toBe(false);
        expect(await canReadMemory(db, ctx, inA.id)).toBe(false);
      }
    });

    it('an organization\'s knowledge memory is not read', async () => {
      const { ctx } = await setup();
      const org = await db.organization.create({ data: { name: 'Org 8810', urn: 'org8810' } as never });
      const knowledge = await mem({ class: 'knowledge', organizationId: org.id });
      expect(await canReadMemory(db, ctx, knowledge.id)).toBe(false);
    });

    it('a per-user anonymous app row of the App is not the App\'s shared memory', async () => {
      const { a, ctx } = await setup();
      const perUser = await mem({ class: 'app', appId: a.app.id, ownerUserId: a.user.id, userMemoryOfAgentId: a.agent.id });
      expect(await canReadMemory(db, ctx, perUser.id)).toBe(false);
    });

    it('an admin-role run principal is no bypass of a strict-owner memory (F1)', async () => {
      const { a, b, ctx } = await setup();
      const admin = { ...ctx, roles: ['admin', 'platform_admin'] } as typeof ctx;
      for (const klass of ['personal', 'private'] as const) {
        const theirs = await mem({ class: klass, userId: b.user.id, ownerUserId: b.user.id, appId: a.app.id, userMemoryOfAgentId: a.agent.id });
        const own = await mem({ class: klass, userId: a.user.id, ownerUserId: a.user.id, appId: a.app.id, userMemoryOfAgentId: a.agent.id });
        expect(await canReadMemory(db, admin, theirs.id)).toBe(false);
        expect(await canReadMemory(db, admin, own.id)).toBe(false);
      }
      expect(await canReadMemory(db, admin, b.memory.id)).toBe(false);
    });

    it('a run carrying ANOTHER user does not take the own-App arm (F2)', async () => {
      const { a, b, run } = await setup();
      const withB = { ...runContext(db, run), userId: b.user.id } as ReturnType<typeof runContext>;
      expect(await canReadMemory(db, withB, a.memory.id)).toBe(false);
    });

    it('a run carrying the owner reads the App\'s own memory as before (F2 control)', async () => {
      const { a } = await setup();
      const run = await noUserRun(a, true);
      expect(run.userId).toBe(a.user.id);
      expect(await canReadMemory(db, runContext(db, run), a.memory.id)).toBe(true);
    });

    it('mintAppRun refuses an owner other than the App\'s, so a run is always owned by its App\'s owner (F3)', async () => {
      const { a, b } = await setup();
      await expect(mintAppRun(db, {
        owner: { userId: b.user.id }, appId: a.app.id, agentId: a.agent.id, triggerKind: 'MANUAL', entryNodeUrn: a.entryUrn, publish: false,
      } as never)).rejects.toThrow(/not found/i);
    });

    it('an organization App\'s no-user run still loads its own entry node (F6 control)', async () => {
      const org = await db.organization.create({ data: { name: 'Org8810b', urn: 'org8810b' } as never });
      const app = await db.app.create({ data: { name: 'orgapp', urn: 'org8810b:app', organizationId: org.id } });
      const agent = await db.agent.create({ data: { name: 'orgagent', urn: 'org8810b:agent', organizationId: org.id } as never });
      await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
      const memory = await db.memory.create({ data: { name: 'f', urn: 'org8810b:flow', class: 'app', appId: app.id, organizationId: org.id } });
      await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'Entry', isRunnable: true, nodeType: 'task', content: 'ok' } });
      const row = await db.appRun.create({ data: { appId: app.id, agentId: agent.id, organizationId: org.id, triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:org8810b:flow:entry' } as never });
      const loaded = await loadFlowNode(db, 'hrn:node:org8810b:flow:entry', requireOwnerRefOf(row), runContext(db, row));
      expect(loaded.node.name).toBe('Entry');
    });

    it('a deleted memory, and a deleted App, read nothing', async () => {
      const { a, ctx } = await setup();
      await db.memory.update({ where: { id: a.memory.id }, data: { deletedAt: new Date() } });
      expect(await canReadMemory(db, ctx, a.memory.id)).toBe(false);
    });

    it('a run on a deleted App reads nothing', async () => {
      const { a, ctx } = await setup();
      await db.app.update({ where: { id: a.app.id }, data: { deletedAt: new Date() } });
      expect(await canReadMemory(db, ctx, a.memory.id)).toBe(false);
    });
  });
});
