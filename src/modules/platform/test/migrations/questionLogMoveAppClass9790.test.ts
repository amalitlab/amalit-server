/**
 * amalit-server#9790 (split from #9678 item 6; cor:dmo:140:01): `move_question_default_deciders_to_apps()` moves a question log's default deciders
 * up to its App only from logs in App-class memories. A personal, private or knowledge memory can carry an `app_id` (an App-scoped personal memory
 * names the App and its Agent), and #9576's function read those logs too, so one person's own list could become the whole App's list.
 *
 * - M1: a log in an App-scoped personal, private or knowledge memory is not moved; a log in an App-class memory is.
 * - M2: a non-App-class log no longer blocks the move: an App whose App-class logs agree gets their list, whatever its personal logs hold.
 * - M3: every carrier of the function (the invariants file, the edited #9576 migration and the new #9790 migration) holds the same function text,
 *   and each migration ends by calling it.
 * - M4: the migration pair, run in order on a database with a personal-memory log, leaves that log's list where it was.
 * - M5: the read-only preflight (scripts/db/preflight/9790-question-log-move-app-class.sql) counts an App the pre-#9790 rule filled from a
 *   personal log, and not an App it filled from App-class logs.
 * - M7 (SECURITY F2): a user-owned App's list moves (the join's user-owned arm); M8 (LOCAL F1): each carrier of the function, run alone, keeps the tenant join; M5 also
 *   covers the preflight's join (SECURITY F3).
 * - M6 (SECURITY F1): an App-class memory that names the App but sits under another organization, or under none (a user-owned memory), is not the App's
 *   (core/lib/auth/appIdTenant.ts, isAppTenantRow): its log is not moved, and the same-organization control is.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const OLD = '20261230170000_app_question_default_deciders_9576';
const NEW = '20261231120000_question_log_move_app_class_9790';
const read = (rel: string) => readFileSync(new URL(`../../../../../prisma/${rel}`, import.meta.url), 'utf8');
const migration = (name: string) => read(`migrations/${name}/migration.sql`);
/** The `CREATE OR REPLACE FUNCTION move_question_default_deciders_to_apps()` statement of a file, through its closing `$$;`. */
const fnOf = (sql: string) => {
  const m = /CREATE OR REPLACE FUNCTION move_question_default_deciders_to_apps\(\)[\s\S]*?\n\$\$;/.exec(sql);
  expect(m, 'the file defines move_question_default_deciders_to_apps()').not.toBeNull();
  return m![0];
};

const move = async () => Number((await db.$queryRaw<Array<{ moved: number }>>`SELECT move_question_default_deciders_to_apps() AS moved`)[0]!.moved);
const listOf = async (appId: string) => (await db.app.findUniqueOrThrow({ where: { id: appId } })).questionDefaultDeciders;

let orgId: string;
let owner: string;
let agentId: string;
let u1: string;
let u2: string;

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'Move9790 Org', urn: 'm9790.example' } })).id;
  const mk = async (n: number) => (await db.user.create({ data: { githubId: 979000 + n, githubUsername: `m9790u${n}`, handle: `m9790u${n}`, roles: [] } })).id;
  owner = await mk(1); u1 = await mk(2); u2 = await mk(3);
  agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'm9790', urn: `m9790.example:agent-${generateId()}` } })).id;
});

type Kind = 'app' | 'personal' | 'private' | 'knowledge';

/** An App; for each entry a memory of that class carrying the App's id, holding one question log with that default deciders list. */
async function appWithLogs(name: string, logs: Array<[Kind, string[], (string | null)?]>, opts: { userOwned?: boolean } = {}) {
  // A user-owned App has no organization (`organizationId` null, an owner user instead); its own memories then have none either.
  const app = await db.app.create({
    data: { id: generateId(), name, urn: `m9790.example:${name}`, ...(opts.userOwned ? { ownerUserId: owner } : { organizationId: orgId }) },
  });
  for (const [i, [kind, list, given]] of logs.entries()) {
    const memoryOrg = given === undefined && opts.userOwned ? null : given;
    const scoped = kind === 'personal' || kind === 'private';
    const memory = await db.memory.create({
      data: {
        id: generateId(), organizationId: memoryOrg === undefined ? orgId : memoryOrg, ...(memoryOrg === null ? { ownerUserId: owner } : {}), name: `${name}-${kind}-${i}`, urn: `m9790.example:${name}-m${i}`, class: kind, appId: app.id,
        createdBy: owner, ...(scoped ? { userId: owner, userMemoryOfAgentId: agentId } : {}),
      },
    });
    await db.node.create({
      data: { id: generateId(), memoryId: memory.id, loc: 'questions', name: 'Questions', nodeType: 'record', createdBy: owner, data: { kind: 'question.log', defaultDeciders: list } },
    });
  }
  return app.id;
}

