/**
 * #6115 — the `hadron_get_nodes` wrong-type URN refusal is an MCP error result
 * (`isError: true`), the #1789 convention the malformed-ref branch got in #6107.
 *
 * Pins the RESULT SHAPE next to server.batchRefIndex5268.test.ts. Kept unchanged
 * (cor:api:140:01, cor:api:040:01, cor:api:040:03): no echo of the sent value; the
 * first wrong-type position, 0-based as sent, ending `(the ref at index N)`; a
 * wrong-type entry beats an earlier unqualified one; unreadable well-formed refs
 * stay quiet in the Unavailable list and are NOT an error result.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

let admin: { id: string };

function adminAuth(): AuthContext {
  return { userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'wte-org', urn: 'wte-org' } });
  admin = await db.user.create({ data: { githubId: 9961, githubUsername: 'wte-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'wtemem' }, { db, roles: ['ADMIN'], userId: admin.id } as Context);
});

const MEM_URN = 'wte-org::wtemem';
const nodeUrn = (loc: string) => `${MEM_URN}::${loc}`;
const wrongType = () => `hrn:mem:${MEM_URN}`;

function call(params: Record<string, unknown>) {
  return createTestableMcpServer(adminAuth()).callTool('hadron_get_nodes', params);
}
const textOf = (r: any): string => (r.content as Array<{ text: string }>).map((c) => c.text).join('');

describe('hadron_get_nodes — wrong-type refusal is an error result (#6115)', () => {
  it('sets isError: true, with the position text and no echo', async () => {
    const r: any = await call({ refs: [nodeUrn('one'), wrongType()] });
    expect(r.isError).toBe(true);
    const text = textOf(r);
    expect(text).toContain('Expected node URN');
    expect(text.trimEnd()).toMatch(/\(the ref at index 1\)$/);
    expect(text).not.toContain(MEM_URN);
  });

  it('a wrong-type entry still beats an earlier unqualified one, as an error result', async () => {
    const r: any = await call({ refs: ['relative-loc', wrongType()] });
    expect(r.isError).toBe(true);
    expect(textOf(r).trimEnd()).toMatch(/\(the ref at index 1\)$/);
  });

  it('well-formed unreadable refs stay quiet: no isError', async () => {
    const r: any = await call({ refs: [nodeUrn('missing')] });
    expect(r.isError).toBeFalsy();
  });
});
