/**
 * #9340 (S4b of #2213; cor:api:120:04): `amalit_list_apps` is paged for each of its three callers, and the total of each is the
 * list that caller could list before: an App key (its single App), a person (the Apps they hold) and a worker session
 * (those narrowed to the Apps of its own App's owner, hadron-internal#202). The total counts only readable rows, on every page.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { serveAgentBootPrompt } from '../../modules/platform/test/servedBootPrompt.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const S = (resolvers as any).Session;
const SWITCH = 'WORKER_SESSION_CREDENTIAL_ENABLED';
const saved = process.env[SWITCH];
beforeEach(async () => { process.env[SWITCH] = 'true'; await cleanDb(db); });
import { afterEach } from 'vitest';
afterEach(() => { if (saved === undefined) delete process.env[SWITCH]; else process.env[SWITCH] = saved; });

const pad = (i: number) => String(i).padStart(3, '0');
const appsOf = (text: string) => [...text.matchAll(/\*\*(?:ama|hrn):app:[^*]*?:(home|away)(\d{3})\*\*/g)].map((m) => `${m[1]}${m[2]}`);
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

const HOME = 12;
const AWAY = 13;

async function fixture() {
  const user = await db.user.create({ data: { handle: 'apps-pager', roles: ['READER'] } });
  const home = await db.organization.create({ data: { urn: 'apphome9340.example', name: 'Home' } });
  const away = await db.organization.create({ data: { urn: 'appaway9340.example', name: 'Away' } });
  for (const o of [home, away]) await db.orgMember.create({ data: { organizationId: o.id, userId: user.id, role: 'ADMIN' } });
  const made: Array<{ id: string; label: string }> = [];
  for (let i = 0; i < HOME + AWAY; i++) {
    const inHome = i < HOME;
    const label = inHome ? `home${pad(i)}` : `away${pad(i - HOME)}`;
    const org = inHome ? home : away;
    const app = await db.app.create({ data: { organizationId: org.id, name: label, urn: `${org.urn}:${label}` } });
    await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'owner' } });
    made.push({ id: app.id, label });
  }
  const person: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { user, made, person, home };
}

async function workerSession(userId: string, appId: string) {
  const agent = await db.agent.create({ data: { organizationId: (await db.app.findUniqueOrThrow({ where: { id: appId } })).organizationId!, name: 'ann-agent', urn: `ann9340-${generateId().slice(-6)}.test:a` } });
  await serveAgentBootPrompt(db, agent.id, 'Boot.');
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  const worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId: agent.id, name: 'Ann', slug: 'ann', role: 'engineer', heldByUserId: userId } });
  const { recordCredentialSwitchOn } = await import('../../modules/platform/lib/workerSessionCredential.js');
  await recordCredentialSwitchOn(db);
  const session = await M.startSession({}, { input: { id: generateId(), workerRef: worker.id, appRef: appId } }, { db, userId, roles: ['READER'] } as Context);
  const credential = S.credential(session) as string;
  const row = await db.workerSessionCredential.findFirstOrThrow({ where: { appId }, select: { id: true, sessionId: true, workerId: true } });
  void credential;
  const auth: AuthContext = { workerCredential: row, userId, signInCredential: false, roles: [], clientId: `user:${userId}` } as unknown as AuthContext;
  return createTestableMcpServer(auth);
}

async function walk(srv: ReturnType<typeof createTestableMcpServer>, limit: number) {
  const seen: string[] = [];
  const totals: string[] = [];
  let offset = 0;
  for (let guard = 0; guard < 40; guard++) {
    const text = await srv.callToolText('amalit_list_apps', { limit, offset });
    expect(appsOf(text).length).toBeLessThanOrEqual(limit);
    seen.push(...appsOf(text));
    totals.push(/^(\d+) accessible apps?:/m.exec(text)?.[1] ?? cutLine(text)[0] ?? '');
    const next = /send offset: (\d+) for the next page/.exec(text);
    if (!next) break;
    offset = Number(next[1]);
  }
  return { seen, totals };
}

describe('#9340 amalit_list_apps is paged; each caller\'s total is the list it could list before', () => {
  it('a person: 20 by default with the cut line; a walk shows every App once; the total is 25 on every page', async () => {
    const { person, made } = await fixture();
    const srv = createTestableMcpServer(person);
    const first = await srv.callToolText('amalit_list_apps', {});
    expect(appsOf(first)).toHaveLength(20);
    expect(first).toContain('25 accessible apps:');
    expect(cutLine(first)).toEqual(['[cut] Showing entries 1-20 of 25 (limit 20); send offset: 20 for the next page.']);
    const { seen, totals } = await walk(srv, 7);
    expect([...seen].sort()).toEqual(made.map((m) => m.label).sort());
    expect(new Set(seen).size).toBe(25);
    expect(totals.every((t) => t === '25')).toBe(true);
  }, 120_000);

  it('the "only one App" line follows the total, not the page: a one-row page of 25 Apps never says it', async () => {
    const { person } = await fixture();
    const srv = createTestableMcpServer(person);
    const last = await srv.callToolText('amalit_list_apps', { limit: 1, offset: 24 });
    expect(appsOf(last)).toHaveLength(1);
    expect(last).not.toContain('You only have one App');
    expect(last).toContain('25 accessible apps:');
  }, 120_000);

  it('a worker session: the total is the Apps of its own App\'s owner (12 of 25), on every page', async () => {
    const { user, made } = await fixture();
    const srv = await workerSession(user.id, made[0]!.id);
    const first = await srv.callToolText('amalit_list_apps', {});
    expect(first).toContain(`${HOME} accessible apps:`);
    expect(appsOf(first).every((a) => a.startsWith('home'))).toBe(true);
    const { seen, totals } = await walk(srv, 5);
    expect(seen.sort()).toEqual(made.slice(0, HOME).map((m) => m.label).sort());
    expect(totals.every((t) => t === String(HOME))).toBe(true);
  }, 120_000);

  it('an App key: its single App, a total of 1; a page past it says there is one entry', async () => {
    const { made } = await fixture();
    const key: AuthContext = { workerCredential: null, appId: made[3]!.id, signInCredential: false, roles: [], clientId: `app:${made[3]!.id}` } as unknown as AuthContext;
    const srv = createTestableMcpServer(key);
    const text = await srv.callToolText('amalit_list_apps', {});
    expect(text).toContain('1 accessible app:');
    expect(appsOf(text)).toEqual([made[3]!.label]);
    expect(cutLine(text)).toEqual([]);
    expect(await srv.callToolText('amalit_list_apps', { offset: 5 })).toContain('offset 5 is past the end of this list (1 entry)');
  }, 120_000);

  it('limit above the cap is the cap, below 1 is 1; an offset past the Int bound is refused', async () => {
    const { person } = await fixture();
    const srv = createTestableMcpServer(person);
    expect(appsOf(await srv.callToolText('amalit_list_apps', { limit: 5000 }))).toHaveLength(25);
    expect(appsOf(await srv.callToolText('amalit_list_apps', { limit: 0 }))).toHaveLength(1);
    expect(await srv.callToolText('amalit_list_apps', { offset: 2147483648 })).toContain('offset must be at most 2147483647');
  }, 120_000);
});
