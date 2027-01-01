/**
 * #9576 part A on the MCP surface (cor:dmo:140:05, :09): `amalit_ask_question` addresses a question to a member of the App through the same
 * check GraphQL runs, refuses with the typed codes and makes no question, and `amalit_list_questions` with awaitingMe leaves out what is assigned to
 * someone else, says how many, and lists them with assignedToOthers.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { questionDataSchema } from '../lib/questions/codec.js';
import { type AuthContext } from '../../auth/middleware/auth.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

let org: { id: string };
let admin: { id: string };
let asker: { id: string };
let holger: { id: string };
let rupali: { id: string };
let stranger: { id: string };
let memory: { id: string };
let logId: string;

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const authOf = (userId: string) => ({ userId, roles: ['READER'], clientId: `user:${userId}`, organizationId: org.id }) as AuthContext;
const mcp = (userId: string) => createTestableMcpServer(authOf(userId), { sessionId: `q-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } });
const gqlCtx = (userId: string): Context => ({ workerCredential: null, db, userId, roles: [] });
const code = (text: string) => /^\[([a-z_]+)\]/.exec(text)?.[1] ?? 'NO_ERROR';
const ASK = { title: 'Can you run the migration?', options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }], recommendation: { key: 'yes', reason: 'ready' } };
const questions = () => db.node.findMany({ where: { memoryId: memory.id, role: 'question' } });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Q9576 MCP', urn: 'q9576mcp.example' } });
  const mk = (n: number, name: string) => db.user.create({ data: { githubId: 957700 + n, githubUsername: `mm-${name}`, handle: `mm-${name}`, roles: [] } });
  admin = await mk(1, 'admin'); asker = await mk(2, 'asker'); holger = await mk(3, 'holger'); rupali = await mk(4, 'rupali'); stranger = await mk(5, 'stranger');
  await db.orgMember.createMany({ data: [admin, asker, holger, rupali, stranger].map((u, i) => ({ organizationId: org.id, userId: u.id, role: i === 0 ? 'ADMIN' : 'CONTRIBUTOR' })) });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'q9576mcp.example:team', questionDefaultDeciders: [holger.id] } });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, gqlCtx(admin.id));
  await db.memory.update({ where: { id: memory.id }, data: { appId: app.id, class: 'app', visibility: null } });
  await db.appMember.createMany({ data: [asker, holger, rupali].map((u) => ({ appId: app.id, userId: u.id, role: 'member' })) });
  logId = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', name: 'Questions', defaultDeciders: [holger.id] }, gqlCtx(admin.id))).row.id;
});

describe('#9576 MCP: addressing a member', () => {
  it('amalit_ask_question addresses a member: she is the assignee and a decider beside the App default', async () => {
    const text = await mcp(asker.id).callToolText('amalit_ask_question', { logRef: logId, ...ASK, assignee: rupali.id });
    expect(code(text), text).toBe('NO_ERROR');
    const [row] = await questions();
    const data = questionDataSchema.parse(row.data);
    expect(data.assignee).toBe(rupali.id);
    expect([...data.deciders].sort()).toEqual([holger.id, rupali.id].sort());
  });

  it('refuses a person outside the App, an App id and an authorizing question for a non-default member, each typed, and makes no question', async () => {
    const app = await db.app.findFirstOrThrow({});
    const ask = (extra: Record<string, unknown>) => mcp(asker.id).callToolText('amalit_ask_question', { logRef: logId, ...ASK, ...extra });
    expect(code(await ask({ assignee: stranger.id }))).toBe('question_assignee_not_member');
    expect(code(await ask({ assignee: app.id }))).toBe('question_assignee_not_member');
    expect(code(await ask({ assignee: rupali.id, authorizes: true, grant: { kind: 'x' } }))).toBe('question_authorizing_not_addressable');
    expect(await questions()).toHaveLength(0);
  });
});

describe('#9576 MCP: awaiting me', () => {
  it('leaves out what is assigned to someone else, says how many, and lists them with assignedToOthers', async () => {
    await mcp(asker.id).callToolText('amalit_ask_question', { logRef: logId, ...ASK, assignee: rupali.id });
    const his = await mcp(holger.id).callToolText('amalit_list_questions', { awaitingMe: true });
    expect(his.split('\n')[0]).toBe('0 of 0');
    expect(his).toMatch(/1 more open question is assigned to others/);
    const linked = await mcp(holger.id).callToolText('amalit_list_questions', { awaitingMe: true, assignedToOthers: true });
    expect(linked.split('\n')[0]).toBe('1 of 1');
    const hers = await mcp(rupali.id).callToolText('amalit_list_questions', { awaitingMe: true });
    expect(hers.split('\n')[0]).toBe('1 of 1');
    expect(hers).not.toMatch(/assigned to others/);
  });
});
