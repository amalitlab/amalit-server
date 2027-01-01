/**
 * #9340 (S4b of #2213; cor:api:120:04): `amalit_list_scopes` already takes `limit` and `offset` and now says when it cuts: the
 * `[cut]` line with the next offset, the `[end]` line on the last page, a page past the end says how many there are, a limit
 * below 1 is served as 1 (no count-only call), and the total counts only the scopes the caller may read.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

beforeEach(async () => { await cleanDb(db); });

const pad = (i: number) => String(i).padStart(3, '0');
const namesOf = (text: string) => [...text.matchAll(/\*\*sc(\d{3})\*\*/g)].map((m) => Number(m[1]));
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

async function fixture(readable: number) {
  const user = await db.user.create({ data: { handle: 'scope-pager', roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn: 'scpager9340.example', name: 'Pager' } });
  const away = await db.organization.create({ data: { urn: 'scaway9340.example', name: 'Away' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  for (let i = 0; i < readable; i++) await db.scope.create({ data: { name: `sc${pad(i)}`, organizationId: org.id } });
  // Another organization's scopes: never counted, never shown.
  for (let i = 0; i < 4; i++) await db.scope.create({ data: { name: `sc9${pad(i)}`, organizationId: away.id } });
  const auth: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { srv: createTestableMcpServer(auth), org };
}

describe('#9340 amalit_list_scopes says when it cuts', () => {
  it('a cut page ends with the cut line; the total counts only readable scopes; a walk shows every scope once', async () => {
    const { srv, org } = await fixture(45);
    const args = { ownerType: 'ORGANIZATION', ownerRef: org.id };
    const first = await srv.callToolText('amalit_list_scopes', args);
    expect(namesOf(first)).toHaveLength(20);
    expect(first).toContain('45 scope(s)');
    expect(cutLine(first)).toEqual(['[cut] Showing entries 1-20 of 45 (limit 20); send offset: 20 for the next page.']);
    expect(first.trimEnd().endsWith('for the next page.')).toBe(true);
    const seen: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await srv.callToolText('amalit_list_scopes', { ...args, limit: 10, offset });
      seen.push(...namesOf(text));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\] Showing entries 41-45 of 45/); break; }
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 45 }, (_, i) => i));
  }, 120_000);

  it('a list that fits has no cut line; a limit of 0 or below is served as 1; a page past the end says how many there are', async () => {
    const { srv, org } = await fixture(5);
    const args = { ownerType: 'ORGANIZATION', ownerRef: org.id };
    const fits = await srv.callToolText('amalit_list_scopes', args);
    expect(cutLine(fits)).toEqual([]);
    expect(namesOf(fits)).toEqual([0, 1, 2, 3, 4]);
    expect(namesOf(await srv.callToolText('amalit_list_scopes', { ...args, limit: 0 }))).toEqual([0]);
    expect(await srv.callToolText('amalit_list_scopes', { ...args, offset: 900 })).toContain('offset 900 is past the end of this list (5 scopes)');
    expect(await srv.callToolText('amalit_list_scopes', { ...args, offset: 2147483648 })).toContain('offset must be at most 2147483647');
  }, 120_000);
});
