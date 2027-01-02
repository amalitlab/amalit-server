/**
 * #9723 (follow-ups of #9706, #9675): the pins the first ask by App was missing. Each lock is held by a second transaction while the
 * ask is started; "the ask is blocked" is read from pg_locks (never a sleep), so a guard that is gone turns the test red because the
 * ask no longer waits where it must, or because the end state is wrong.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { Client } from 'pg';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { baseTestDbUrl, maintenanceUrl, quoteDbIdent, withDbName, scratchDbName } from '../../../../../shared/test/dbWorkers.js';
import { emptyTemplate } from '../../../../../shared/test/schemaTemplate.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

// A pin that fails waits up to 15 s for a lock wait that never comes; the default 5 s would hide why it is red.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const as = (userId: string): Context => ({ db, userId, roles: [], workerCredential: null });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const errorOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};
const simple = (extra: Record<string, unknown> = {}) => ({ title: 'Can you run the migration?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });

let orgAdmin: { id: string };
let ownerA: { id: string };
let ownerB: { id: string };
let asker: { id: string };
let orgId: string;
let orgApp: { id: string };
let orgMem: { id: string };
let agentId: string;

const askApp = (input: Record<string, unknown> = simple(), userId = asker.id) => M.askQuestion(null, { appRef: orgApp.id, input }, as(userId));
const logsIn = (memoryId: string) => db.node.findMany({ where: { memoryId, role: 'question.log' } });
const audits = () => db.appQuestionDeciderAudit.findMany({ where: { appId: orgApp.id } });
const listOf = async () => (await db.app.findUniqueOrThrow({ where: { id: orgApp.id } })).questionDefaultDeciders;
const nothingWritten = async () => {
  expect(await db.node.count({ where: { memoryId: orgMem.id } })).toBe(0);
  expect(await audits()).toHaveLength(0);
  expect(await listOf()).toEqual([]);
};

const open: Array<{ release: () => void; done: Promise<unknown> }> = [];
// A failed expectation must not leave a holder's lock behind: the next test's cleanDb would wait on it.
afterEach(async () => {
  for (const h of open.splice(0)) { h.release(); await h.done.catch(() => undefined); }
});

/** A second transaction that runs `take`, reports it holds, waits for `release()`, runs `after`, then commits. */
function holder(take: (tx: Prisma.TransactionClient) => Promise<unknown>, after?: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held!: () => void;
  const holding = new Promise<void>((resolve) => { held = resolve; });
  const done = db.$transaction(async (tx) => {
    await take(tx);
    held();
    await gate;
    if (after) await after(tx);
  }, { timeout: 60_000, maxWait: 20_000 });
  done.catch(() => held());
  const handle = { holding: Promise.race([holding, done]), release, done };
  open.push(handle);
  return handle;
}
const appRowForUpdate = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT 1 FROM apps WHERE id = ${orgApp.id} FOR UPDATE`;
const appRowForShare = (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT 1 FROM apps WHERE id = ${orgApp.id} FOR SHARE`;
const decidersKey = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`app-question-deciders:${orgApp.id}`}, 0))`;

// This App's deciders key as pg_locks shows it: an advisory lock's classid and objid are the two halves of the 64-bit key.
const KEY_TAG = () => ({ key: `app-question-deciders:${orgApp.id}` });
const THIS_DB = 'a.datname = current_database()';

/**
 * Resolves once a backend of THIS database whose current statement matches `like` waits for a lock; fails after 15 s. The server's
 * `pg_stat_activity` lists every database and the same statements wait in all of them (#10033: 71k tests in parallel workers), so the
 * database is part of the match. `holdsKey`: the waiter also holds this App's deciders key (the first ask, which takes the key before
 * the App row), so a wait of another session on the App row, or of the ask before it took the key, does not count.
 */
async function untilBlocked(like: string, holdsKey = false): Promise<void> {
  const { key } = KEY_TAG();
  for (let i = 0; i < 600; i++) {
    const rows = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.datname = current_database() AND a.query LIKE ${like}
         AND (${!holdsKey} OR EXISTS (
           SELECT 1 FROM pg_locks k, (SELECT hashtextextended(${key}, 0) AS h) x
            WHERE k.pid = l.pid AND k.locktype = 'advisory' AND k.granted AND k.objsubid = 1
              AND k.database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND k.classid = ((x.h >> 32) & 4294967295)::oid AND k.objid = (x.h & 4294967295)::oid))`;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no backend ever waited for a lock in a statement like ${like}${holdsKey ? ' while holding the deciders key' : ''}`);
}

/** Resolves once a backend of THIS database waits for THIS App's deciders key (by its lock tag, not by its statement); fails after 15 s. */
async function untilWaitsOnKey(): Promise<void> {
  const { key } = KEY_TAG();
  for (let i = 0; i < 600; i++) {
    const rows = await db.$queryRaw<unknown[]>`
      SELECT 1 FROM pg_locks l, (SELECT hashtextextended(${key}, 0) AS h) x
       WHERE NOT l.granted AND l.locktype = 'advisory' AND l.objsubid = 1
         AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND l.classid = ((x.h >> 32) & 4294967295)::oid AND l.objid = (x.h & 4294967295)::oid`;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no backend ever waited for the deciders key of the App');
}

/** Resolves once any backend of any database waits for a lock in a statement like `like` (the test's own plant of a foreign wait). */
async function untilBlockedAnywhere(like: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const rows = await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.query LIKE ${like}`;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no backend ever waited for a lock in a statement like ${like}`);
}
const WAITS_ON_APP_ROW = '%FROM apps WHERE id = $1 FOR %';
const WAITS_ON_KEY = '%pg_advisory_xact_lock(hashtextextended(%';

/** The scenario of the third row of the App-wide deciders lock; the row with foreign waits (#10033) runs it as well. */
async function setWaitsForFirstAsk(): Promise<void> {
  const pause = holder(appRowForUpdate);
  await pause.holding;
  const ask = askApp();
  await untilBlocked(WAITS_ON_APP_ROW, true); // the ask holds the key and waits on the App row
  const set = M.setAppQuestionDeciders(null, { appRef: orgApp.id, deciders: [ownerB.id], reason: 'chosen' }, as(orgAdmin.id));
  await untilWaitsOnKey(); // the set waits on the key the ask holds
  pause.release();
  await pause.done;
  await Promise.all([ask, set]);
  expect(await listOf()).toEqual([ownerB.id]);
  expect((await audits()).map((a) => a.op).sort()).toEqual(['auto', 'set']);
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Followup Org', urn: 'followup9723.example' } });
  orgId = org.id;
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 972300 + n, githubUsername: `fu-${name}`, handle: `fu-${name}`, roles: [] } });
  orgAdmin = await mk(1, 'admin'); ownerA = await mk(2, 'ownera'); ownerB = await mk(3, 'ownerb'); asker = await mk(4, 'asker');
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: ownerA.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: ownerB.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: asker.id, role: 'CONTRIBUTOR' },
  ] });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'Team Agent', urn: `${org.urn}:team-agent`, organizationId: org.id } });
  agentId = agent.id;
  orgApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'followup9723.example:team', createdBy: orgAdmin.id } });
  orgMem = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as(orgAdmin.id));
  await db.memory.update({ where: { id: orgMem.id }, data: { appId: orgApp.id, class: 'app', visibility: null, sharedMemoryOfAgentId: agent.id } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: ownerA.id, role: 'owner', createdAt: new Date('2026-01-01') } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: ownerB.id, role: 'owner', createdAt: new Date('2026-02-01') } });
  await db.appMember.create({ data: { appId: orgApp.id, userId: asker.id, role: 'member' } });
});

describe('#9723 items 3 and 7: the App-wide deciders lock, each side, on the same advisory key', () => {
  it('an ask in a log that exists takes no App-wide lock: it finishes while the key is held elsewhere', async () => {
    await askApp();
    const key = holder(decidersKey);
    await key.holding;
    const outcome = await Promise.race([askApp().then(() => 'asked'), new Promise<string>((resolve) => setTimeout(() => resolve('WAITED'), 10_000))]);
    key.release();
    await key.done;
    expect(outcome).toBe('asked');
  });

  it('a first ask waits for a manager\'s list change that holds the key, then keeps the manager\'s list and writes no automatic one', async () => {
    const manager = holder(async (tx) => { await decidersKey(tx); await appRowForUpdate(tx); }, (tx) => tx.app.update({ where: { id: orgApp.id }, data: { questionDefaultDeciders: [ownerB.id] } }));
    await manager.holding;
    const ask = askApp();
    await untilWaitsOnKey();
    manager.release();
    await manager.done;
    await ask;
    expect(await listOf()).toEqual([ownerB.id]);
    expect((await audits()).filter((a) => a.op === 'auto')).toHaveLength(0);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
  });

  it('setAppQuestionDeciders waits for a first ask that holds the key, and its list is the end state (auto, then set)', async () => {
    await setWaitsForFirstAsk();
  });

  it('#10033: a lock wait of another App or of another database, with the same statement, does not stand for the ask\'s or the set\'s', async () => {
    // Train 463 and 473 (71k tests in parallel workers, one server): `pg_stat_activity` lists every database, and the same statements wait
    // everywhere, so a wait of another worker ended `untilBlocked` at once, `set` took the key before the ask did and the ops were ['set'].
    const scratch = scratchDbName('wait10033');
    const admin = new Client({ connectionString: maintenanceUrl() });
    await admin.connect();
    const clients: Client[] = [];
    try {
      await admin.query(`CREATE DATABASE ${quoteDbIdent(scratch)} TEMPLATE ${quoteDbIdent(emptyTemplate())}`);
      const other = async (url?: string) => { const c = new Client({ connectionString: url }); await c.connect(); clients.push(c); return c; };
      const foreignUrl = withDbName(baseTestDbUrl(), scratch);
      const seed = await other(foreignUrl);
      await seed.query('CREATE TABLE apps (id text PRIMARY KEY)');
      await seed.query("INSERT INTO apps VALUES ('x')");
      // Another database: a holder and a waiter on the App row, a holder and a waiter on an advisory key.
      const rowHolder = await other(foreignUrl);
      await rowHolder.query('BEGIN');
      await rowHolder.query('SELECT 1 FROM apps WHERE id = $1 FOR UPDATE', ['x']);
      const rowWaiter = await other(foreignUrl);
      await rowWaiter.query('BEGIN');
      void rowWaiter.query('SELECT 1 FROM apps WHERE id = $1 FOR NO KEY UPDATE', ['x']).catch(() => undefined);
      const keyHolder = await other(foreignUrl);
      await keyHolder.query('BEGIN');
      await keyHolder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['app-question-deciders:x']);
      const keyWaiter = await other(foreignUrl);
      await keyWaiter.query('BEGIN');
      void keyWaiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['app-question-deciders:x']).catch(() => undefined);
      await untilBlockedAnywhere(WAITS_ON_APP_ROW);
      await untilBlockedAnywhere(WAITS_ON_KEY);
      // Another App of this database: the same two waits.
      const otherApp = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'Other', urn: 'followup9723.example:other', createdBy: orgAdmin.id } });
      // Raw connections, not the client's pool of five: the ask and the set need those.
      const here = process.env.DATABASE_URL;
      const sameRowHolder = await other(here);
      await sameRowHolder.query('BEGIN');
      await sameRowHolder.query('SELECT 1 FROM apps WHERE id = $1 FOR UPDATE', [otherApp.id]);
      const sameRowWaiter = await other(here);
      await sameRowWaiter.query('BEGIN');
      void sameRowWaiter.query('SELECT 1 FROM apps WHERE id = $1 FOR NO KEY UPDATE', [otherApp.id]).catch(() => undefined);
      const sameKeyHolder = await other(here);
      await sameKeyHolder.query('BEGIN');
      await sameKeyHolder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`app-question-deciders:${otherApp.id}`]);
      const sameKeyWaiter = await other(here);
      await sameKeyWaiter.query('BEGIN');
      void sameKeyWaiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`app-question-deciders:${otherApp.id}`]).catch(() => undefined);
      await untilBlockedAnywhere(WAITS_ON_KEY);
      await setWaitsForFirstAsk();
    } finally {
      for (const h of open.splice(0)) { h.release(); await h.done.catch(() => undefined); }
      for (const c of clients) await c.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${quoteDbIdent(scratch)} WITH (FORCE)`).finally(() => admin.end().catch(() => undefined));
    }
  });
});

