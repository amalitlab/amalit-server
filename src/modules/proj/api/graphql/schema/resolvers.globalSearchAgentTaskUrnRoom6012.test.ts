/**
 * #6012 (cor:api:050:01, :050:03) — a task URN term must not spend the capped fetch on rows that cannot match. The served
 * URN is `<App urn>:<handle>`, so `alpha:` matches an App whose urn HOLDS `alpha:` (or ends in `alpha`, the direct arm),
 * never an App that merely holds `alpha`; and `_` matches only itself.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { taskSearchLimits } from '../../../../platform/lib/global-search/entities.js';

const Q = resolvers.Query as any;
const M = resolvers.Mutation as any;

let sfx: string;
let orgId: string;
let admin: { id: string };
let stranger: { id: string };

const userCtx = (u: { id: string }): Context => ({ workerCredential: null, db, userId: u.id, roles: ['READER'] });
const search = (u: { id: string }, query: string) =>
  Q.globalSearch({}, { query, entityTypes: ['agentTask'], fields: ['urn'], limit: 200 }, userCtx(u));
const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id);
const mkApp = (urn: string) => db.app.create({ data: { id: generateId(), organizationId: orgId, name: urn, urn } });
const mkTask = async (appRef: string) =>
  (await M.createAgentTask({}, { input: { appRef, title: 'unrelated' } }, userCtx(admin))) as { id: string };
/** More tasks than the per-entity cap (200), with ids that sort before every platform-minted one. */
const crowd = (appId: string) =>
  db.agentTask.createMany({
    data: Array.from({ length: 210 }, (_, i) => ({
      id: `00000000${String(i).padStart(4, '0')}${generateId()}`.slice(0, 32),
      appId,
      title: 'filler',
      ownerUserId: admin.id,
    })) as any,
  });

beforeEach(async () => {
  await cleanDb(db);
  sfx = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'r-org', urn: `r-org-${sfx}.com` } });
  orgId = org.id;
  const mkUser = (n: number, tag: string) =>
    db.user.create({ data: { id: generateId(), githubId: 96_012 + n, githubUsername: `${tag}6012-${sfx}`, roles: ['READER'] }, select: { id: true } });
  admin = await mkUser(1, 'admin');
  stranger = await mkUser(2, 'stranger');
  await db.orgMember.create({ data: { id: generateId(), organizationId: orgId, userId: admin.id, role: 'ADMIN' } });
});

describe('#6012: a trailing-colon URN term', () => {
  it('finds a task whose served URN holds it, past a capped crowd in an App that only holds the term without the colon', async () => {
    const other = await mkApp(`r${sfx}.com:alphabet`);
    await crowd(other.id);
    const app = await mkApp(`r${sfx}-alpha:tools`);
    const target = await mkTask(app.id);
    const r = await search(admin, 'alpha:');
    expect(ids(r)).toContain(target.id);
    expect(r.hits.every((h: any) => h.urn.includes('alpha:'))).toBe(true);
  });

  it('keeps both positions of the term: inside the App urn, and at its end', async () => {
    const inside = await mkTask((await mkApp(`r${sfx}-alpha:tools`)).id);
    const atEnd = await mkTask((await mkApp(`r${sfx}.com:alpha`)).id);
    await mkTask((await mkApp(`r${sfx}.com:alphabet`)).id);
    const found = ids(await search(admin, 'ALPHA:'));
    expect(found).toContain(inside.id);
    expect(found).toContain(atEnd.id);
    expect((await search(admin, 'ALPHA:')).hits.every((h: any) => h.urn.includes('alpha:'))).toBe(true);
  });

  it('gives a caller who cannot read the App no hit and nothing in total (cor:api:050:02)', async () => {
    await mkTask((await mkApp(`r${sfx}-alpha:tools`)).id);
    const r = await search(stranger, 'alpha:');
    expect(r.hits).toEqual([]);
    expect(r.total).toBe(0);
  });
});

describe('#6012: `_` in a URN term is literal, not a LIKE wildcard', () => {
  it('finds the task past a capped crowd in an App that matches only through the wildcard', async () => {
    const other = await mkApp(`r${sfx}.com:myXapp`);
    await crowd(other.id);
    const target = await mkTask((await mkApp(`r${sfx}.com:my_app`)).id);
    expect(ids(await search(admin, 'my_app'))).toContain(target.id);
  });

  it('does the same for the App part of a boundary term, which the direct fetch serves', async () => {
    await crowd((await mkApp(`r${sfx}.com:myXapp`)).id);
    const target = await mkTask((await mkApp(`r${sfx}.com:my_app`)).id);
    expect(ids(await search(admin, 'my_app:'))).toContain(target.id);
  });

  it('does the same for a term that would match a crowd\'s handles through the wildcard', async () => {
    // `a_` as a LIKE pattern matches every assigned handle (`AT…`); no served URN of those tasks holds `a_`.
    await crowd((await mkApp(`r${sfx}.com:other`)).id);
    const target = await mkTask((await mkApp(`r${sfx}.com:a_x`)).id);
    expect(ids(await search(admin, 'a_'))).toContain(target.id);
  });
});

describe('#6012: an App that can serve no task URN takes no capped slot', () => {
  // A stored App urn that is not the `<root>:<slug>` pair composes no task URN, so none of its tasks can match one.
  it('skips a legacy `::` App in the App-only fetch', async () => {
    await crowd((await mkApp(`r${sfx}-alpha::legacy`)).id);
    const target = await mkTask((await mkApp(`r${sfx}-alpha:tools`)).id);
    expect(ids(await search(admin, 'alpha:'))).toContain(target.id);
  });

  it('skips a legacy `::` App in the direct fetch', async () => {
    await crowd((await mkApp(`r${sfx}.com::legacy-my_app`)).id);
    const target = await mkTask((await mkApp(`r${sfx}.com:my_app`)).id);
    expect(ids(await search(admin, 'my_app:'))).toContain(target.id);
  });
});

// #6013 admits Apps direct-first under `admittedApps`: an App that can return nothing must not use one of those either.
describe('#6012: an App that can serve no task URN takes no admitted-App slot', () => {
  const admittedApps = taskSearchLimits.admittedApps;
  beforeEach(() => {
    taskSearchLimits.admittedApps = 1;
  });
  afterEach(() => {
    taskSearchLimits.admittedApps = admittedApps;
  });
  // Ids are minted in creation order, and admission walks Apps in id order: the legacy App is always judged first.

  it.each([
    ['a direct URN match, hiding an App-only hit', '.com::alpha', '-alpha:tools'],
    ['a direct URN match, hiding a direct hit', '.com::alpha', '.com:alpha'],
    ['an App-only match, hiding an App-only hit', '-alpha::legacy', '-alpha:tools'],
  ])('skips a legacy `::` App with %s', async (_case, legacy, served) => {
    await mkTask((await mkApp(`r${sfx}${legacy}`)).id);
    const target = await mkTask((await mkApp(`r${sfx}${served}`)).id);
    expect(ids(await search(admin, 'alpha:'))).toContain(target.id);
  });

  it('still admits that App for a title match, which needs no URN', async () => {
    const legacy = await mkApp(`r${sfx}.com::alpha`);
    const named = (await M.createAgentTask({}, { input: { appRef: legacy.id, title: 'the alpha: notes' } }, userCtx(admin))) as { id: string };
    const r = await Q.globalSearch({}, { query: 'alpha:', entityTypes: ['agentTask'], fields: ['name', 'urn'], limit: 200 }, userCtx(admin));
    expect(ids(r)).toEqual([named.id]);
  });
});