describe('#9790 the move reads App-class logs only', () => {
  it('M1: a personal, private or knowledge log of an App is not moved; an App-class log is', async () => {
    const personal = await appWithLogs('personal', [['personal', [u1]]]);
    const priv = await appWithLogs('private', [['private', [u1]], ['private', [u1]]]);
    const knowledge = await appWithLogs('knowledge', [['knowledge', [u2]]]);
    const appClass = await appWithLogs('appclass', [['app', [u2]]]);

    expect(await move()).toBe(1);
    expect(await listOf(personal)).toEqual([]);
    expect(await listOf(priv)).toEqual([]);
    expect(await listOf(knowledge)).toEqual([]);
    expect(await listOf(appClass)).toEqual([u2]);
    expect((await db.appQuestionDeciderAudit.findMany({})).map(a => a.appId)).toEqual([appClass]);
  });

  it('M2: a personal log that differs does not block the App-class list, and is not what moves', async () => {
    const mixed = await appWithLogs('mixed', [['app', [u1]], ['personal', [u2]], ['app', [u1]]]);
    expect(await move()).toBe(1);
    expect(await listOf(mixed)).toEqual([u1]);
    // App-class logs that differ among themselves still leave the App alone.
    const differ = await appWithLogs('differ', [['app', [u1]], ['app', [u2]], ['personal', [u1]]]);
    expect(await move()).toBe(0);
    expect(await listOf(differ)).toEqual([]);
  });
  it('M6: an App-class memory naming the App under another organization, or under none, is not the App\'s', async () => {
    const otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'Other9790', urn: 'o9790.example' } })).id;
    const foreign = await appWithLogs('foreign', [['app', [u1], otherOrg]]);
    const orphan = await appWithLogs('orphan', [['app', [u1], null]]);
    // A foreign log that differs no longer blocks the App's own list either.
    const own = await appWithLogs('own', [['app', [u2]], ['app', [u1], otherOrg]]);
    expect(await move()).toBe(1);
    expect(await listOf(foreign)).toEqual([]);
    expect(await listOf(orphan)).toEqual([]);
    expect(await listOf(own)).toEqual([u2]);
  });

  it('M7 (SECURITY F2): a user-owned App (no organization) whose App-class memory has none either gets its list moved; an organization memory naming it does not', async () => {
    // The tenant join's user-owned arm: NULL = NULL is not true, so a plain `=` would never move a user-owned App.
    const otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'Other9790b', urn: 'o9790b.example' } })).id;
    const userApp = await appWithLogs('user-owned', [['app', [u1]]], { userOwned: true });
    const userAppForeign = await appWithLogs('user-owned-foreign', [['app', [u1], otherOrg]], { userOwned: true });
    expect(await db.app.findUniqueOrThrow({ where: { id: userApp } })).toMatchObject({ organizationId: null, ownerUserId: owner });
    expect(await move()).toBe(1);
    expect(await listOf(userApp)).toEqual([u1]);
    expect(await listOf(userAppForeign)).toEqual([]);
  });
});