describe('#9723 items 4, 11 and 6: the App row is taken FOR NO KEY UPDATE (#9860), and an uninstall is seen', () => {
  it('a first ask waits behind a FOR SHARE holder of the App row (no lock upgrade) and then goes through', async () => {
    const share = holder(appRowForShare);
    await share.holding;
    const ask = askApp();
    await untilBlocked(WAITS_ON_APP_ROW);
    share.release();
    await share.done;
    await ask;
    expect(await listOf()).toEqual([ownerA.id, ownerB.id]);
  });

  it('#9910: the first ask holds the App row FOR NO KEY UPDATE from its first lock: a FOR SHARE taker queues behind it (FOR SHARE on that line lets it through)', async () => {
    // The ask is stopped at its `app.update` by a statement trigger that waits for an advisory key (a statement trigger fires before
    // any row lock of the update, so the ask holds only what its first `SELECT ... FOR ...` took). The key is the test's own, not the
    // address key or the deciders key. A second FOR SHARE on the App row is granted beside a FOR SHARE holder and waits behind FOR NO KEY UPDATE.
    // This row alone cannot tell FOR NO KEY UPDATE from FOR UPDATE: a FOR SHARE taker also queues behind FOR UPDATE. What tells them apart is the
    // #9860 row below (a FOR KEY SHARE insert is not blocked by the first ask), so the two rows pin the lock level together.
    const KEY = 99100001;
    let ask: Promise<unknown> | undefined;
    try {
      // Inside the try and idempotent, so a crash between the two statements cannot leave a trigger that takes an advisory lock on every
      // `apps` update in this database: the finally drops both, and a second run replaces what a first left.
      await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pause9910() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(${KEY}); RETURN NULL; END $$`);
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS pause9910 ON apps');
      await db.$executeRawUnsafe('CREATE TRIGGER pause9910 BEFORE UPDATE ON apps FOR EACH STATEMENT EXECUTE FUNCTION pause9910()');
      const stop = holder((tx) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${KEY})`);
      await stop.holding;
      ask = askApp();
      await untilBlocked('%UPDATE "public"."apps"%');
      const taker = holder((tx) => tx.$queryRaw`SELECT 1 /* taker9910 */ FROM apps WHERE id = ${orgApp.id} FOR SHARE`);
      await untilBlocked('%taker9910%');
      stop.release();
      await stop.done;
      await ask;
      taker.release();
      await taker.done;
      expect(await listOf()).toEqual([ownerA.id, ownerB.id]);
    } finally {
      for (const h of open.splice(0)) { h.release(); await h.done.catch(() => undefined); }
      await ask?.catch(() => undefined); // the ask is over before the trigger goes, whatever failed above
      await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS pause9910 ON apps');
      await db.$executeRawUnsafe('DROP FUNCTION IF EXISTS pause9910()');
    }
  });

  it('#9860: a first ask does not wait behind an insert of a row that references the App (FOR KEY SHARE)', async () => {
    const extra = await db.user.create({ data: { githubId: 986099, githubUsername: 'fu-extra', handle: 'fu-extra', roles: [] } });
    // An insert with a foreign key to `apps` holds FOR KEY SHARE on the App row until it commits.
    const insert = holder((tx) => tx.appMember.create({ data: { appId: orgApp.id, userId: extra.id, role: 'member' } }));
    await insert.holding;
    const outcome = await Promise.race([askApp().then(() => 'asked'), new Promise<string>((resolve) => setTimeout(() => resolve('WAITED'), 10_000))]);
    insert.release();
    await insert.done;
    expect(outcome).toBe('asked');
    expect(await listOf()).toEqual([ownerA.id, ownerB.id]);
  });

  it('an uninstall committed while the first ask waits: QUESTION_LOG_NOT_FOUND, nothing written', async () => {
    const uninstall = holder(appRowForUpdate, (tx) => tx.app.update({ where: { id: orgApp.id }, data: { uninstalledAt: new Date() } }));
    await uninstall.holding;
    const refused = errorOf(askApp());
    await untilBlocked(WAITS_ON_APP_ROW);
    uninstall.release();
    await uninstall.done;
    expect((await refused).extensions.code).toBe('QUESTION_LOG_NOT_FOUND');
    expect(await db.node.count({ where: { memoryId: orgMem.id } })).toBe(0);
    expect(await audits()).toHaveLength(0);
    expect(await listOf()).toEqual([]);
  });
});

