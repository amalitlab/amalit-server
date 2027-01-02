/**
 * hadron-internal#115 (QGK = A): one request may make the server read only so much URN text, and the read that would pass
 * it is refused BEFORE the text is looked at, with the existing too-complex code (`QUERY_TOO_COMPLEX`, `limit: 'urn-text'`).
 *
 * Boots the REAL server (createServerOnCleanDb, #3066) and posts signed out with many fields over one long ref, then signed
 * in over the real `/mcp` route. Each refusal is asserted at its own field path, so an early rejection of the whole request
 * cannot satisfy a test, and the count of fields that were still answered shows the cut was made at the budget and not before it.
 *
 * Not here: no URN is refused for its own length (the grammar has no such rule), pinned in `shared/lib/urnTextBudget.test.ts`
 * with the ~20 KB node URN of 5,000 segments; and here, a request of such URNs well inside the budget is answered whole.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { mintUserApiKey } from '../../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../test/startServerFixture.js';
import { DEFAULT_URN_TEXT_BUDGET, URN_TEXT_BUDGET_ENV, UrnTextBudgetError } from '../../../shared/lib/urnTextBudget.js';
import { CLIENT_ERROR_MAPPINGS } from './clientErrorMappings.js';
import { MEMORY_ONLY_CLIENT_ERROR_MAPPINGS } from './memoryOnlyErrorMappings.js';
import { toolErrorResult } from '../../../modules/core/mcp/toolError.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

interface Answer { status: number; json: { data?: Record<string, unknown> | null; errors?: Array<{ message: string; path?: unknown[]; extensions?: Record<string, unknown> }> }; text: string }

const listen = async (): Promise<{ server: Server; base: string }> => {
  const server = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};

/** A ref of about `chars` characters that is not a URN (the ref check answers it typed, after the URN is read). */
const refOf = (chars: number): string => 'hrn:memory:acme.example:notes' + '@a.example'.repeat(Math.max(0, Math.floor((chars - 29) / 10)));

async function post(base: string, ref: string, aliases: number, bearer?: string): Promise<Answer> {
  const fields = Array.from({ length: aliases }, (_, i) => `m${i}: memory(ref: $r) { name }`).join(' ');
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'apollo-require-preflight': 'true', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ query: `query Q($r: ID!) { ${fields} }`, variables: { r: ref } }),
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text), text };
}

const codeAt = (a: Answer, alias: number): unknown => a.json.errors?.find((e) => (e.path ?? [])[0] === `m${alias}`)?.extensions?.code;
const codes = (a: Answer, aliases: number): unknown[] => Array.from({ length: aliases }, (_, i) => codeAt(a, i));

describe('GraphQL, with the default budget', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => { ({ server, base } = await listen()); });
  afterAll(async () => { await closeServerIfStarted(server); });

  it('300 fields over one ~1 MB ref: the reads past the budget are refused at their own path, before the read', async () => {
    const ref = refOf(1_000_000);
    const aliases = 300;
    const a = await post(base, ref, aliases);
    expect(a.status).toBe(400); // the too-complex refusal's own status (its `http` extension)
    expect(a.json.errors).toHaveLength(aliases);
    const c = codes(a, aliases);
    const answered = c.filter((x) => x === 'URN_NOT_QUALIFIED').length;
    const refused = c.filter((x) => x === 'QUERY_TOO_COMPLEX').length;
    // Every field answered one way or the other, and the reads stopped at the budget: floor(8 MiB / ~1 MB) got through.
    expect(answered + refused).toBe(aliases);
    expect(answered).toBe(Math.floor(DEFAULT_URN_TEXT_BUDGET / ref.length));
    expect(refused).toBe(aliases - answered);
    expect(c).not.toContain('INTERNAL_SERVER_ERROR');
    const err = a.json.errors!.find((e) => e.extensions?.code === 'QUERY_TOO_COMPLEX')!;
    expect(err.message).toBe('The request carries too much URN text.');
    expect(err.extensions).toMatchObject({ code: 'QUERY_TOO_COMPLEX', limit: 'urn-text', max: DEFAULT_URN_TEXT_BUDGET });
    // Fixed words: the answer quotes no part of the ref, and so stays small however large the ref was.
    expect(a.text).not.toContain('@a.example@a.example');
    expect(a.text.length).toBeLessThan(200_000);
  }, 90_000);

  it('10 fields over one ~23 MB ref: every read is past the budget and refused, none is looked at', async () => {
    const a = await post(base, refOf(23_000_000), 10);
    expect(a.status).toBe(400);
    expect(codes(a, 10)).toEqual(Array(10).fill('QUERY_TOO_COMPLEX'));
    expect(a.json.errors!.map((e) => e.extensions?.limit)).toEqual(Array(10).fill('urn-text'));
    expect(a.text.length).toBeLessThan(10_000);
  }, 90_000);

  it('a request well inside the budget is answered whole, as it was (the ~20 KB node URN of 5,000 segments, in 100 fields)', async () => {
    const node = `hrn:node:acme.example:notes:${Array.from({ length: 5000 }, (_, i) => `s${i}`).join(':')}`;
    expect(node.length).toBeGreaterThan(20_000);
    const a = await post(base, node, 100);
    expect(a.status).toBe(200);
    const c = codes(a, 100);
    expect(c).not.toContain('QUERY_TOO_COMPLEX');
    expect(c).not.toContain('INTERNAL_SERVER_ERROR');
    expect(c.every((x) => typeof x === 'string')).toBe(true);
  }, 90_000);

  it('one request cannot spend another request\'s budget: a refused request is followed by an answered one', async () => {
    const big = await post(base, refOf(23_000_000), 2);
    expect(codes(big, 2)).toEqual(['QUERY_TOO_COMPLEX', 'QUERY_TOO_COMPLEX']);
    const small = await post(base, refOf(1000), 3);
    expect(codes(small, 3)).toEqual(['URN_NOT_QUALIFIED', 'URN_NOT_QUALIFIED', 'URN_NOT_QUALIFIED']);
  }, 90_000);
});