describe('#9790 the carriers of the function', () => {
  it('M3: the invariants file and both migrations hold the same function, restricted to App-class memories, and each migration calls it', () => {
    const source = fnOf(read('question-app-deciders-invariants.sql'));
    expect(source).toMatch(/AND m\.class = 'app'/);
    expect(source).toMatch(/JOIN apps t ON t\.id = m\.app_id AND t\.organization_id IS NOT DISTINCT FROM m\.organization_id/);
    expect(fnOf(migration(OLD))).toBe(source);
    expect(fnOf(migration(NEW))).toBe(source);
    for (const name of [OLD, NEW]) {
      const lastStatement = migration(name).replace(/^\s*--.*$/gm, '').trim().split(';').filter(s => s.trim()).at(-1)!.trim();
      expect(lastStatement, name).toBe('SELECT move_question_default_deciders_to_apps()');
    }
  });

  it('M4: the migration pair, in order, leaves a personal-memory log\'s list where it was', async () => {
    const personal = await appWithLogs('pair-personal', [['personal', [u1]]]);
    const appClass = await appWithLogs('pair-app', [['app', [u2]], ['personal', [u1]]]);
    // Each migration's function and its call, in order (the rest of #9576's migration, the column and the table, is already in place).
    await db.$transaction(async (tx) => {
      for (const name of [OLD, NEW]) {
        await tx.$executeRawUnsafe(fnOf(migration(name)));
        await tx.$queryRawUnsafe('SELECT move_question_default_deciders_to_apps()');
      }
    });
    expect(await listOf(personal)).toEqual([]);
    expect(await listOf(appClass)).toEqual([u2]);
    expect(await db.appQuestionDeciderAudit.count()).toBe(1);
  });

  it.each([
    ['the invariants file', () => fnOf(read('question-app-deciders-invariants.sql'))],
    [`the edited #9576 migration (${OLD})`, () => fnOf(migration(OLD))],
    [`the #9790 migration (${NEW})`, () => fnOf(migration(NEW))],
  ])('M8 (LOCAL F1): %s, run alone, moves the App\'s own tenant\'s list and not a foreign tenant\'s or a personal one', async (_carrier, fn) => {
    // Each carrier runs by itself, as M4 runs the pair: a join missing from one carrier alone is not hidden by a later one's replacement.
    const otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'Other9790c', urn: 'o9790c.example' } })).id;
    const own = await appWithLogs('c-own', [['app', [u2]]]);
    const foreign = await appWithLogs('c-foreign', [['app', [u1], otherOrg]]);
    const userOwned = await appWithLogs('c-user', [['app', [u1]]], { userOwned: true });
    const personal = await appWithLogs('c-personal', [['personal', [u1]]]);
    await expect(db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(fn());
      expect(Number((await tx.$queryRawUnsafe<Array<{ moved: number }>>('SELECT move_question_default_deciders_to_apps() AS moved'))[0]!.moved)).toBe(2);
      const list = async (id: string) => (await tx.app.findUniqueOrThrow({ where: { id } })).questionDefaultDeciders;
      expect(await list(own)).toEqual([u2]);
      expect(await list(userOwned)).toEqual([u1]);
      expect(await list(foreign)).toEqual([]);
      expect(await list(personal)).toEqual([]);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });

  it('M5: the preflight counts an App the pre-#9790 rule filled from a personal log or from another organization\'s App-class log, and only those', async () => {
    const statements = read('../scripts/db/preflight/9790-question-log-move-app-class.sql').replace(/^\s*--.*$/gm, '').split(';').map(t => t.trim()).filter(Boolean);
    expect(statements).toHaveLength(2);
    const personal = await appWithLogs('pre-personal', [['personal', [u1]]]);
    const appClass = await appWithLogs('pre-app', [['app', [u2]], ['personal', [u2]]]);
    // An App the old rule filled from an App-class log of ANOTHER organization (SECURITY F3): the preflight's tenant join must not count that log as the App's.
    const otherOrg = (await db.organization.create({ data: { id: generateId(), name: 'Other9790d', urn: 'o9790d.example' } })).id;
    const foreign = await appWithLogs('pre-foreign', [['app', [u1], otherOrg]]);
    // The pre-#9790 function: the same text without the App-class line and without the tenant join.
    const wide = fnOf(read('question-app-deciders-invariants.sql'))
      .replace(/\n\s*AND m\.class = 'app'/, '')
      .replace(/JOIN apps t ON t\.id = m\.app_id AND t\.organization_id IS NOT DISTINCT FROM m\.organization_id/, 'JOIN apps t ON t.id = m.app_id');
    expect(wide).not.toMatch(/m\.class/);
    expect(wide).not.toMatch(/IS NOT DISTINCT FROM/);
    await expect(db.$transaction(async (tx) => {
      expect((await tx.$queryRawUnsafe<Array<{ migration_9576_applied: boolean }>>(statements[0]!))[0]!.migration_9576_applied).toBe(true);
      await tx.$executeRawUnsafe(wide);
      await tx.$queryRawUnsafe('SELECT move_question_default_deciders_to_apps()');
      expect((await tx.app.findUniqueOrThrow({ where: { id: personal } })).questionDefaultDeciders).toEqual([u1]);
      expect((await tx.app.findUniqueOrThrow({ where: { id: appClass } })).questionDefaultDeciders).toEqual([u2]);
      expect((await tx.app.findUniqueOrThrow({ where: { id: foreign } })).questionDefaultDeciders).toEqual([u1]);
      // The personal-log App and the foreign-tenant App; not the App whose own App-class log holds the list.
      expect(Number((await tx.$queryRawUnsafe<Array<{ apps_moved_from_non_app_class_logs: bigint }>>(statements[1]!))[0]!.apps_moved_from_non_app_class_logs)).toBe(2);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });
});
