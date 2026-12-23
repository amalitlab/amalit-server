/**
 * #7430 (hrn:node:hadronmemory.com:specs:cor:agt:020:03; Holger's QSE `install` and QTK `own`): an MCP-only chat binds to an
 * Agent, alone or as a named worker, through amalit_start_session. The numbers are the issue's acceptance criteria; 6a to 6g
 * are its "Who may bind" list. Criterion 5 (none of the disabled tools returns) is pinned in server.mcpTeamCut3082.test.ts.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { lockAuthorityAnchors } from '../../auth/lib/auth/authorityAnchors.js';

type Row = { id: string; urn: string };
let acme: Row, foreign: Row;
/** `team` and `other` are Acme's; `personal` belongs to `member`. */
let team: Row, other: Row, personal: Row;
/** guide: Acme's, installed in team and personal. loose: Acme's, installed nowhere. pub: foreign, PUBLIC, installed nowhere.
 * licensed: foreign, PUBLIC, installed in team under an organization grant. own: `outsider`'s own. */
let guide: Row, loose: Row, pub: Row, licensed: Row, own: Row;
let manager: string, member: string, outsider: string, admin: string;
let iris: { id: string }, irisLoose: { id: string };
let teamMemory: Row;
let seq = 7_430_000;

const PROMPT = (name: string) => `PROMPT-OF-${name}`;
const org = (name: string) => db.organization.create({ data: { id: generateId(), name, urn: `${name}-${generateId().slice(-8).toLowerCase()}.example` } });
const user = async (name: string, roles: string[] = ['READER']) =>
  (await db.user.create({ data: { id: generateId(), githubId: ++seq, githubUsername: `${name}-${seq}`, handle: `${name}-${seq}`, roles: roles as never } })).id;
async function agent(owner: { organizationId?: string; ownerUserId?: string }, root: string, slug: string, visibility: string, personaRole?: string): Promise<Row> {
  const row = await db.agent.create({ data: { id: generateId(), ...owner, urn: `${root}:${slug}`, name: slug, visibility: visibility as never, personaRole } });
  await serveAgentBootPrompt(db, row.id, PROMPT(slug));
  return row;
}
const app = (owner: { organizationId?: string; ownerUserId?: string }, root: string, slug: string) =>
  db.app.create({ data: { id: generateId(), ...owner, name: slug, urn: `${root}:${slug}` } });

