/**
 * #6390 — `questions(search:)`: a case-insensitive, literal substring match on the code and title the list
 * returns for each question. It is one more filter on the evaluated view (cor:dmo:140:09): it combines with every
 * other argument, is applied before paging (so `total` counts matches), and filters AFTER the bounded candidate
 * fetch, so the 5000 cap and its refusal are unchanged (gate, binding 1). It matches `code` and `title` as the
 * Question type resolves them (`shown?.title ?? row.name`), so an amended title matches and the old one does not
 * (gate, binding 2).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError, buildSchema } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import * as questionsModule from './resolvers.questions.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

let admin: { id: string };
let writer: { id: string };
let holger: { id: string };
let reader: { id: string };
let app: { id: string };
let logA: { row: { id: string } };
let logB: { row: { id: string } };

const as = (userId = admin.id): Context => ({ workerCredential: null, db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const D = (resolvers as unknown as { Question: Record<string, (v: any, a: unknown, ctx: Context) => any> }).Question;

/** The typed refusal's code; an error that is not a GraphQLError is rethrown, never read as a code. */
const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions.code);
    throw e;
  }
};
const simple = (title: string, extra: Record<string, unknown> = {}) => ({
  title, yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra,
});
const ask = async (title: string, extra: Record<string, unknown> = {}, logRef = logA.row.id, userId = writer.id): Promise<string> =>
  (await M.askQuestion(null, { logRef, input: simple(title, extra) }, as(userId))).row.id;
const ids = (page: { items: Array<{ row: { id: string } }> }) => page.items.map((v) => v.row.id);
const idSet = (page: { items: Array<{ row: { id: string } }> }) => ids(page).sort();
const list = (args: Record<string, unknown>, userId = reader.id) => Q.questions(null, { appRef: app.id, ...args }, as(userId));
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Search Org', urn: 'search6390.example' } });
  admin = await db.user.create({ data: { githubId: 639001, githubUsername: 'qs-admin', handle: 'qs-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 639002, githubUsername: 'qs-writer', handle: 'qs-writer', roles: [] } });
  holger = await db.user.create({ data: { githubId: 639003, githubUsername: 'qs-holger', handle: 'qs-holger', roles: [] } });
  reader = await db.user.create({ data: { githubId: 639004, githubUsername: 'qs-reader', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: holger.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: reader.id, role: 'READER' },
  ] });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'search6390.example:team' } });
  const memA = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-a' }, as());
  const memB = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-b' }, as());
  logA = await M.createQuestionLog(null, { memoryRef: memA.id, loc: 'questions', defaultDeciders: [holger.id, admin.id] }, as());
  logB = await M.createQuestionLog(null, { memoryRef: memB.id, loc: 'questions', defaultDeciders: [admin.id] }, as());
  // A: the App's team space, every member reads it. B: an app-class memory owned by admin alone (the reader cannot read it).
  await db.memory.update({ where: { id: memA.id }, data: { appId: app.id, class: 'app', visibility: null } });
  await db.memory.update({ where: { id: memB.id }, data: { appId: app.id, class: 'app', visibility: null, organizationId: null, ownerUserId: admin.id } });
  await db.appMember.createMany({ data: [admin, writer, holger, reader].map((u, i) => ({ appId: app.id, userId: u.id, role: i === 0 ? 'owner' : 'member' })) });
});

describe('#6390 the SDL', () => {
  it('questions takes search: String', () => {
    const field = buildSchema(typeDefs).getQueryType()!.getFields().questions;
    expect(String(field.args.find((a) => a.name === 'search')?.type)).toBe('String');
  });
});