describe('#9723 item 5: a demotion that finished before the first ask is seen', () => {
  it('a demoted owner is not on the first list; the other owner is', async () => {
    await db.appMember.update({ where: { appId_userId: { appId: orgApp.id, userId: ownerA.id } }, data: { role: 'member' } });
    await askApp();
    expect(await listOf()).toEqual([ownerB.id]);
  });

  it('if the only owners were demoted, the creator is used while still a member of the organization', async () => {
    await db.appMember.updateMany({ where: { appId: orgApp.id, role: 'owner' }, data: { role: 'member' } });
    await askApp();
    expect(await listOf()).toEqual([orgAdmin.id]);
  });
});

describe('#9723 item 8: the shared memory is rechecked under the App row', () => {
  it('a worklog made in another team space while the first ask waits moves the pick: the ask is refused and nothing is written', async () => {
    const agent2 = await db.agent.create({ data: { id: generateId(), name: 'Second Agent', urn: 'followup9723.example:second-agent', organizationId: orgId } });
    const second = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'second-shared' }, as(orgAdmin.id));
    await db.memory.update({ where: { id: second.id }, data: { appId: orgApp.id, class: 'app', visibility: null, sharedMemoryOfAgentId: agent2.id, createdAt: new Date('2030-01-01') } });
    expect(agentId).not.toBe(agent2.id);
    const mover = holder(appRowForUpdate, (tx) => tx.node.create({ data: { id: generateId(), memoryId: second.id, loc: 'worklog', name: 'Worklog' } }));
    await mover.holding;
    const refused = errorOf(askApp());
    await untilBlocked(WAITS_ON_APP_ROW);
    mover.release();
    await mover.done;
    expect((await refused).extensions.code).toBe('NODE_WRITE_CONFLICT');
    expect(await logsIn(orgMem.id)).toHaveLength(0);
    expect(await logsIn(second.id)).toHaveLength(0);
    expect(await db.node.count({ where: { memoryId: orgMem.id } })).toBe(0);
    expect(await audits()).toHaveLength(0);
    expect(await listOf()).toEqual([]);
  });
});