const authOf = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, roles: ['READER'], clientId: `user:${userId}`, ...extra }) as AuthContext;
const server = (auth: AuthContext) => createTestableMcpServer(auth, { sessionId: `m-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const start = (auth: AuthContext, args: Record<string, unknown>) => server(auth).callToolText('amalit_start_session', { description: 'a stint', ...args });
const startedId = (out: string) => {
  const id = /Session started: (\S+)/.exec(out)?.[1];
  if (!id) throw new Error(`not started: ${out}`);
  return id;
};
const sessionOf = (out: string) => db.session.findUniqueOrThrow({ where: { id: startedId(out) } });
/** Everything a refused bind must leave as it was. */
const state = async () => ({
  sessions: await db.session.count(), memories: await db.memory.count(), served: await db.servedPrompt.count(),
  held: await db.worker.count({ where: { heldByUserId: { not: null } } }), credentials: await db.workerSessionCredential.count(),
});
/** The one answer for an Agent that does not exist, which every refusal must equal byte for byte. */
const absent = (auth: AuthContext, args: Record<string, unknown> = {}) => start(auth, { agent: 'hrn:agent:nowhere.example:nobody', ...args });
async function expectRefused(auth: AuthContext, args: Record<string, unknown>) {
  const before = await state();
  const out = await start(auth, args);
  expect(out).toContain('AGENT_NOT_FOUND');
  expect(out).toBe(await absent(auth));
  expect(await state()).toEqual(before);
}

beforeEach(async () => {
  await cleanDb(db);
  [acme, foreign] = [await org('acme'), await org('foreign')];
  [manager, member, outsider, admin] = [await user('manager'), await user('member'), await user('outsider'), await user('padmin', ['ADMIN'])];
  await db.orgMember.create({ data: { organizationId: acme.id, userId: manager, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: acme.id, userId: member, role: 'CONTRIBUTOR' } });
  guide = await agent({ organizationId: acme.id }, acme.urn, 'guide', 'ORGANIZATION', 'Guide-Role');
  loose = await agent({ organizationId: acme.id }, acme.urn, 'loose', 'ORGANIZATION');
  pub = await agent({ organizationId: foreign.id }, foreign.urn, 'pub', 'PUBLIC', 'Pub-Role');
  licensed = await agent({ organizationId: foreign.id }, foreign.urn, 'licensed', 'PUBLIC');
  own = await agent({ ownerUserId: outsider }, `own-${seq}`, 'own', 'PERSONAL');
  team = await app({ organizationId: acme.id }, acme.urn, 'team');
  other = await app({ organizationId: acme.id }, acme.urn, 'other');
  personal = await app({ ownerUserId: member }, `personal-${seq}`, 'personal');
  await db.appAgent.createMany({ data: [
    { appId: team.id, agentId: guide.id }, { appId: team.id, agentId: licensed.id }, { appId: personal.id, agentId: guide.id },
  ] });
  await db.agentOrgGrant.create({ data: { orgId: acme.id, agentId: licensed.id, activatedAt: new Date(0) } });
  await db.agentSubscription.create({ data: { userId: member, agentId: guide.id, activatedAt: new Date(0) } });
  iris = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: team.id, agentId: guide.id, name: 'Iris', slug: 'iris' } });
  irisLoose = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: team.id, agentId: loose.id, name: 'Lena', slug: 'lena' } });
  teamMemory = await db.memory.create({ data: { id: generateId(), urn: `${acme.urn}:team-shared`, name: 'team-shared', class: 'app', appId: team.id, organizationId: acme.id } });
});

describe('#7430 criterion 1: a chat bound to an Agent, with no worker', () => {
  it('records the Agent and no worker, and answers with the served boot prompt and where its tasks and processes are', async () => {
    const out = await start(authOf(member), { app: team.urn, agent: `hrn:agent:${guide.urn}` });
    const row = await sessionOf(out);
    expect(row).toMatchObject({ agentId: guide.id, workerId: null, appId: team.id, userId: member });
    expect(out).toContain(PROMPT('guide'));
    expect(out).toContain('with no worker');
    expect(out).toContain(`amalit_agent_tasks(agentRef: "hrn:agent:${guide.urn}")`);
    expect(out).toContain(`amalit_agent_processes(agentRef: "hrn:agent:${guide.urn}")`);
    expect(await db.worker.count({ where: { heldByUserId: { not: null } } })).toBe(0);
  });

  it.each([['id', () => guide.id], ['URN', () => `hrn:agent:${guide.urn}`], ['name, any case', () => 'GUIDE'], ['role, any case', () => 'guide-role']])('takes the Agent by %s', async (_form, ref) => {
    expect((await sessionOf(await start(authOf(member), { app: team.urn, agent: ref() }))).agentId).toBe(guide.id);
  });

  it('refuses the bind, writing nothing, when the boot prompt cannot be served (cor:agt:040:10)', async () => {
    await db.agent.update({ where: { id: guide.id }, data: { bootPromptNodeId: null, bootPromptUrn: null } });
    const before = await state();
    const out = await start(authOf(member), { app: team.urn, agent: guide.id });
    expect(out).toContain('[BOOT_PROMPT_NOT_SET]');
    expect(await state()).toEqual(before);
  });

  it('whoami names the Agent on the row, not "nobody"', async () => {
    const auth = authOf(member);
    const id = startedId(await start(auth, { app: team.urn, agent: guide.id }));
    const out = await server(auth).callToolText('amalit_whoami', {});
    expect(out).toContain(`session ${id} (agent session id`);
    expect(out).toContain(`hrn:agent:${guide.urn}`);
    expect(out).not.toContain('working as: nobody');
  });

  it('a name two bindable Agents share is ambiguous, listing only those two', async () => {
    const twin = await agent({ organizationId: acme.id }, acme.urn, 'twin', 'ORGANIZATION', 'guide');
    await db.appAgent.create({ data: { appId: team.id, agentId: twin.id } });
    await db.agent.update({ where: { id: pub.id }, data: { personaRole: 'guide' } });
    const before = await state();
    const out = await start(authOf(member), { app: team.urn, agent: 'guide' });
    expect(out).toContain('[AGENT_REF_AMBIGUOUS]');
    expect(out).toContain(guide.urn);
    expect(out).toContain(twin.urn);
    expect(out).not.toContain(pub.urn);
    expect(await state()).toEqual(before);
  });

  it('a name holding ILIKE wildcards matches only itself', async () => {
    await expectRefused(authOf(member), { app: team.urn, agent: 'g_ide' });
    await expectRefused(authOf(member), { app: team.urn, agent: '%' });
  });

  it('a label ending in a backslash is refused as absent, whatever Agents exist beside it', async () => {
    // Unescaped, PostgreSQL faults on such a pattern only when a row starts with the text before the backslash. That row can
    // be an Agent the caller may not see, so the fault says it exists.
    for (const agent of ['pub\\', 'pub-role\\', 'guide\\', '\\']) await expectRefused(authOf(member), { app: team.urn, agent });
  });

  it.each(['back\\slash', 'ends\\', '100%', 'snake_case'])('an Agent whose name or role holds a pattern character is found by it: %s', async (label) => {
    await db.agent.update({ where: { id: guide.id }, data: { name: label, personaRole: null } });
    expect((await sessionOf(await start(authOf(member), { app: team.urn, agent: label.toUpperCase() }))).agentId).toBe(guide.id);
    await db.agent.update({ where: { id: guide.id }, data: { name: 'guide', personaRole: label } });
    expect((await sessionOf(await start(authOf(member), { app: team.urn, agent: label }))).agentId).toBe(guide.id);
  });
});

describe('#7430 criterion 2: a named worker binds as the CLI binds it', () => {
  it.each([['id', () => iris.id], ['name', () => 'Iris'], ['URN', () => `hrn:worker:${team.urn}:iris`]])('by %s: worker, Agent, App, hold, record and briefing', async (_form, ref) => {
    const out = await start(authOf(member), { app: team.urn, workerRef: ref() });
    expect(out).not.toContain('MCP_WORKER_BINDING_UNSUPPORTED');
    const row = await sessionOf(out);
    expect(row).toMatchObject({ workerId: iris.id, agentId: guide.id, appId: team.id, userId: member });
    expect((await db.worker.findUniqueOrThrow({ where: { id: iris.id } })).heldByUserId).toBe(member);
    expect(await db.servedPrompt.count({ where: { sessionId: row.id, workerId: iris.id } })).toBe(1);
    expect(out).toContain('Working as Iris');
    expect(out).toContain(PROMPT('guide'));
  });

  it('takes the App from the worker when none is named or selected', async () => {
    expect((await sessionOf(await start(authOf(member), { workerRef: iris.id }))).appId).toBe(team.id);
  });

  it('with an Agent named too: the worker\'s own is redundant, a different bindable one is refused, and neither replaces the casting', async () => {
    const before = await state();
    const out = await start(authOf(member), { app: team.urn, workerRef: iris.id, agent: licensed.id });
    expect(out).toContain('agentRef and workerRef disagree');
    expect(await state()).toEqual(before);
    await expectRefused(authOf(member), { app: team.urn, workerRef: iris.id, agent: pub.id });
    expect(await sessionOf(await start(authOf(member), { app: team.urn, workerRef: iris.id, agent: guide.id })))
      .toMatchObject({ workerId: iris.id, agentId: guide.id });
  });

  it('mints no credential: the answer is a transcript, so there is nowhere to hand it back', async () => {
    const out = await start(authOf(member), { app: team.urn, workerRef: iris.id });
    startedId(out);
    expect(await db.workerSessionCredential.count()).toBe(0);
    expect(out).not.toContain('hdr_wsc_');
  });

  it('a host\'s launch grant is still refused, reading and writing nothing', async () => {
    const before = await state();
    expect(await start(authOf(member), { app: team.urn, launchGrant: 'lg-none' })).toContain('[MCP_WORKER_BINDING_UNSUPPORTED]');
    expect(await state()).toEqual(before);
  });
});

describe('#7430 criterion 3: many chats per Agent, one per worker', () => {
  it('two people and two chats of one person are bound to one Agent at once', async () => {
    const ids = [];
    for (const who of [member, member, manager]) ids.push(startedId(await start(authOf(who), { app: team.urn, agent: guide.id })));
    expect(await db.session.count({ where: { id: { in: ids }, endedAt: null, agentId: guide.id } })).toBe(3);
  });

  it('a second bind of a live worker is WORKER_TAKEN, and an Agent-only chat never takes the worker', async () => {
    startedId(await start(authOf(member), { app: team.urn, agent: guide.id }));
    startedId(await start(authOf(member), { app: team.urn, workerRef: iris.id }));
    const before = await state();
    expect(await start(authOf(member), { app: team.urn, workerRef: iris.id })).toContain('[WORKER_TAKEN]');
    expect(await state()).toEqual(before);
  });
});

describe('#7430 criterion 4: attribution', () => {
  const write = async (auth: AuthContext, loc: string, session: string) => {
    const srv = server(auth);
    const urn = `hrn:node:${teamMemory.urn}:${loc}`;
    expect(await srv.callToolText('amalit_create_node', { urn, name: loc, session })).not.toMatch(/^Error|^\[/);
    const node = await db.node.findFirstOrThrow({ where: { memoryId: teamMemory.id, loc } });
    return { node, read: await srv.callToolText('amalit_get_node', { urn }) };
  };

  it('a write from an Agent-only chat names the person and the Agent, and no worker', async () => {
    const auth = authOf(member, { appId: team.id });
    const { node, read } = await write(auth, 'w:agent', startedId(await start(auth, { agent: guide.id })));
    expect(node).toMatchObject({ createdBy: `user:${member}`, createdByAgentId: guide.id, createdByWorkerId: null });
    expect(read).toContain(`hrn:agent:${guide.urn}`);
  });

  it('a write from a worker chat names the person, the Agent and the worker', async () => {
    const auth = authOf(member, { appId: team.id });
    const { node } = await write(auth, 'w:worker', startedId(await start(auth, { workerRef: iris.id })));
    expect(node).toMatchObject({ createdBy: `user:${member}`, createdByAgentId: guide.id, createdByWorkerId: iris.id });
  });
});

describe('#7430 criterion 6: who may bind', () => {
  it('(a) an Agent installed in the session\'s App binds, a licensed foreign one included', async () => {
    expect((await sessionOf(await start(authOf(member), { app: team.urn, agent: licensed.id }))).agentId).toBe(licensed.id);
  });

  it('(a) an App key binds an Agent its own App installs, and no other', async () => {
    const key = { appId: team.id, appKeyId: generateId(), roles: [] } as unknown as AuthContext;
    expect(await sessionOf(await start(key, { agent: guide.id }))).toMatchObject({ agentId: guide.id, userId: null, appId: team.id });
    await expectRefused(key, { agent: loose.id });
  });

  it('(a) an Agent the caller manages binds with an App that does not install it, and with none', async () => {
    expect(await sessionOf(await start(authOf(manager), { app: other.urn, agent: loose.id }))).toMatchObject({ agentId: loose.id, appId: other.id });
    const bare = await start(authOf(manager), { agent: loose.id });
    expect(await sessionOf(bare)).toMatchObject({ agentId: loose.id, appId: null });
    expect(bare).toContain(PROMPT('loose'));
    expect((await sessionOf(await start(authOf(outsider), { agent: 'own' }))).agentId).toBe(own.id);
  });

  it('(a) an App still selected after the caller lost it takes no bind, not even of an Agent they own', async () => {
    const before = await state();
    expect(await start(authOf(outsider, { appId: team.id }), { agent: own.id })).toContain('App not found');
    expect(await state()).toEqual(before);
  });

  it('(b) a PUBLIC Agent the caller neither manages nor has installed is refused', async () => {
    await expectRefused(authOf(member), { app: team.urn, agent: pub.id });
    await expectRefused(authOf(member), { agent: pub.id });
  });

  it('(c) with no App, an Agent the caller does not manage is refused though one of their Apps installs it', async () => {
    await expectRefused(authOf(member), { agent: guide.id });
  });

  it('(a, c) an install in another App of the caller does not count', async () => {
    await expectRefused(authOf(member), { app: other.urn, agent: guide.id });
  });

  it('(d) a revoked or an expired licence refuses, on an organization\'s App and on a personal one', async () => {
    startedId(await start(authOf(member), { app: personal.urn, agent: guide.id }));
    for (const lapse of [{ revokedAt: new Date() }, { revokedAt: null, expiresAt: new Date(1) }]) {
      await db.agentOrgGrant.updateMany({ data: lapse });
      await db.agentSubscription.updateMany({ data: lapse });
      await expectRefused(authOf(member), { app: team.urn, agent: licensed.id });
      await expectRefused(authOf(member), { app: personal.urn, agent: guide.id });
    }
  });

  it('(d) a personal App\'s owner who left the Agent\'s organization is refused', async () => {
    await db.orgMember.updateMany({ where: { userId: member }, data: { deletedAt: new Date() } });
    await expectRefused(authOf(member), { app: personal.urn, agent: guide.id });
  });

  it('(d) a member of a personal App outside the Agent\'s organization is refused its text', async () => {
    await db.appMember.create({ data: { appId: personal.id, userId: outsider, role: 'member' } });
    await expectRefused(authOf(outsider), { app: personal.urn, agent: guide.id });
  });

  it('(e) a platform admin is refused by that role, installed or not, and binds in their own right', async () => {
    const auth = authOf(admin, { roles: ['ADMIN'] });
    await expectRefused(auth, { agent: loose.id });
    await expectRefused(auth, { app: team.urn, agent: guide.id });
    await db.appMember.create({ data: { appId: team.id, userId: admin, role: 'member' } });
    startedId(await start(auth, { app: team.urn, agent: guide.id }));
    await expectRefused(auth, { app: team.urn, agent: loose.id });
  });

  it('(f) every refusal is the absent Agent\'s, by id, URN, name, role and malformed reference', async () => {
    for (const ref of [pub.id, `hrn:agent:${pub.urn}`, 'pub', 'Pub-Role', generateId(), 'nobody', 'hrn:agent:x', pub.urn, 'a:b:c:d']) {
      await expectRefused(authOf(member), { app: team.urn, agent: ref });
    }
  });

  it('(f) a deleted Agent is refused to its manager too', async () => {
    await db.agent.update({ where: { id: loose.id }, data: { deletedAt: new Date() } });
    await expectRefused(authOf(manager), { agent: loose.id });
  });

  it('(f, g) a worker whose Agent was deleted is refused to that Agent\'s manager', async () => {
    await db.agent.update({ where: { id: loose.id }, data: { deletedAt: new Date() } });
    await expectRefused(authOf(manager), { app: team.urn, workerRef: irisLoose.id });
  });

  it('(g) a named worker whose Agent fails is refused the same way before anything is written', async () => {
    await expectRefused(authOf(member), { app: team.urn, workerRef: irisLoose.id });
    await expectRefused(authOf(member), { app: team.urn, workerRef: 'Lena', force: true });
    // Its manager may bind it: the check is the Agent-only one, not a stricter one.
    startedId(await start(authOf(manager), { app: team.urn, workerRef: irisLoose.id }));
  });

  it('a run binds to nothing, not even an Agent the person it acts for manages', async () => {
    const run = authOf(manager, { clientId: `run:${generateId()}` });
    await expectRefused(run, { agent: loose.id });
    await expectRefused(run, { app: team.urn, agent: guide.id });
    startedId(await start(authOf(manager), { agent: loose.id }));
  });

  it('an impersonated session binds to nothing', async () => {
    const auth = authOf(manager, { impersonation: { sessionId: 's', actorUserId: admin, orgId: acme.id, expiresAt: new Date('2099-01-01') } as never });
    const before = await state();
    expect(await start(auth, { app: team.urn, agent: guide.id })).not.toContain('Session started');
    expect(await start(auth, { agent: loose.id })).not.toContain('Session started');
    expect(await state()).toEqual(before);
  });
});

/**
 * #7796: how long the waiting-bind test below polls for the database to show the bind blocked, and how long the test may run.
 * Three 5 s defaults cut a larger poll budget unless each is raised with it: vitest's per-test timeout, and Prisma's timeout on the
 * interactive transaction that holds the lock while the poll runs. So: poll < holding transaction < test, with room to spare.
 */
const BIND_BLOCKED_POLL_MS = 15_000;
const HOLDING_TX_MS = 25_000; // the transaction that holds the lock while the bind is awaited: Prisma closes an interactive one after 5 s by default
const WAITING_BIND_TEST_MS = 30_000;

describe('#7430: judged again inside the bind\'s own transaction', () => {
  /** A db whose first transaction starts after `change` has committed: what a bind that waited would find. */
  const dbAfter = (change: () => Promise<unknown>) => new Proxy(db, {
    get: (target, key) => key !== '$transaction' ? Reflect.get(target, key) : async (...args: unknown[]) => {
      await change();
      return (target.$transaction as (...a: unknown[]) => Promise<unknown>).apply(target, args);
    },
  }) as typeof db;
  const uninstall = () => db.appAgent.deleteMany({ where: { appId: team.id, agentId: guide.id } });
  const bind = (input: Record<string, unknown>) => resolvers.Mutation.startSession(
    {}, { input: { id: generateId(), appRef: team.id, ...input }, agentBindGate: true } as never,
    { ...authOf(member), db: dbAfter(uninstall) } as unknown as Context,
  );

  it.each([['an Agent', () => ({ agentRef: guide.id })], ['a worker', () => ({ workerRef: iris.id })]])('an install that ended while the bind of %s waited refuses it', async (_what, input) => {
    await expect(bind(input())).rejects.toThrow('AGENT_NOT_FOUND');
    expect(await db.session.count()).toBe(0);
    expect(await db.worker.count({ where: { heldByUserId: { not: null } } })).toBe(0);
  });

  it('waits for a door that is ending the caller\'s standing, and then refuses', async () => {
    let settled = false;
    let outcome: Promise<unknown> = Promise.resolve();
    await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: member }], 'exclusive');
      await tx.orgMember.deleteMany({ where: { userId: member } });
      outcome = resolvers.Mutation.startSession({}, { input: { id: generateId(), appRef: team.id, agentRef: guide.id }, agentBindGate: true } as never,
        { ...authOf(member), db } as unknown as Context).then(() => 'bound', (e: Error) => e.message).finally(() => { settled = true; });
      // Until the database shows the bind blocked on this transaction, or the bind is over: never a fixed time. The poll costs
      // nothing when the bind blocks at once; the budget is for a host under heavy load (#7796).
      await expect.poll(async () => settled || (await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
        WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`)[0].n > 0n, { timeout: BIND_BLOCKED_POLL_MS }).toBe(true);
      expect(settled).toBe(false);
    }, { timeout: HOLDING_TX_MS });
    expect(await outcome).toContain('AGENT_NOT_FOUND');
    expect(await db.session.count()).toBe(0);
  }, WAITING_BIND_TEST_MS);
});