describe('#6390 acceptance 1: a term matches code or title, across every page', () => {
  it('a code ("QC", any case) returns exactly that question; a title part returns exactly those questions', async () => {
    const qs = [];
    for (const t of ['Ship the codec?', 'Rename the bucket?', 'Ship the CODEC docs?', 'Drop the cache?', 'Pin the codec version?']) qs.push(await ask(t));
    const codes = await Promise.all(qs.map(async (id) => D.code(await Q.question(null, { ref: id }, as(reader.id)), {}, as(reader.id))));
    expect(codes[2]).toMatch(/C$/);
    // The third question's code, matched as typed and in lower case; no title contains it.
    const third = codes[2] as string;
    expect(idSet(await list({ search: third }))).toEqual([qs[2]]);
    expect(idSet(await list({ search: third.toLowerCase() }))).toEqual([qs[2]]);
    // A title part, case-insensitive, matched before paging: page 1 + page 2 hold the three, total counts them.
    const all = await list({ search: 'codec' });
    expect(all.total).toBe(3);
    expect(idSet(all)).toEqual([qs[0], qs[2], qs[4]].sort());
    const p1 = await list({ search: 'Codec', limit: 2, offset: 0 });
    const p2 = await list({ search: 'Codec', limit: 2, offset: 2 });
    expect(p1.total).toBe(3);
    expect(p2.total).toBe(3);
    expect(p1.items).toHaveLength(2);
    expect(p2.items).toHaveLength(1);
    expect([...ids(p1), ...ids(p2)]).toEqual(ids(all));
    for (const sort of ['ASKED_AT_DESC', 'ASKED_AT_ASC', 'CODE'] as const) {
      const sorted = await list({ search: 'codec', sort });
      expect([...ids(await list({ search: 'codec', sort, limit: 2 })), ...ids(await list({ search: 'codec', sort, limit: 2, offset: 2 }))]).toEqual(ids(sorted));
    }
    // Acceptance 3: an offset past the last match is an empty page with the same total.
    const past = await list({ search: 'codec', offset: 3 });
    expect(past.items).toEqual([]);
    expect(past.total).toBe(3);
    expect(await list({ search: 'no such words' })).toEqual({ items: [], total: 0, assignedToOthers: 0 });
  });

  it('a proper part of a code matches: not only the whole code', async () => {
    const zx = await M.createQuestionLog(null, { memoryRef: (await rowOf(logA.row.id)).memoryId, loc: 'zx-questions', prefix: 'ZX', defaultDeciders: [holger.id] }, as());
    const first = await ask('Ship the codec?', {}, zx.row.id);
    const second = await ask('Rename the bucket?', {}, zx.row.id);
    const code = D.code(await Q.question(null, { ref: second }, as(reader.id)), {}, as(reader.id)) as string;
    expect(code).toBe('ZXB');
    expect(idSet(await list({ search: 'xb' }))).toEqual([second]);
    expect(idSet(await list({ search: 'zx' }))).toEqual([first, second].sort());
  });

  it('works on a logRef list and an awaitingMe list too', async () => {
    const a = await ask('Ship the codec?');
    await ask('Rename the bucket?');
    expect(ids(await Q.questions(null, { logRef: logA.row.id, search: 'codec' }, as(reader.id)))).toEqual([a]);
    expect(ids(await Q.questions(null, { awaitingMe: true, search: 'codec' }, as(holger.id)))).toEqual([a]);
  });
});

describe('#6390 acceptance 2: search ANDs with the other filters', () => {
  it('state, priority and assigneeRef keep only questions matching both', async () => {
    const high = await ask('Ship the codec?', { priority: 'HIGH' });
    const low = await ask('Ship the codec docs?', { priority: 'LOW' });
    const assigned = await ask('Pin the codec version?', { assignee: holger.id });
    const otherHigh = await ask('Drop the cache?', { priority: 'HIGH' });
    await M.answerQuestion(null, { ref: low, input: { optionKey: 'yes' }, expectedRevision: (await rowOf(low)).revSeq }, as(holger.id));
    expect(idSet(await list({ search: 'codec', priority: ['HIGH'] }))).toEqual([high]);
    expect(idSet(await list({ search: 'codec', state: ['OPEN'] }))).toEqual([high, assigned].sort());
    expect(idSet(await list({ search: 'codec', state: ['OPEN'] }))).not.toContain(otherHigh);
    expect(idSet(await list({ search: 'codec', answered: true }))).toEqual([low]);
    // Two codec questions with different explicit assignees, and a cache question with the same assignee: each filter
    // must remove one, so a search or an assigneeRef that were ignored would both show.
    const toAdmin = await ask('Ship the codec to admin?', { assignee: admin.id });
    const cacheHolger = await ask('Drop the cache for holger?', { assignee: holger.id });
    const both = await list({ search: 'codec', assigneeRef: holger.id });
    expect(ids(both)).toEqual([assigned]);
    expect(both.total).toBe(1);
    const other = await list({ search: 'codec', assigneeRef: admin.id });
    expect(ids(other)).toEqual([toAdmin]);
    expect(other.total).toBe(1);
    expect(idSet(await list({ assigneeRef: holger.id }))).toEqual([assigned, cacheHolger].sort());
  });
});