describe('the operator setting and /mcp, with a small budget', () => {
  const BUDGET = 3000;
  let server: Server;
  let base: string;
  let key: string;

  beforeAll(async () => {
    vi.stubEnv(URN_TEXT_BUDGET_ENV, String(BUDGET));
    ({ server, base } = await listen());
  });
  afterAll(async () => { await closeServerIfStarted(server); vi.unstubAllEnvs(); });
  beforeEach(async () => {
    await cleanDb(db);
    const user = await db.user.create({ data: { id: generateId(), handle: 'u115-reader', roles: ['READER'] } });
    key = (await mintUserApiKey(db, { userId: user.id, label: 'k', createdBy: user.id, issuedVia: 'admin' })).rawKey;
  });

  it('GraphQL takes the budget from REQUEST_MAX_URN_TEXT_CHARS at boot', async () => {
    const a = await post(base, refOf(1000), 5, key);
    expect(codes(a, 5)).toEqual(['URN_NOT_QUALIFIED', 'URN_NOT_QUALIFIED', 'URN_NOT_QUALIFIED', 'QUERY_TOO_COMPLEX', 'QUERY_TOO_COMPLEX']);
    expect(a.json.errors![3]!.extensions).toMatchObject({ limit: 'urn-text', max: BUDGET });
  });

  let rpc = 1;
  const mcp = (body: unknown, session?: string) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(session ? { 'mcp-session-id': session } : {}) },
    body: JSON.stringify(body),
  });
  async function session(): Promise<string> {
    const opened = await mcp({ jsonrpc: '2.0', id: rpc++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'u115', version: '1' } } });
    expect(opened.status).toBe(200);
    const sid = opened.headers.get('mcp-session-id')!;
    await (await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid)).text();
    return sid;
  }
  const call = async (sid: string, urn: string): Promise<string> =>
    (await mcp({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: 'amalit_get_node', arguments: { urn } } }, sid)).text();

  it('an MCP tool call that reads more URN text than the budget is refused with the same code; a call inside it is answered as before', async () => {
    const sid = await session();
    const inside = await call(sid, `hrn:node:acme.example:notes:${'a'.repeat(200)}`);
    expect(inside).not.toContain('too much URN text');
    const over = await call(sid, `hrn:node:acme.example:notes:${'a'.repeat(BUDGET + 10)}`);
    expect(over).toContain('too much URN text');
    expect(over).toContain('[query_too_complex] The request carries too much URN text.');
    expect(over).toContain('limit: urn-text');
    expect(over).not.toContain('a'.repeat(100)); // never quotes the URN back
  });

  // #9971 (#9440 Rico P2-5 remainder): `amalit_run_task` reads its `memory` hint through `parseUrnInput`; the budget's refusal is the
  // caller's, not a "no match" (runTools.ts: `if (e instanceof UrnTextBudgetError) throw e`).
  it('amalit_run_task: a memory hint over the budget is refused with the budget code, not read as "No memory matches"; one inside it is ranked as before', async () => {
    const user = await db.user.findFirstOrThrow({ where: { handle: 'u115-reader' } });
    const org = await db.organization.create({ data: { id: generateId(), name: 'Acme 9971', urn: `acme-${generateId().slice(-8).toLowerCase()}.example` } });
    const mine = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'Mine', urn: `${org.urn}:mine-9971`, class: 'personal', userId: user.id } });
    let passed = false;
    try {
      const sid = await session();
      const run = async (memory: string): Promise<string> =>
        (await mcp({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: 'amalit_run_task', arguments: { memory } } }, sid)).text();
      const over = await run(`hrn:mem:${org.urn}:${'a'.repeat(BUDGET + 10)}`);
      expect(over).toContain('too much URN text');
      expect(over).toContain('limit: urn-text');
      expect(over).not.toContain('a'.repeat(100));
      // #10042 F9: inside the budget, the hint names the created memory by its own URN, so the row shows the hint is READ (it
      // resolves to that memory), not only that no budget error came back.
      const inside = await run(`hrn:mem:${mine.urn}`);
      expect(inside).not.toContain('too much URN text');
      expect(inside).not.toContain('No memory matches');
      expect(inside).toContain('No runnable tasks in Mine.'); // the hint named this memory, which holds no task
      const none = await run(`hrn:mem:${org.urn}:nothing-like-it`);
      expect(none).not.toContain('too much URN text');
      expect(none).toContain('No memory matches');
      passed = true;
    } finally {
      // #10131 (#10111 seat F2): each delete runs whatever the other does, and a failed cleanup never replaces the assertion that failed first
      // (a throw in a `finally` wins over the error in flight); a cleanup that fails after a passing body is still the test's failure.
      const failed: unknown[] = [];
      for (const cleanup of [() => db.memory.delete({ where: { id: mine.id } }), () => db.organization.delete({ where: { id: org.id } })]) {
        try { await cleanup(); } catch (e) { failed.push(e); }
      }
      if (passed && failed.length > 0) throw failed[0];
    }
  });

  it('each MCP call has its own budget: a refused call does not refuse the next', async () => {
    const sid = await session();
    expect(await call(sid, `hrn:node:acme.example:notes:${'a'.repeat(BUDGET + 10)}`)).toContain('too much URN text');
    expect(await call(sid, 'hrn:node:acme.example:notes:small')).not.toContain('too much URN text');
  });

  // #250 item 7: one POST carrying a JSON-RPC batch is one request, so its calls draw on one budget; separate POSTs each have their own.
  it('two calls of 400 characters (about 2,000 charged each) in one batch share the 3,000 budget (the second is refused); as two POSTs both are answered', async () => {
    const sid = await session();
    const callOf = (n: number) => ({ jsonrpc: '2.0', id: rpc++, method: 'tools/call', params: { name: 'amalit_get_node', arguments: { urn: `hrn:node:acme.example:notes:${'a'.repeat(n)}` } } });
    const batch = await (await mcp([callOf(400), callOf(400)], sid)).text();
    expect(batch).toContain('too much URN text');
    expect(await (await mcp(callOf(400), sid)).text()).not.toContain('too much URN text');
    expect(await (await mcp(callOf(400), sid)).text()).not.toContain('too much URN text');
  });
});

