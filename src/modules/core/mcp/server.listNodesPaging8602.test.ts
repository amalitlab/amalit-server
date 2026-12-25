/**
 * #8602 (S4a of #2213; cor:api:120:04): `amalit_list_nodes` takes `limit` (default 20, at most 200) and `offset`, and a listing
 * that is cut ends with a line naming what was shown, the total and the next offset. The bound sits on the counted, depth-
 * filtered entry set (the rows the tool would render), never on a raw row cut that would part a node from its children.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

beforeEach(async () => { await cleanDb(db); });

const pad = (i: number) => String(i).padStart(3, '0');

async function fixture(childCount: number) {
  const user = await db.user.create({ data: { handle: 'list-pager', roles: ['READER'] } });
  const org = await db.organization.create({ data: { urn: 'paging8602.example', name: 'Paging test' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  const memory = await db.memory.create({ data: { urn: 'paging8602.example:tree', name: 'tree', class: 'private', organizationId: org.id, userId: user.id } });
  await db.node.create({ data: { memoryId: memory.id, loc: 'big', name: 'big' } });
  await db.node.createMany({ data: Array.from({ length: childCount }, (_, i) => ({ memoryId: memory.id, loc: `big:c${pad(i)}`, name: `child ${pad(i)}` })) });
  const auth: AuthContext = { workerCredential: null, userId: user.id, signInCredential: true, roles: ['READER'], clientId: `user:${user.id}` };
  return { memory, srv: createTestableMcpServer(auth) };
}

const childLocs = (text: string) => [...text.matchAll(/:big:c(\d{3})\b/g)].map((m) => Number(m[1]));
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));

describe('#8602 amalit_list_nodes is bounded and says when it cuts', () => {
  it('shows at most 20 entries by default with a cut line naming shown, total and the next offset', async () => {
    const { memory, srv } = await fixture(250);
    const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big' });
    expect(childLocs(text)).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(cutLine(text)).toEqual(['[cut] Showing entries 1-20 of 250 (limit 20); send offset: 20 for the next page.']);
    expect(text.trimEnd().endsWith('for the next page.')).toBe(true); // the cut line is the last line
  });

  it('pages through more than 200 children of one parent with no entry missing or repeated', async () => {
    const { memory, srv } = await fixture(250);
    const seen: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big', limit: 100, offset });
      seen.push(...childLocs(text));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\]/); break; }
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => i));
  });

  it('caps limit at 200 and raises a limit of 0 or less to 1', async () => {
    const { memory, srv } = await fixture(250);
    const args = { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big' };
    const big = await srv.callToolText('amalit_list_nodes', { ...args, limit: 5000 });
    expect(childLocs(big)).toHaveLength(200);
    expect(cutLine(big)[0]).toContain('of 250 (limit 200); send offset: 200');
    const one = await srv.callToolText('amalit_list_nodes', { ...args, limit: 0 });
    expect(childLocs(one)).toEqual([0]);
  });

  it('a listing under the limit has the old format: no cut line', async () => {
    const { memory, srv } = await fixture(5);
    const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big' });
    expect(childLocs(text)).toEqual([0, 1, 2, 3, 4]);
    expect(cutLine(text)).toEqual([]);
    expect(text.startsWith(`Tree: big\n`)).toBe(true);
  });

  it('the last page says it is the end, and a page past the end says how many entries there are', async () => {
    const { memory, srv } = await fixture(250);
    const args = { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big' };
    const last = await srv.callToolText('amalit_list_nodes', { ...args, limit: 20, offset: 240 });
    expect(childLocs(last)).toEqual(Array.from({ length: 10 }, (_, i) => 240 + i));
    expect(cutLine(last)).toEqual(['[end] Showing entries 241-250 of 250 (limit 20); no more entries.']);
    const past = await srv.callToolText('amalit_list_nodes', { ...args, offset: 900 });
    expect(childLocs(past)).toEqual([]);
    expect(past).toContain('offset 900 is past the end of this listing (250 entries)');
  });

  it('refuses an offset past the GraphQL Int bound, as amalit_find_nodes does', async () => {
    const { memory, srv } = await fixture(3);
    const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big', offset: 2147483648 });
    expect(text).toContain('offset must be at most 2147483647');
  });

  it('counts entries after the depth filter: a depth-2 listing pages over parents and their children together', async () => {
    const { memory, srv } = await fixture(0);
    for (let i = 0; i < 30; i++) await db.node.createMany({ data: [{ memoryId: memory.id, loc: `big:p${pad(i)}`, name: `p${pad(i)}` }, { memoryId: memory.id, loc: `big:p${pad(i)}:leaf`, name: `leaf ${pad(i)}` }] });
    const args = { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big', depth: 2 };
    const first = await srv.callToolText('amalit_list_nodes', { ...args, limit: 10 });
    expect(cutLine(first)[0]).toBe('[cut] Showing entries 1-10 of 60 (limit 10); send offset: 10 for the next page.');
    expect(first).toContain('p000:leaf'); // a parent is not parted from its child inside a page
    expect(first).toContain('(1 children)');
  });

  it('keeps a non-runnable ancestor of a runnable node real (not "missing") while the runnable filter and the page apply', async () => {
    const { memory, srv } = await fixture(0);
    await db.node.create({ data: { memoryId: memory.id, loc: 'big:group', name: 'group', isRunnable: null } });
    await db.node.create({ data: { memoryId: memory.id, loc: 'big:group:task', name: 'the task', isRunnable: true } });
    const text = await srv.callToolText('amalit_list_nodes', { memoryUrn: `hrn:mem:${memory.urn}`, parentRel: 'big', depth: 2, isRunnable: true, limit: 5 });
    expect(text).toContain('big:group — group');
    expect(text).not.toContain('missing');
    expect(text).toContain('the task');
  });
});
