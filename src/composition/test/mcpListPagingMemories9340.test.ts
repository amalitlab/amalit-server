/**
 * #9340 (S4b of #2213; cor:api:120:04): `amalit_list_memories` takes `limit` and `offset`, orders by the memory's unique URN in
 * code-unit order, and a cut list ends with the cut line. The total counts only the memories the caller may read.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

beforeEach(async () => { await cleanDb(db); });

const pad = (i: number) => String(i).padStart(3, '0');
const urnsOf = (text: string) => [...text.matchAll(/\*\*(?:ama|hrn):mem:[^*]*?:m(\d{3})\*\*/g)].map((m) => Number(m[1]));
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

async function fixture(owned: number) {
  const user = await db.user.create({ data: { handle: 'mem-pager', roles: ['READER'] } });
  const other = await db.user.create({ data: { handle: 'mem-other', roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn: 'pager9340.example', name: 'Pager' } });
  await db.orgMember.createMany({ data: [{ organizationId: org.id, userId: user.id, role: 'ADMIN' }, { organizationId: org.id, userId: other.id, role: 'READER' }] });
  // Created out of URN order on purpose: the page order is the URN's, not the insertion's.
  for (const i of Array.from({ length: owned }, (_, k) => owned - 1 - k)) {
    await db.memory.create({ data: { urn: `pager9340.example:m${pad(i)}`, name: `mine ${pad(i)}`, class: 'private', organizationId: org.id, userId: user.id } });
  }
  // Another person's private memories: never counted, never shown.
  for (let i = 0; i < 5; i++) await db.memory.create({ data: { urn: `pager9340.example:other${pad(i)}`, name: `theirs ${i}`, class: 'private', organizationId: org.id, userId: other.id } });
  const auth: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { srv: createTestableMcpServer(auth) };
}

describe('#9340 amalit_list_memories is paged', () => {
  it('shows 20 by default in URN order, with the cut line; the total counts only readable memories', async () => {
    const { srv } = await fixture(45);
    const text = await srv.callToolText('amalit_list_memories', {});
    expect(urnsOf(text)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(cutLine(text)).toEqual(['[cut] Showing entries 1-20 of 45 (limit 20); send offset: 20 for the next page.']);
    expect(text).not.toContain('other0');
    expect(text.trimEnd().endsWith('for the next page.')).toBe(true);
  }, 60_000);

  it('walking the offsets returns every memory once', async () => {
    const { srv } = await fixture(45);
    const seen: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await srv.callToolText('amalit_list_memories', { limit: 10, offset });
      seen.push(...urnsOf(text));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\]/); break; }
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 45 }, (_, i) => i));
  }, 60_000);

  it('limit above the cap is the cap and below 1 is 1, never refused; a page past the end says how many there are', async () => {
    const { srv } = await fixture(45);
    expect(urnsOf(await srv.callToolText('amalit_list_memories', { limit: 5000 }))).toHaveLength(45);
    expect(urnsOf(await srv.callToolText('amalit_list_memories', { limit: 0 }))).toEqual([0]);
    expect(await srv.callToolText('amalit_list_memories', { offset: 900 })).toContain('offset 900 is past the end of this list (45 memories)');
    expect(await srv.callToolText('amalit_list_memories', { offset: 2147483648 })).toContain('offset must be at most 2147483647');
  }, 60_000);

  it('a list that fits prints as it did: the old header, no cut line', async () => {
    const { srv } = await fixture(5);
    const text = await srv.callToolText('amalit_list_memories', {});
    expect(text).toContain('5 accessible memories:');
    expect(cutLine(text)).toEqual([]);
    expect(urnsOf(text)).toEqual([0, 1, 2, 3, 4]);
  }, 60_000);
});