describe('the memory-only server (#250 item 7)', () => {
  it('has no /mcp route, or opens withUrnTextBudget on it: a route added without the budget fails here', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../../memoryOnly/server.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    if (/['"`]\/mcp['"`]/.test(src)) expect(src).toContain('withUrnTextBudget');
  });
});

describe('where the refusal is registered and worded', () => {
  const err = new UrnTextBudgetError(1234);

  it('is a caller\'s refusal in the client-error register of both servers, silenced in Sentry like the other too-complex refusals', () => {
    for (const list of [CLIENT_ERROR_MAPPINGS, MEMORY_ONLY_CLIENT_ERROR_MAPPINGS]) {
      const entry = list.find((m) => m.matches(err));
      expect(entry).toBeDefined();
      expect(entry!.silenceInSentry).toBe(true);
      expect(entry!.extensionsFor(err)).toEqual({});
    }
  });

  it('answers an MCP tool that catches it itself with the code, the limit and the budget, quoting nothing', () => {
    const result = toolErrorResult(err, () => 'unused');
    expect(result.isError).toBe(true);
    const text = (result as { content: Array<{ text: string }> }).content[0]!.text;
    expect(text).toBe('[query_too_complex] The request carries too much URN text.\nlimit: urn-text\nmax: 1234');
  });
});
