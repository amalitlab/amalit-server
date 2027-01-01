/**
 * #6385 (cor:api:050:01, :02, :03) — a task title or handle term is a literal substring: `_`, `%` and `\` match
 * themselves. Look-alike titles (more than the 200-candidate cap, created first) must not hide the true task, and a `\`
 * before `:` must not fail the request.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

let sfx: string;
let orgId: string;
let admin: { id: string };
let appId: string;

const userCtx = (u: { id: string }): Context => ({ workerCredential: null, db, userId: u.id, roles: ['READER'] });
const search = (query: string, fields: string[] = ['name']) =>
  Q.globalSearch({}, { query, entityTypes: ['agentTask'], fields, limit: 200 }, userCtx(admin));
const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id);
/** More tasks than the per-entity cap (200), with ids that sort before every platform-minted one. */
const crowd = (title: (i: number) => string) =>
  db.agentTask.createMany({
    data: Array.from({ length: 230 }, (_, i) => ({
      id: `00000000${String(i).padStart(4, '0')}${generateId()}`.slice(0, 32),
      appId,
      title: title(i),
      ownerUserId: admin.id,
    })) as any,
  });
const mkTask = async (title: string) =>
  (await M.createAgentTask({}, { input: { appRef: appId, title } }, userCtx(admin))) as { id: string };

beforeEach(async () => {
  await cleanDb(db);
  sfx = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'l-org', urn: `l-org-${sfx}.com` } });
  orgId = org.id;
  admin = await db.user.create({ data: { id: generateId(), githubId: 96_385, githubUsername: `admin6385-${sfx}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'a', urn: `l${sfx}.com:app` } })).id;
});

describe('#6385: a task title term matches literally past a capped crowd', () => {
  it('`_`: my_app finds "my_app thing"', async () => {
    await crowd((i) => `myXapp ${i}`);
    const t = await mkTask('my_app thing');
    const r = await search('my_app');
    expect(ids(r)).toEqual([t.id]);
    expect(r.total).toBe(1);
  });

  it('`%`: 100% finds the title with a literal 100%', async () => {
    await crowd((i) => `about 100x ${i}`);
    const t = await mkTask('100% done');
    expect(ids(await search('100%'))).toEqual([t.id]);
  });

  it('`\\`: a term with a backslash matches it literally', async () => {
    await crowd((i) => `ab ${i}`);
    const t = await mkTask('a\\b path');
    expect(ids(await search('a\\b'))).toEqual([t.id]);
  });
});

describe('#6385: the handle and URN predicates', () => {
  it('a `\\` before `:` in a task URN term fails nothing and matches nothing', async () => {
    await mkTask('x');
    expect((await search('com\\:at', ['urn'])).hits).toEqual([]);
    expect((await search('app\\:', ['urn'])).hits).toEqual([]);
  });

  it('the exact-handle fetch takes the term literally: `AT_` is not sent as a pattern', async () => {
    // Handles are `AT<number>`, never holding `_`: a title that does admits the App, so the exact-handle fetch runs.
    await mkTask('AT_1 in a title');
    const spy = vi.spyOn(db.agentTask, 'findMany');
    try {
      await search('AT_1');
      // The `handle: { equals, mode }` predicates the exact-handle fetch sent, found structurally anywhere in a `where`.
      const equalsOnHandle: Array<{ equals: string; mode?: string }> = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (node === null || typeof node !== 'object') return;
        for (const [key, value] of Object.entries(node)) {
          if (key === 'handle' && value && typeof value === 'object' && 'equals' in value) equalsOnHandle.push(value as { equals: string; mode?: string });
          else walk(value);
        }
      };
      for (const [args] of spy.mock.calls) walk(args?.where);
      expect(equalsOnHandle).toEqual([{ equals: 'AT\\_1', mode: 'insensitive' }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a task is still found by its handle in any case and by a partial handle', async () => {
    const t = await mkTask('plain');
    const row = await db.agentTask.findUniqueOrThrow({ where: { id: t.id }, select: { handle: true } });
    for (const q of [row.handle!, row.handle!.toLowerCase(), row.handle!.slice(0, 4)]) {
      expect(ids(await search(q)), q).toContain(t.id);
    }
  });
});