describe('#6390 acceptance 4: literal text, no pattern syntax', () => {
  it('%, _ and \\ match themselves', async () => {
    const pct = await ask('Raise the limit to 50%?');
    const und = await ask('Rename snake_case keys?');
    const bsl = await ask('Escape C:\\temp paths?');
    const plain = await ask('Rename snakeXcase keys?');
    expect(idSet(await list({ search: '%' }))).toEqual([pct]);
    expect(idSet(await list({ search: '_' }))).toEqual([und]);
    expect(idSet(await list({ search: 'snake_case' }))).toEqual([und]);
    expect(idSet(await list({ search: '\\' }))).toEqual([bsl]);
    expect(idSet(await list({ search: 'C:\\temp' }))).toEqual([bsl]);
    expect(idSet(await list({ search: 'snake%case' }))).toEqual([]);
    expect(idSet(await list({ search: 'snakeXcase' }))).toEqual([plain]);
    // A regular-expression metacharacter is literal too.
    expect(idSet(await list({ search: '.*' }))).toEqual([]);
  });
});

describe('#6390 Unicode: case is folded per character, and the bound counts code points', () => {
  it('a final sigma matches sigma both ways; ß matches ss', async () => {
    const greek = await ask('ΠΟΛΙΣ ΟΣ?');
    const german = await ask('Straße umbenennen?');
    expect(idSet(await list({ search: 'Σ' }))).toEqual([greek]);
    expect(idSet(await list({ search: 'ς' }))).toEqual([greek]);
    expect(idSet(await list({ search: 'πολις' }))).toEqual([greek]);
    expect(idSet(await list({ search: 'πολισ οσ' }))).toEqual([greek]);
    expect(idSet(await list({ search: 'STRASSE' }))).toEqual([german]);
    expect(idSet(await list({ search: 'straße' }))).toEqual([german]);
    expect(questionsModule.foldQuestionSearch('ΟΣ')).toBe(questionsModule.foldQuestionSearch('οσ'));
  });

  it('capital sharp S, sharp s and SS match each other; dotless ı matches i (equal up to case)', async () => {
    const capital = await ask('STRAẞE umbenennen?');
    const dotless = await ask('Kapı açık?');
    for (const term of ['straße', 'STRASSE', 'strasse', 'STRAẞE']) expect(idSet(await list({ search: term }))).toContain(capital);
    expect(idSet(await list({ search: 'kapi' }))).toEqual([dotless]);
    expect(idSet(await list({ search: 'KAPI' }))).toEqual([dotless]);
  });

  // A code point whose upper and lower case are itself folds to itself, so the property holds there trivially; only the
  // cased ones (about 3,000) are folded. That keeps the sweep near 0.2 s; the timeout is explicit all the same, so a slow
  // shard beside a heavy file cannot turn it into a flake (handed back on #6686 for the 4 s full sweep).
  it('over every code point, the fold ignores case and is idempotent', () => {
    const fold = questionsModule.foldQuestionSearch;
    const bad: string[] = [];
    let cased = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      const upper = c.toUpperCase();
      const lower = c.toLowerCase();
      if (upper === c && lower === c) continue;
      cased++;
      const f = fold(c);
      if (fold(upper) !== f || fold(lower) !== f || fold(f) !== f) bad.push(cp.toString(16));
    }
    expect(cased).toBeGreaterThan(2_000);
    expect(bad).toEqual([]);
  }, 30_000);

  it('200 emoji (400 UTF-16 units) are accepted; 201 are refused', async () => {
    await ask('Ship the codec?');
    expect((await list({ search: '😀'.repeat(200) })).total).toBe(0);
    expect(await codeOf(list({ search: '😀'.repeat(201) }))).toBe('BAD_USER_INPUT');
  });
});