describe('#9861: the log made by someone else while the first ask waits for the App row', () => {
  it('the ask plans again and lands its question in that log: one log, no list written by the ask', async () => {
    // A log is made and taken out again, so the ask's plan finds none at `questions` and plans to make one; the holder then puts that
    // very row back (a raw insert, which takes no address key, so it cannot wait on the key the waiting ask already holds).
    await M.createQuestionLog(null, { memoryRef: orgMem.id, loc: 'questions', defaultDeciders: [ownerA.id] }, as(orgAdmin.id));
    const made = await db.node.findFirstOrThrow({ where: { memoryId: orgMem.id, loc: 'questions', role: 'question.log' } });
    await db.node.delete({ where: { id: made.id } });
    const maker = holder(appRowForUpdate, (tx) => tx.node.create({ data: made as unknown as Prisma.NodeUncheckedCreateInput }));
    await maker.holding;
    const ask = askApp();
    await untilBlocked(WAITS_ON_APP_ROW);
    maker.release();
    await maker.done;
    await ask;
    const logs = await logsIn(orgMem.id);
    expect(logs).toHaveLength(1);
    expect(logs[0].id).toBe(made.id);
    expect(await db.node.count({ where: { memoryId: orgMem.id, loc: { startsWith: 'questions:' }, deletedAt: null } })).toBe(1); // the question, in that log
    expect((await audits()).filter((a) => a.op === 'auto')).toHaveLength(0);
    expect(await listOf()).toEqual([]); // the ask wrote no list of its own
  });

  it('#9961: a node that is no question log made at `questions` while the ask waits is not "a log made by someone else": QUESTION_LOG_EXISTS, nothing written', async () => {
    // The guard asks for the ROLE of what it finds (`there?.role === QUESTION_LOG_ROLE`): a plain node there must reach the occupied-loc refusal, not send the ask round again.
    const maker = holder(appRowForUpdate, (tx) => tx.node.create({ data: { id: generateId(), memoryId: orgMem.id, loc: 'questions', name: 'Not a log' } }));
    await maker.holding;
    const refused = errorOf(askApp());
    await untilBlocked(WAITS_ON_APP_ROW);
    maker.release();
    await maker.done;
    const error = await refused;
    expect(error.extensions.code).toBe('QUESTION_LOG_EXISTS');
    // Which door refused: the locked attempt's own (it found the node under the App row lock), not the next plan's. Plan again would also end in QUESTION_LOG_EXISTS,
    // with the plan's wording ("is not a question log"), so the code alone cannot tell the guard `there?.role === QUESTION_LOG_ROLE` from `if (there)`.
    expect(error.message).toContain('already holds a node (or a deleted one)');
    expect(error.message).not.toContain('is not a question log');
    expect(await logsIn(orgMem.id)).toHaveLength(0);
    expect(await db.node.count({ where: { memoryId: orgMem.id } })).toBe(1); // the holder's node, and nothing of the ask's
    expect(await audits()).toHaveLength(0);
    expect(await listOf()).toEqual([]);
  });
});

