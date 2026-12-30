/**
 * #9340 (S4b of #2213; cor:api:120:04): `amalit_list_question_logs` is a page counted and read in SQL (more logs than the
 * GraphQL field's cap answer a page with their total, not a refusal; GraphQL keeps its refusal), and `amalit_list_questions`
 * serves a `limit` above its cap of 50 as 50 and names the next offset when cut. The total counts only readable logs.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const pad = (i: number) => String(i).padStart(3, '0');
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

let admin: string;
let orgId: string;
let memory: { id: string; urn: string };
const as = (): Context => ({ db, userId: admin, roles: [], workerCredential: null } as Context);
const call = (tool: string, params: Record<string, unknown>) =>
  createTestableMcpServer({ workerCredential: null, userId: admin, roles: ['READER'], clientId: `user:${admin}` }).callToolText(tool, params);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Q', urn: 'qpager9340.example' } });
  orgId = org.id;
  admin = (await db.user.create({ data: { githubId: 934001, githubUsername: 'qpager-admin', handle: 'qpager-admin', roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'qpager' }, as());
});

async function logs(n: number, from = 0) {
  const made: string[] = [];
  for (let i = from; i < from + n; i++) made.push((await M.createQuestionLog(null, { memoryRef: memory.id, loc: `q${pad(i)}`, defaultDeciders: [admin] }, as())).row.id);
  return made;
}
const logLocs = (text: string) => [...text.matchAll(/:q(\d{3}) ·|prefix [^·]+· (?:ama|hrn):node:[^·]*:q(\d{3}) ·/g)].map((m) => m[1] ?? m[2]);

describe('#9340 amalit_list_question_logs is paged in SQL', () => {
  it('201 logs answer a page with total 201 (the GraphQL cap of 200 is not a refusal here); a walk shows every log once; GraphQL still refuses', async () => {
    await logs(201);
    const first = await call('amalit_list_question_logs', { memoryRef: memory.id });
    expect(first).toContain('201 question logs:');
    expect(first.split('\n').filter((l) => l.startsWith('- '))).toHaveLength(20);
    expect(cutLine(first)).toEqual(['[cut] Showing entries 1-20 of 201 (limit 20); send offset: 20 for the next page.']);
    const seen = new Set<string>();
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await call('amalit_list_question_logs', { memoryRef: memory.id, limit: 200, offset });
      for (const l of text.split('\n').filter((x) => x.startsWith('- '))) seen.add(l);
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\] Showing entries 201-201 of 201/); break; }
      offset = Number(next[1]);
    }
    expect(seen.size).toBe(201);
    await expect(Q.questionLogs(null, { memoryRef: memory.id }, as())).rejects.toMatchObject({ extensions: { code: 'QUESTION_LOG_TOO_LARGE_FOR_FILTER' } });
  }, 300_000);

  it('a small list prints as it did; limit 0 is 1; a page past the end says how many; an unreadable memory counts nothing', async () => {
    await logs(5);
    const other = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'hidden' }, as());
    await M.createQuestionLog(null, { memoryRef: other.id, loc: 'hidden', defaultDeciders: [admin] }, as());
    const stranger = (await db.user.create({ data: { githubId: 934002, githubUsername: 'qpager-stranger', roles: [] } })).id;
    const fits = await call('amalit_list_question_logs', { memoryRef: memory.id });
    expect(fits).toContain('5 question logs:');
    expect(cutLine(fits)).toEqual([]);
    expect((await call('amalit_list_question_logs', { memoryRef: memory.id, limit: 0 })).split('\n').filter((l) => l.startsWith('- '))).toHaveLength(1);
    expect(await call('amalit_list_question_logs', { memoryRef: memory.id, offset: 900 })).toContain('offset 900 is past the end of this list (5 question logs)');
    expect(await call('amalit_list_question_logs', { memoryRef: memory.id, offset: 2147483648 })).toContain('offset must be at most 2147483647');
    const asStranger = createTestableMcpServer({ workerCredential: null, userId: stranger, roles: ['READER'], clientId: `user:${stranger}` });
    const none = await asStranger.callToolText('amalit_list_question_logs', { memoryRef: memory.id });
    expect(none).toContain('has no question log yet'); // no count, no row, and no hint of the five
    expect(none).not.toContain('5 question logs');
    expect(none).not.toContain('[cut]');
    void logLocs;
  }, 300_000);
});

describe('#9340 amalit_list_questions serves 51+ as 50 and names the next offset', () => {
  it('limit 500 is served as 50 with a cut line (not refused); a walk by 20 shows every question once', async () => {
    const [log] = await logs(1);
    for (let i = 0; i < 55; i++) await M.askQuestion(null, { logRef: log, input: { title: `Question ${pad(i)}?`, yesno: true, recommendation: { key: 'yes', reason: 'r' } } }, as());
    const big = await call('amalit_list_questions', { logRef: log, limit: 500 });
    expect(big.split('\n')[0]).toBe('50 of 55');
    expect(cutLine(big)).toEqual(['[cut] Showing entries 1-50 of 55 (limit 50); send offset: 50 for the next page.']);
    const zero = await call('amalit_list_questions', { logRef: log, limit: 0 });
    expect(zero.split('\n')[0]).toBe('1 of 55');
    const seen = new Set<string>();
    let offset = 0;
    for (let guard = 0; guard < 10; guard++) {
      const text = await call('amalit_list_questions', { logRef: log, limit: 20, offset });
      for (const l of text.split('\n').slice(1).filter((x) => !x.startsWith('['))) seen.add(l);
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(seen.size).toBe(55);
    expect(await call('amalit_list_questions', { logRef: log, offset: 900 })).toContain('offset 900 is past the end of this list (55 questions)');
  }, 300_000);
});
