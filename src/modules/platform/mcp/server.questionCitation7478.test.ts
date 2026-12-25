/**
 * #7478 (cor:api:260:01, cor:api:140:01; Victor's FIT on the issue): a NUL byte or a lone UTF-16 surrogate in the `spec` of a
 * question's reference item (`blocks`, `sources`, `specsTouched`, `specsMustChange`) is a caller's bad citation. It answers a typed
 * refusal before any read, naming the field and the expected shape and quoting nothing the caller sent, never
 * INTERNAL_SERVER_ERROR. GraphQL `askQuestion` and `amendQuestion` and the MCP tools refuse the same way. Validity only: a
 * well-formed citation that names no spec is not judged here.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

type ToolResult = { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { error?: { code?: string } } };
type Fn = (p: unknown, a: unknown, c: Context) => Promise<any>;
const M = resolvers.Mutation as unknown as Record<string, Fn>;

let org: { id: string };
let admin: { id: string };
let memory: { id: string };
let logId: string;
const gqlCtx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
const mcp = () => createTestableMcpServer(
  { userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}`, organizationId: org.id } as AuthContext,
  { sessionId: `q-${generateId()}`, cachedAppResolution: { kind: 'multi-app' } },
);
const call = (tool: string, args: Record<string, unknown>) => mcp().callTool(tool, args) as Promise<ToolResult>;

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Citation', urn: 'cite.example' } });
  admin = await db.user.create({ data: { githubId: 747801, githubUsername: 'cite-admin', handle: 'cite-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  memory = await M.createMemory(null, { orgRef: org.id, name: 'team-shared' }, gqlCtx());
  logId = (await M.createQuestionLog(null, { memoryRef: memory.id, loc: 'questions', defaultDeciders: [admin.id] }, gqlCtx())).row.id;
});

const BAD = [['a NUL byte', '\u0000'], ['a lone high surrogate', '\ud800'], ['a lone low surrogate', '\udc00']] as const;
const LISTS = ['blocks', 'sources', 'specsTouched', 'specsMustChange'] as const;
const OPTIONS = [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }];
const ASK = { title: 'Cite it?', options: OPTIONS, recommendation: { key: 'yes', reason: 'Because' } };

/** The wire must not carry the bad character, nor any of the citation around it. */
function expectQuotesNothing(wire: string, bad: string) {
  expect(wire).not.toContain(bad);
  expect(wire).not.toContain(JSON.stringify(bad).slice(1, -1));
  expect(wire).not.toContain('cor:');
  expect(wire).not.toContain('INTERNAL_SERVER_ERROR');
}

describe('#7478 a malformed spec citation on a question is a typed refusal', () => {
  for (const [what, bad] of BAD) {
    describe(what, () => {
      it.each(LISTS)('MCP amalit_ask_question: %s item spec', async (list) => {
        const res = await call('amalit_ask_question', { logRef: logId, ...ASK, [list]: [{ spec: `cor:a${bad}b` }] });
        const text = res.content[0].text;
        expect(res.isError, text).toBe(true);
        expect(text).toMatch(/^\[question_invalid\] /);
        expect(text).toContain(`${list}`);
        expect(text).toContain('The spec citation is not valid');
        expectQuotesNothing(JSON.stringify(res), bad);
      });

      it.each(LISTS)('GraphQL askQuestion: %s item spec', async (list) => {
        const err = await M.askQuestion(null, { logRef: logId, input: { ...ASK, [list]: [{ spec: `cor:a${bad}b` }] } }, gqlCtx()).catch((e) => e);
        expect(err.extensions?.code, err.message).toBe('QUESTION_INVALID');
        expect(err.message).toContain('The spec citation is not valid');
        expectQuotesNothing(JSON.stringify({ m: err.message, e: err.extensions }), bad);
      });

      it.each(LISTS)('GraphQL and MCP amend: %s item spec', async (list) => {
        const asked = await M.askQuestion(null, { logRef: logId, input: ASK }, gqlCtx());
        const ref = asked.row.id as string;
        const err = await M.amendQuestion(null, { ref, input: { [list]: [{ spec: `cor:a${bad}b` }] }, expectedRevision: asked.row.revSeq, reason: 'cite' }, gqlCtx()).catch((e) => e);
        expect(err.extensions?.code, err.message).toBe('QUESTION_INVALID');
        expectQuotesNothing(JSON.stringify({ m: err.message, e: err.extensions }), bad);
        const res = await call('amalit_amend_question', { ref, expectedRevision: asked.row.revSeq, reason: 'cite', [list]: [{ spec: `cor:a${bad}b` }] });
        expect(res.isError, res.content[0].text).toBe(true);
        expect(res.content[0].text).toMatch(/^\[question_invalid\] /);
        expectQuotesNothing(JSON.stringify(res), bad);
      });
    });
  }

  // #7538: a good item before the bad one, so the pointer is the bad item's own index.
  it.each(LISTS)('#7538 %s: the pointer names the bad item, not the first', async (list) => {
    const items = [{ spec: 'cor:api:260' }, { ref: 'hadron-server#7478' }, { spec: 'cor:a\u0000b' }];
    const err = await M.askQuestion(null, { logRef: logId, input: { ...ASK, [list]: items } }, gqlCtx()).catch((e) => e);
    expect(err.extensions?.pointers, err.message).toEqual([expect.objectContaining({ pointer: `/${list}/2/spec` })]);
  });

  // #7538: an id that names nothing is what a read would refuse first, so the answer shows that no read ran.
  it('#7538 the refusal comes before any read: an unknown log id and an unknown question id answer QUESTION_INVALID', async () => {
    const bad = [{ spec: 'cor:a\u0000b' }];
    const unknown = generateId();
    const attempts = [
      (blocks: unknown) => M.askQuestion(null, { logRef: unknown, input: { ...ASK, blocks } }, gqlCtx()),
      (blocks: unknown) => M.amendQuestion(null, { ref: unknown, input: { blocks }, expectedRevision: 1, reason: 'cite' }, gqlCtx()),
    ];
    for (const attempt of attempts) {
      // The control: with a good spec the same id is refused by the read, so it really names nothing.
      const read = await attempt([{ spec: 'cor:api:260' }]).catch((e) => e);
      expect(read.extensions?.code, read.message).toBeDefined();
      expect(read.extensions.code).not.toBe('QUESTION_INVALID');
      const err = await attempt(bad).catch((e) => e);
      expect(err.extensions?.code, err.message).toBe('QUESTION_INVALID');
    }
  });

  it('the refusal comes before any write: the call is refused and no question was created', async () => {
    const res = await call('amalit_ask_question', { logRef: logId, ...ASK, blocks: [{ spec: 'cor:a\u0000b' }] });
    expect(res.isError, res.content[0].text).toBe(true);
    expect(res.content[0].text).toMatch(/^\[question_invalid\] /);
    expect(await db.node.count({ where: { memoryId: memory.id, role: 'question' } })).toBe(0);
  });

  it('validity only: a well-formed citation that names no spec, and an emoji pair, are not refused here', async () => {
    const res = await call('amalit_ask_question', { logRef: logId, ...ASK, specsTouched: [{ spec: 'cor:zzz:999:99' }, { spec: 'cor:a\u{1F600}b' }] });
    expect(res.isError, res.content[0].text).not.toBe(true);
  });
});