describe('#7430: what the bind gate leaves alone', () => {
  const impersonation = () => ({ sessionId: 's', actorUserId: admin, orgId: acme.id, expiresAt: new Date('2099-01-01') }) as never;

  it('a plain start by an App key or in a support view is recorded as before: the App or the viewed person, and no Agent', async () => {
    const key = { appId: team.id, appKeyId: generateId(), roles: [] } as unknown as AuthContext;
    expect(await sessionOf(await start(key, {}))).toMatchObject({ appId: team.id, userId: null, agentId: null, workerId: null });
    expect(await sessionOf(await start(authOf(member, { impersonation: impersonation() }), { app: team.urn })))
      .toMatchObject({ appId: team.id, userId: member, agentId: null, workerId: null });
  });

  it('GraphQL cannot name agentBindGate, as an argument or in the input, and keeps its own read gate', async () => {
    const gql = new ApolloServer<Context>({ typeDefs, resolvers });
    const run = async (query: string, input: Record<string, unknown>) => {
      const res = await gql.executeOperation(
        { query, variables: { input: { id: generateId(), ...input } } },
        { contextValue: { ...authOf(member), db } as unknown as Context },
      );
      if (res.body.kind !== 'single') throw new Error('unexpected');
      return res.body.singleResult;
    };
    const plain = 'mutation($input: SessionInput!) { startSession(input: $input) { id } }';
    const asArgument = await run('mutation($input: SessionInput!) { startSession(input: $input, agentBindGate: true) { id } }', {});
    expect(asArgument.errors?.[0].message).toContain('Unknown argument "agentBindGate"');
    const inInput = await run(plain, { agentBindGate: true });
    expect(inInput.errors?.[0].message).toContain('"agentBindGate" is not defined');
    expect(await db.session.count()).toBe(0);
    // The read gate admits a PUBLIC Agent as provenance, which the bind gate refuses (criterion 6b).
    expect((await run(plain, { agentRef: pub.id })).errors).toBeUndefined();
    expect(await db.session.count({ where: { agentId: pub.id } })).toBe(1);
  });
});