describe('#9723 items 2, 10 and 12, and the wording of item 1', () => {
  it('the refusal with no decider says why: no owner who can write the memory, and the creator fallback', async () => {
    await db.appMember.deleteMany({ where: { appId: orgApp.id, role: 'owner' } });
    await db.app.update({ where: { id: orgApp.id }, data: { createdBy: asker.id } });
    await db.orgMember.updateMany({ where: { organizationId: orgId, userId: asker.id }, data: { deletedAt: new Date() } });
    const e = await errorOf(askApp(simple(), orgAdmin.id));
    expect(e.extensions.code).toBe('QUESTION_NO_DECIDERS');
    expect(e.message).toMatch(/can write its shared memory/);
    expect(e.message).toMatch(/creator/);
    expect(e.message).not.toMatch(/no owner was found/);
    await nothingWritten();
  });

  it('owners who joined at the same moment: the first 20 by user id', async () => {
    const same = new Date('2025-06-01T00:00:00Z');
    const ids = Array.from({ length: 22 }, () => generateId()).sort();
    // Inserted from the highest id down, so heap order is the reverse of the tiebreak: only the userId order gives the expected list.
    for (const [i, id] of [...ids].reverse().entries()) {
      await db.user.create({ data: { id, githubId: 973000 + i, githubUsername: `fu-bulk${i}`, handle: `fu-bulk${i}`, roles: [] } });
      await db.orgMember.create({ data: { organizationId: orgId, userId: id, role: 'CONTRIBUTOR' } });
      await db.appMember.create({ data: { appId: orgApp.id, userId: id, role: 'owner', createdAt: same } });
    }
    await askApp();
    expect(await listOf()).toEqual(ids.slice(0, 20));
  });

  it('an ask by App with private: false is an ordinary ask and goes through', async () => {
    const asked = await askApp(simple({ private: false }));
    expect(asked.row.loc).toMatch(/^questions:/);
    expect(await logsIn(orgMem.id)).toHaveLength(1);
  });

  it('the tool descriptions and the schema doc name all three default deciders (person: owner; organization: owner-role members, then the creator)', () => {
    const tools = readFileSync(new URL('../../../mcp/questionTools.ts', import.meta.url), 'utf8');
    const sdl = readFileSync(new URL('../../../../../composition/api/graphql/schema/typeDefs.ts', import.meta.url), 'utf8');
    expect(tools.match(/for a person\\'s App its owner, for an organization\\'s App its owner-role members and, when none is left, its creator/g) ?? []).toHaveLength(2);
    expect(sdl).toContain("a person's App: its owner; an organization's App: its owner-role members, at most 20, earliest first, else its");
    const doc = sdl.slice(sdl.indexOf('#9675 (hrn:node:hadronmemory.com:specs:cor:dmo:140:01) — give exactly one of logRef and appRef'), sdl.indexOf('askQuestion(logRef: ID, appRef: ID'));
    expect(doc).not.toContain('QUESTION_LOG_SYSTEM_MEMORY');
    expect(doc).not.toContain('QUESTION_LOG_ANONYMOUS_MEMORY');
  });
});
