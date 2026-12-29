/**
 * #9340 (S4b of #2213; cor:api:120:04): `amalit_agent_tasks` without a phrase and `amalit_agent_processes` take `limit` and
 * `offset` and say when they cut. With a phrase the ranked search keeps its own cap (default 3, at most 10, 11 refused) and a
 * phrase with an offset is bad input. The total counts only the entries the caller may read.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { createTestableMcpServer } from '../mcp/server.js';

const pad = (i: number) => String(i).padStart(3, '0');
const cutLine = (text: string) => text.split('\n').filter((l) => l.startsWith('[cut]') || l.startsWith('[end]'));
const locsOf = (text: string, prefix: string) => [...text.matchAll(new RegExp(`:${prefix}:t(\\d{3})\\b`, 'g'))].map((m) => Number(m[1]));
const TASKS = 45;

let admin: string;
let agentId: string;

const call = (tool: string, params: Record<string, unknown>) =>
  createTestableMcpServer({ workerCredential: null, userId: admin, roles: ['READER'], clientId: `user:${admin}` }).callToolText(tool, params);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Agents', urn: 'agents9340.example' } });
  admin = (await db.user.create({ data: { handle: 'agents-pager', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'a system', urn: `${org.urn}:a-system` } });
  const agent = await db.agent.create({ data: { organizationId: org.id, name: 'a', urn: `${org.urn}:a`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
  agentId = agent.id;
  // Created in reverse order: the page order is the loc's, not the insertion's.
  for (let i = TASKS - 1; i >= 0; i--) {
    await db.node.create({ data: { memoryId: mem.id, loc: `tasks:t${pad(i)}`, name: `task ${pad(i)}`, content: 'x', abstract: `abstract ${pad(i)}`, isRunnable: true } });
  }
  const procIndex = await db.node.create({ data: { memoryId: mem.id, loc: 'processes', name: 'processes' } });
  for (let i = TASKS - 1; i >= 0; i--) {
    const p = await db.node.create({ data: { memoryId: mem.id, loc: `processes:t${pad(i)}`, name: `process ${pad(i)}`, role: 'process' } });
    await db.edge.create({ data: { memoryId: mem.id, sourceId: p.id, targetId: procIndex.id, name: `when ${i}`, loc: `e${i}` } });
  }
  await db.agent.update({ where: { id: agent.id }, data: { processesIndexRef: procIndex.id } });
});

describe('#9340 amalit_agent_tasks without a phrase is paged', () => {
  it('shows 20 by default in loc order with the cut line; a walk shows every task once', async () => {
    const first = await call('amalit_agent_tasks', { agentRef: agentId });
    expect(locsOf(first, 'tasks')).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(first).toContain(`${TASKS} task(s) for Agent`);
    expect(cutLine(first)).toEqual([`[cut] Showing entries 1-20 of ${TASKS} (limit 20); send offset: 20 for the next page.`]);
    const seen: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await call('amalit_agent_tasks', { agentRef: agentId, limit: 10, offset });
      seen.push(...locsOf(text, 'tasks'));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\]/); break; }
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: TASKS }, (_, i) => i));
  }, 120_000);

  it('limit above the cap is served as the cap, below 1 as 1; past the end says how many; past the Int bound is refused', async () => {
    expect(locsOf(await call('amalit_agent_tasks', { agentRef: agentId, limit: 5000 }), 'tasks')).toHaveLength(TASKS);
    expect(locsOf(await call('amalit_agent_tasks', { agentRef: agentId, limit: 0 }), 'tasks')).toEqual([0]);
    expect(await call('amalit_agent_tasks', { agentRef: agentId, offset: 900 })).toContain(`offset 900 is past the end of this list (${TASKS} tasks)`);
    expect(await call('amalit_agent_tasks', { agentRef: agentId, offset: 2147483648 })).toContain('offset must be at most 2147483647');
  }, 120_000);

  it('with a phrase the ranked search keeps its cap (11 refused as before) and a phrase with an offset is bad input', async () => {
    expect(await call('amalit_agent_tasks', { agentRef: agentId, phrase: 'abstract', limit: 11 })).toContain('limit must be an integer from 1 to 10');
    const withOffset = await call('amalit_agent_tasks', { agentRef: agentId, phrase: 'abstract', offset: 5 });
    // Refused as the 11 above is: the same plain message (the tool prints no code for a GraphQL BAD_USER_INPUT), no list.
    expect(withOffset).toContain('offset cannot be combined with a phrase');
    expect(withOffset).not.toContain('task(s) for Agent');
  }, 120_000);
});

describe('#9340 amalit_agent_processes is paged', () => {
  it('shows 20 by default with the cut line; a walk shows every process once', async () => {
    const first = await call('amalit_agent_processes', { agentRef: agentId });
    expect(locsOf(first, 'processes')).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(first).toContain(`${TASKS} process(es) for Agent`);
    expect(cutLine(first)).toEqual([`[cut] Showing entries 1-20 of ${TASKS} (limit 20); send offset: 20 for the next page.`]);
    const seen: number[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await call('amalit_agent_processes', { agentRef: agentId, limit: 16, offset });
      seen.push(...locsOf(text, 'processes'));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) break;
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: TASKS }, (_, i) => i));
    expect(await call('amalit_agent_processes', { agentRef: agentId, offset: 900 })).toContain(`offset 900 is past the end of this list (${TASKS} processes)`);
  }, 120_000);
});

describe('#9340 amalit_agent_ticker_subscription_list is paged', () => {
  const names = (text: string) => text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));

  it('shows 20 by default in normalized-name order with the cut line; a walk shows every name once; a stranger is refused as before', async () => {
    // Created out of order on purpose.
    for (let i = TASKS - 1; i >= 0; i--) await db.agentTickerSubscription.create({ data: { agentId, name: `Tick-${pad(i)}`, normalizedName: `tick-${pad(i)}` } });
    const first = await call('amalit_agent_ticker_subscription_list', { agentRef: agentId });
    expect(names(first)).toEqual(Array.from({ length: 20 }, (_, i) => `Tick-${pad(i)}`));
    expect(cutLine(first)).toEqual([`[cut] Showing entries 1-20 of ${TASKS} (limit 20); send offset: 20 for the next page.`]);
    const seen: string[] = [];
    let offset = 0;
    for (let guard = 0; guard < 20; guard++) {
      const text = await call('amalit_agent_ticker_subscription_list', { agentRef: agentId, limit: 25, offset });
      seen.push(...names(text));
      const next = /send offset: (\d+) for the next page/.exec(text);
      if (!next) { expect(cutLine(text)[0]).toMatch(/^\[end\]/); break; }
      offset = Number(next[1]);
    }
    expect(seen).toEqual(Array.from({ length: TASKS }, (_, i) => `Tick-${pad(i)}`));
    expect(await call('amalit_agent_ticker_subscription_list', { agentRef: agentId, offset: 900 })).toContain(`offset 900 is past the end of this list (${TASKS} ticker subscriptions)`);
    expect(names(await call('amalit_agent_ticker_subscription_list', { agentRef: agentId, limit: 0 }))).toEqual(['Tick-000']);
    const stranger = (await db.user.create({ data: { handle: 'agents-stranger', roles: ['READER'] } })).id;
    // The access refusal is the tool's own, unchanged by paging: code and text, and no count of what it hides.
    const refused = await createTestableMcpServer({ workerCredential: null, userId: stranger, roles: ['READER'], clientId: `user:${stranger}` })
      .callToolText('amalit_agent_ticker_subscription_list', { agentRef: agentId }).then((t) => t, (e: Error) => e.message);
    expect(refused).toContain('AGENT_NOT_FOUND');
    expect(refused).not.toContain('Tick-');
    expect(refused).not.toContain('[cut]');
  }, 120_000);

  it('a list that fits prints as it did: names only, no cut line', async () => {
    for (let i = 0; i < 3; i++) await db.agentTickerSubscription.create({ data: { agentId, name: `T${i}`, normalizedName: `t${i}` } });
    expect(await call('amalit_agent_ticker_subscription_list', { agentRef: agentId })).toBe('- T0\n- T1\n- T2');
  }, 120_000);
});
