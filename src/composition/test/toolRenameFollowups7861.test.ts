/**
 * #7861 (follow-ups of #4534 step 4, items 1-4): the former-name call is counted, a refusal names what the caller sent,
 * a listing answer without tools is a loud error, and the every-renamed-tool comparison names the tools that reach the gate.
 * Item 5 (the rename script) is pinned in scripts/rename/renameMcpTools7861.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { redirectLogOutput } from '../../shared/lib/log/index.js';
import { FORMER_TOOL_NAMES, LIST_FORMER_TOOL_NAMES, listedAnswer } from '../../shared/mcp/renamedToolNames.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { createMcpServerInstance } from '../mcp/server.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let user: { id: string };
beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId().slice(-8);
  user = await db.user.create({ data: { id: generateId(), handle: `t7861-${suffix}`, email: `t7861-${suffix}@example.com`, roles: ['READER'] } });
});
afterEach(() => { vi.unstubAllEnvs(); });

const auth = (): AuthContext => ({ userId: user.id, roles: ['READER'], clientId: `user:${user.id}` }) as AuthContext;
async function withClient<T>(run: (client: Client) => Promise<T>, as: AuthContext = auth()): Promise<T> {
  const instance = createMcpServerInstance(as as never, () => undefined, null);
  const client = new Client({ name: 't7861', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await instance.connect(remote);
  await client.connect(local);
  try { return await run(client); } finally { await client.close(); await instance.close(); }
}
async function answer(client: Client, name: string, args: Record<string, unknown> = {}) {
  try {
    const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError === true, text: result.content.map((c) => c.text).join('\n') };
  } catch (e) {
    return { isError: true, code: (e as { code?: number }).code, text: (e as Error).message };
  }
}

describe('item 1: a call by a former name is counted, by the name the caller sent', () => {
  it('writes one mcp.former_tool_name line per former-name call, none for a current name, and nothing a caller chose beyond the table', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const undo = redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info');
    try {
      await withClient(async (c) => {
        await answer(c, 'amalit_whoami');
        await answer(c, 'hadron_whoami');
        await answer(c, 'hadron_whoami');
        await answer(c, 'hadron_not_a_tool_ever'); // not in the table: not a former name, not counted
      });
    } finally { undo(); }
    const counted = lines.filter((l) => l.event === 'mcp.former_tool_name');
    expect(counted.map((l) => l.tool)).toEqual(['hadron_whoami', 'hadron_whoami']);
  });

  // #8355 (QZO = app, Holger 2026-12-24): the line may carry the App id, never a user id, a key id or key material, and no client
  // name. The whole object is compared, so a field added to the line fails it.
  const LOG_ENVELOPE = new Set(['level', 'time', 'pid', 'hostname', 'msg', 'name', 'v', 'service', 'release']); // the logger's own base fields
  async function formerNameLines(as: AuthContext): Promise<Array<Record<string, unknown>>> {
    const lines: Array<Record<string, unknown>> = [];
    const undo = redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info');
    try {
      await withClient(async (c) => { await answer(c, 'hadron_whoami'); }, as);
    } finally { undo(); }
    return lines.filter((l) => l.event === 'mcp.former_tool_name').map((l) => Object.fromEntries(Object.entries(l).filter(([k]) => !LOG_ENVELOPE.has(k))));
  }

  it('carries the App id for an App credential, and no user id, key id or key material (#8355)', async () => {
    const org = await db.organization.create({ data: { id: generateId(), name: 'o8355', urn: `o8355-${generateId().slice(-8)}.com` } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'a8355', urn: `${org.urn}:a8355` } });
    const key = await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: `h-${generateId()}`, keyPreview: 'k8355' } });
    const as = { userId: user.id, roles: ['READER'], clientId: `app:${app.id}`, appId: app.id, appKeyId: key.id } as AuthContext;
    const lines = await formerNameLines(as);
    expect(lines).toEqual([{ event: 'mcp.former_tool_name', tool: 'hadron_whoami', appId: app.id }]);
    const text = JSON.stringify(lines);
    for (const secret of [user.id, key.id, key.keyHash, as.clientId]) expect(text).not.toContain(secret);
  });

  it('carries appId: null for a user principal with no App selected (#8355)', async () => {
    expect(await formerNameLines(auth())).toEqual([{ event: 'mcp.former_tool_name', tool: 'hadron_whoami', appId: null }]);
  });
});

describe('item 2: the not-found refusal names what the caller sent, with one error code', () => {
  it('a tool this deployment does not serve (signing off) is refused under the sent name, same code', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'false');
    await withClient(async (c) => {
      for (const sent of ['amalit_create_grant', 'hadron_create_grant']) {
        const got = await answer(c, sent, { session: 'x' });
        expect([got.code, got.text], sent).toEqual([-32602, expect.stringContaining(`Tool ${sent} not found`)]);
      }
    });
  });
});

describe('item 3: a tools/list answer without tools is a loud error', () => {
  it('listedAnswer returns the answer with the listing applied, and throws a named error on a missing or non-array tools', () => {
    expect(LIST_FORMER_TOOL_NAMES, 'these expectations are for a listing of current names only').toBe(false);
    expect(listedAnswer({ tools: [{ name: 'amalit_get_node' }], nextCursor: 'c' })).toEqual({ tools: [{ name: 'amalit_get_node' }], nextCursor: 'c' });
    for (const bad of [{}, { tools: null }, { tools: 'x' }, null, undefined]) {
      expect(() => listedAnswer(bad), JSON.stringify(bad)).toThrow(/tools\/list handler returned no tools array/);
    }
  });
});

describe('item 4: the tools that reach the gate are named, not counted', () => {
  /**
   * Called with a `session` that is not the caller's and nothing else, these are the tools that answer `[session_not_bound]`;
   * every other tool stops at the SDK's own argument check first (a required argument is missing) or does not read the
   * session. A tool added later that reaches the gate, or one that stops reaching it, changes this list on purpose.
   */
  const REACH_THE_GATE = ['amalit_get_instructions', 'amalit_get_question', 'amalit_list_question_logs', 'amalit_list_questions', 'amalit_run_task'];

  it('exactly these tools reach the session gate, under both names', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    const binds = new Set(['amalit_start_session', 'amalit_end_session']);
    await withClient(async (c) => {
      const gated: string[] = [];
      for (const t of (await c.listTools()).tools) {
        if (binds.has(t.name)) continue;
        const a = await answer(c, t.name, { session: 'not-mine' });
        if (!a.text.startsWith('[session_not_bound]')) continue;
        gated.push(t.name);
        const old = t.name.replace(/^amalit_/, 'hadron_');
        if (FORMER_TOOL_NAMES.includes(old)) expect((await answer(c, old, { session: 'not-mine' })).text.startsWith('[session_not_bound]'), old).toBe(true);
      }
      expect(gated.sort()).toEqual(REACH_THE_GATE);
    });
  });
});
