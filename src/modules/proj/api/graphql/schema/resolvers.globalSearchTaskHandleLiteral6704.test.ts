/**
 * #6704 site 3 (follow-up to #6385 / #6691) — `taskUrnPreds` escapes the handle head: `searchStartsWith('handle', literal(handleHead))`.
 * A handle is `AT<number>`, so a crowd of look-alikes cannot be built from real handles (a `_` never occurs in one); the pin
 * is on the predicate itself (cor:api:050:01: a term is a literal substring): the query `<app urn>:AT_1` must reach the
 * database as `handle startsWith 'AT\_1'`, never as the raw `AT_1` that would also match `ATX1`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { globalSearch } from '../../../../platform/lib/global-search/index.js';
import type { SearchPrincipal } from '../../../../platform/lib/global-search/types.js';

let appUrn: string;
let principal: SearchPrincipal;

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'o', urn: `org-6704-${suffix}.com` } });
  const user = await db.user.create({ data: { id: generateId(), githubId: 6_704_000 + Math.floor(Math.random() * 900), githubUsername: `u6704-${suffix}`, roles: ['READER'] }, select: { id: true } });
  appUrn = `${org.urn}:portal`;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Portal', urn: appUrn } });
  await db.agentTask.create({ data: { id: generateId(), appId: app.id, title: 'a task', createdBy: user.id, ownerUserId: user.id } as never });
  principal = {
    viewerUserId: user.id,
    isPlatformAdmin: false,
    accessibleMemoryIds: [],
    orgIds: [],
    viewerOrgIds: [],
    taskReadGate: async () => true,
  };
});
afterEach(() => vi.restoreAllMocks());

/** Every `handle: { startsWith }` value in the where of every agentTask.findMany the search issued. */
async function handleStartsWith(query: string): Promise<string[]> {
  const spy = vi.spyOn(db.agentTask, 'findMany');
  await globalSearch(db, { query, fields: ['urn'], entityTypes: ['agentTask'], limit: 50 }, principal);
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'handle' && value && typeof value === 'object' && 'startsWith' in value) found.push((value as { startsWith: string }).startsWith);
      else walk(value);
    }
  };
  for (const [args] of spy.mock.calls) walk(args?.where);
  return [...new Set(found)];
}

describe('#6704: the task-handle head reaches the database escaped', () => {
  it('`_`: `<app urn>:AT_1` sends the startsWith `AT\\_1`, never the raw `AT_1`', async () => {
    expect(await handleStartsWith(`${appUrn}:AT_1`)).toEqual(['AT\\_1']);
  });

  it('`%`: `<app urn>:AT%1` sends `AT\\%1`', async () => {
    expect(await handleStartsWith(`${appUrn}:AT%1`)).toEqual(['AT\\%1']);
  });
});