describe('#6390 acceptance 5: search never widens access, and the cap counts before it', () => {
  it('a question in a memory the caller cannot read never matches', async () => {
    const visible = await ask('Ship the codec?');
    const hidden = await ask('Ship the codec too?', {}, logB.row.id, admin.id);
    expect(idSet(await list({ search: 'codec' }, admin.id))).toEqual([visible, hidden].sort());
    expect(idSet(await list({ search: 'codec' }))).toEqual([visible]);
    expect(await Q.questions(null, { logRef: logB.row.id, search: 'codec' }, as(reader.id))).toEqual({ items: [], total: 0, assignedToOthers: 0 });
  });

  it('a scope over the cap still refuses QUESTION_LOG_TOO_LARGE_FOR_FILTER when the search would match one question', async () => {
    await ask('Ship the codec?');
    await ask('Rename the bucket?');
    await ask('Drop the cache?');
    const spy = vi.spyOn(questionsModule.questionListBounds, 'cap').mockReturnValue(2);
    try {
      expect(await codeOf(list({ search: 'codec' }))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
      expect(await codeOf(Q.questions(null, { logRef: logA.row.id, search: 'codec' }, as(reader.id)))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('#6390 acceptance 6: empty, whitespace and the length bound', () => {
  it('an empty or whitespace-only term is no search; a term is trimmed', async () => {
    const a = await ask('Ship the codec?');
    const b = await ask('Rename the bucket?');
    for (const search of ['', '   ', '\t\n', null]) {
      const page = await list({ search });
      expect(idSet(page)).toEqual([a, b].sort());
      expect(page.total).toBe(2);
    }
    expect(idSet(await list({ search: '  codec  ' }))).toEqual([a]);
    // Trimming is at the ends only: an inner space is part of the term.
    expect(idSet(await list({ search: 'the codec' }))).toEqual([a]);
    expect(idSet(await list({ search: 'thecodec' }))).toEqual([]);
  });

  it(`a term up to ${questionsModule.QUESTION_SEARCH_MAX_LENGTH} characters after trimming is accepted; a longer one is BAD_USER_INPUT`, async () => {
    expect(questionsModule.QUESTION_SEARCH_MAX_LENGTH).toBe(200);
    await ask('Ship the codec?');
    expect((await list({ search: 'x'.repeat(200) })).total).toBe(0);
    expect((await list({ search: ` ${'x'.repeat(200)} ` })).total).toBe(0);
    expect(await codeOf(list({ search: 'x'.repeat(201) }))).toBe('BAD_USER_INPUT');
    expect(await codeOf(Q.questions(null, { logRef: logA.row.id, search: 'x'.repeat(201) }, as(reader.id)))).toBe('BAD_USER_INPUT');
    // The refusal comes before any scope is read: an unreadable log refuses the same way.
    expect(await codeOf(Q.questions(null, { logRef: logB.row.id, search: 'x'.repeat(201) }, as(reader.id)))).toBe('BAD_USER_INPUT');
  });
});

describe('#6390 gate binding 2: match the title the list returns', () => {
  it('after an amend changes the title, the new title matches and the old one does not', async () => {
    const id = await ask('Ship the codec?');
    await M.amendQuestion(null, { ref: id, input: { title: 'Release the encoder?' }, expectedRevision: (await rowOf(id)).revSeq, reason: 'retitle' }, as(writer.id));
    const shown = await Q.question(null, { ref: id }, as(reader.id));
    expect(D.title(shown, {}, as(reader.id))).toBe('Release the encoder?');
    expect(idSet(await list({ search: 'encoder' }))).toEqual([id]);
    expect(idSet(await list({ search: 'codec' }))).toEqual([]);
  });

  it('a tampered question matches on the title and code the list returns for it, never on a stored field it does not show', async () => {
    const id = await ask('Ship the codec?');
    // Rewrite the stored name and the cached payload title behind the governed write: the view no longer verifies.
    const row = await rowOf(id);
    await db.node.update({ where: { id }, data: { name: 'Tampered name', data: { ...(row.data as object), title: 'Forged payload title' } } });
    const view = await Q.question(null, { ref: id }, as(reader.id));
    expect(D.state(view, {}, as(reader.id))).not.toBe('OPEN');
    const shownTitle = D.title(view, {}, as(reader.id)) as string;
    const shownCode = D.code(view, {}, as(reader.id)) as string;
    const matchesIff = async (term: string, shown: boolean) =>
      expect(idSet(await list({ search: term }))).toEqual(shown ? [id] : []);
    await matchesIff(shownTitle, true);
    await matchesIff(shownCode, true);
    await matchesIff('tampered', shownTitle.toLowerCase().includes('tampered'));
    await matchesIff('forged', shownTitle.toLowerCase().includes('forged'));
  });
});
