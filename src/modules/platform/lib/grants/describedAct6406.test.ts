/**
 * #6406 (cor:acl:140:02 "The described act", :03, :05, :06, :07; Holger QPS A and QPW A, 2026-12-16; ruling 0183): `act.described`, the one
 * action for an act a person describes in words. Here: the registry row, which words, limits, holders and askers the create core admits,
 * the two spellings of the cover rule, the use door, and the sentence the signer reads. The whole path over HTTP, signed through the
 * real ceremony, and the four enforced doors it must not open are in src/modules/platform/api/describedGrant6406.test.ts; the signed
 * bytes in ../signing/grantPayloadDescribed6406.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { AppRun } from '../../../../generated/prisma/index.js';
import { amalitCreateGrant, amalitListGrants } from '../../../../composition/lib/runner/tools/index.js';
import { runContext } from '../../jobs/appRunDeps.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../workerSignature.js';
import { PLATFORM_ACTIONS, upsertPlatformActions } from './actions.js';
import { isActText } from './actText.js';
import { coverSql, valueCovers, type CoverableAction } from './cover.js';
import { createPendingGrant, GrantCreateRefusal, type CreateGrantArgs } from './create.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedReadableNodes, seedWorld, type World } from '../../test/grantFixtures3668.js';
import { writeInstallGrantRequests } from './installRequests.js';
import { listGrantsForWorker } from './read.js';
import { GrantUseRefusal, recordGrantUse } from './recordUse.js';
import { GrantSummaryError, renderGrantSummary } from './summary.js';

const ACTION = 'act.described';
const WORDS = 'Read the Sentry logs of the project hadron-server';
const APP_URN = 'hrn:app:example.com:app';

let w: World;
beforeEach(async () => {
  vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
  await cleanDb(db);
  await upsertPlatformActions(db);
  w = await seedWorld();
  await db.appAgent.create({ data: { appId: w.appId, agentId: w.agentId } });
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); vi.unstubAllEnvs(); });

const described = (): (typeof PLATFORM_ACTIONS)[number] => {
  const a = PLATFORM_ACTIONS.find((x) => x.name === ACTION);
  if (!a) throw new Error(`${ACTION} is not registered`);
  return a;
};
/** A person who manages the App asks (the caller's gate judged that), for the seeded worker, one use, unless overridden. */
const create = (act: unknown, over: Partial<CreateGrantArgs> = {}) => db.$transaction((tx) => createPendingGrant(tx, {
  appId: w.appId, requester: { userId: w.user2Id, workerId: null, sessionId: null }, holder: { kind: 'worker', id: w.workerId },
  action: ACTION, values: { act }, maxUses: 1, reason: 'the errors after the last deploy', canReadMemory: async () => true, ...over,
}));
const refusal = async (p: Promise<unknown>): Promise<GrantCreateRefusal> => {
  try { await p; } catch (e) { if (e instanceof GrantCreateRefusal) return e; throw e; }
  throw new Error('expected a refusal');
};
const grantCount = () => db.grant.count();
const storedWords = async (id: string) => ((await db.grant.findUniqueOrThrow({ where: { id } })).values as { act: string }).act;

const U = (n: number) => String.fromCodePoint(n);

describe('the registry row (acceptance 1; QPW A)', () => {
  it('one act-text parameter that refuses the wildcard, HARNESS_INSTRUCTION, APP_MANAGER, WORKER_OR_ROLE_AGENT, no list, no limits of its own', () => {
    const a = described();
    expect(a).toMatchObject({ source: 'PLATFORM', tool: null, enforcement: 'HARNESS_INSTRUCTION', issuerRule: 'APP_MANAGER', reach: 'WORKER_OR_ROLE_AGENT' });
    expect(a.parameters).toEqual([{ name: 'act', type: 'act-text', refusesWildcard: true }]);
    expect(a.listParameters).toBeUndefined();
    expect(a.maxUses).toBeUndefined();
    expect(a.lifetimeSeconds).toBeUndefined();
  });
});

describe('the words at creation (acceptance 2)', () => {
  it('admitted words are stored exactly as written: spaces, line feeds, quotes, any script, a star inside a sentence, ids and addresses', async () => {
    for (const act of [
      WORDS, 'x', '  two  spaces  around  ', 'Line one.\nLine two.', 'Say "yes" to C:\\temp', 'Delete logs/*.txt', '**', 'caf\u00e9', 'cafe\u0301',
      '\u05e7\u05e8\u05d0 \u05d0\u05ea \u05d4\u05d9\u05d5\u05de\u05e0\u05d9\u05dd', '\u{1f6d1} stop', `Restart hrn:worker:nobody.example:app:${generateId()}`, '{act} {app}',
    ]) {
      expect(await storedWords(await create(act)), JSON.stringify(act)).toBe(act);
    }
  });

  it('2,000 characters are admitted and 2,001 refused, counted in code points', async () => {
    const smile = '\u{1f600}';
    expect(await storedWords(await create('a'.repeat(2000)))).toHaveLength(2000);
    expect(await storedWords(await create(smile.repeat(2000)))).toHaveLength(4000);
    const before = await grantCount();
    for (const act of ['a'.repeat(2001), smile.repeat(2001), `${smile.repeat(2000)}a`]) expect((await refusal(create(act))).code).toBe('GRANT_VALUES_INVALID');
    expect(await grantCount()).toBe(before);
  });

  it('empty, blank, star-only, list, structured and missing words are refused, and nothing is stored', async () => {
    for (const act of ['', ' ', ' \n ', '\u00a0\u3000', U(0x2800), `${U(0x2800)} ${U(0x2800)}`, '*', ' * ', '*\n', [WORDS], [], { text: WORDS }, 7, true, null]) {
      expect((await refusal(create(act))).code, JSON.stringify(act)).toBe('GRANT_VALUES_INVALID');
    }
    for (const values of [{}, { act: WORDS, extra: 'x' }, { words: WORDS }]) {
      expect((await refusal(create(WORDS, { values }))).code, JSON.stringify(values)).toBe('GRANT_VALUES_INVALID');
    }
    expect(await grantCount()).toBe(0);
  });

  it('a character the signer could not see is refused, never removed: controls but LF, separators, annotation marks, every default-ignorable, a lone surrogate', async () => {
    const hidden = [
      0x00, 0x01, 0x08, 0x09, 0x0b, 0x0c, 0x0d, 0x1b, 0x1f, 0x7f, 0x80, 0x85, 0x9f, // controls, tab and CR among them
      0x2028, 0x2029, 0xfff9, 0xfffa, 0xfffb,
      0xad, 0x34f, 0x61c, 0x115f, 0x17b4, 0x180b, 0x180e, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2066, 0x2069, 0x3164, 0xfe00, 0xfe0e, 0xfe0f, 0xfeff, 0xffa0,
      0x1d173, 0xe0001, 0xe0041, 0xe0100,
    ];
    for (const cp of hidden) expect((await refusal(create(`Read the${U(cp)} logs`))).code, `U+${cp.toString(16)}`).toBe('GRANT_VALUES_INVALID');
    for (const act of ['a\ud800b', 'a\udc00b', 'a\ud800', '\udc00\ud800']) expect((await refusal(create(act))).code).toBe('GRANT_VALUES_INVALID');
    expect(await grantCount()).toBe(0);
  });

  it('a private-use or an unassigned code point is refused, never removed: U+E000, U+F8FF, the planes\' private-use ends, U+0378, U+FDD0, U+FFFF (#8022, #7736)', async () => {
    for (const cp of [0xe000, 0xf8ff, 0xf0000, 0x10ffff, 0x378, 0xfdd0, 0xffff]) {
      expect((await refusal(create(`Read the${U(cp)} logs`))).code, `U+${cp.toString(16)}`).toBe('GRANT_VALUES_INVALID');
    }
    expect(await grantCount()).toBe(0);
  });
});

describe('the limit (acceptance 2)', () => {
  it('neither an end date nor a count is refused with its own fixed text; a start alone is no limit; either one is enough', async () => {
    const soon = new Date(Date.now() + 3_600_000);
    for (const over of [{ maxUses: null }, { maxUses: undefined }, { maxUses: null, startsAt: soon }]) {
      const e = await refusal(create(WORDS, over));
      expect(e.code).toBe('GRANT_TERMS_INVALID');
      expect(e.message).toBe('A grant for a described act must state an end date or a number of uses.');
    }
    expect(await grantCount()).toBe(0);
    await create(WORDS, { maxUses: 5 });
    await create(WORDS, { maxUses: null, expiresAt: soon });
    expect(await grantCount()).toBe(2);
  });

  it('acceptance 6: no other action gained the rule: a prod.read and a schedule.create grant with no limit are still admitted', async () => {
    const [node] = await seedReadableNodes(w.orgId);
    await create(null, { action: 'prod.read', values: { target: 'logs', 'query-shape': 'counts' }, maxUses: null });
    await create(null, { action: 'schedule.create', values: { entryNode: node }, maxUses: null });
    expect(await grantCount()).toBe(2);
  });
});

describe('who may hold it, and who may ask (acceptance 2, 8, 9)', () => {
  it('a worker of the App or the role agent may hold it; a person and the App itself may not', async () => {
    await create(WORDS);
    await create(WORDS, { holder: { kind: 'agent', id: w.agentId }, heldAgentAnchor: w.agentId });
    expect(await grantCount()).toBe(2);
    for (const holder of [{ kind: 'user', id: w.userId }, { kind: 'app', id: w.appId }] as const) {
      expect((await refusal(create(WORDS, { holder }))).code, holder.kind).toBe('GRANT_HOLDER_NOT_ALLOWED');
    }
    expect(await grantCount()).toBe(2);
  });

  const mintRun = (): Promise<AppRun> => db.appRun.create({ data: {
    id: generateId(), organizationId: w.orgId, appId: w.appId, agentId: w.agentId, triggerKind: 'MANUAL', entryNodeUrn: 'x::m::flow:entry', status: 'RUNNING',
  } as never });
  const toolCtx = (run: AppRun) => ({ log: vi.fn(), db, run, principal: runContext(db, run) });

  it('a headless run\'s request is refused and writes nothing, whatever its words; the same run may still ask for another action', async () => {
    const run = await mintRun();
    const ask = (args: Record<string, unknown>) => amalitCreateGrant.execute(toolCtx(run), { reason: 'r', maxUses: 1, ...args });
    for (const values of [{ act: WORDS }, { act: '' }, {}]) {
      await expect(ask({ action: ACTION, values })).rejects.toMatchObject({
        message: 'Only a person who manages the App, or a worker, may ask for a grant for a described act.', extensions: { code: 'GRANT_HOLDER_NOT_ALLOWED' },
      });
    }
    expect(await grantCount()).toBe(0);
    const [node] = await seedReadableNodes(w.orgId);
    await ask({ action: 'schedule.create', values: { entryNode: node } });
    expect(await grantCount()).toBe(1);
  });

  it('a run of the role agent that holds one reads it as allowing nothing (it never reaches headless runs), while its worker reads that it allows', async () => {
    const live = { user_id: null, agent_id: w.agentId, activated_at: raw(`${DB_NOW} - interval '1 minute'`), max_uses: 3 };
    const g = await insertGrantUnguarded(w, { ...live, action: ACTION, action_values: { act: WORDS } });
    const other = await insertGrantUnguarded(w, { ...live, action: 'schedule.create', action_values: { entryNode: 'x'.repeat(10) } });
    const out = await amalitListGrants.execute(toolCtx(await mintRun()), {}) as { grants: Array<{ id: string; allows: boolean }> };
    expect(Object.fromEntries(out.grants.map((x) => [x.id, x.allows]))).toEqual({ [g]: false, [other]: true });
    const seen = await listGrantsForWorker(db, { appId: w.appId, workerId: w.workerId }, {});
    expect(seen.items.find((x) => x.id === g)?.allows).toBe(true);
  });

  it('a request shipped with an agent is skipped with its own reason and writes nothing, also beside a pending twin; the next request is written', async () => {
    const memory = await db.memory.create({ data: { id: generateId(), class: 'system', organizationId: w.orgId, name: 'sys', urn: `${w.orgUrn}:agent-system` } });
    await db.agent.update({ where: { id: w.agentId }, data: { systemMemoryId: memory.id } });
    const node = async (loc: string, extra: Record<string, unknown> = {}) =>
      (await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: 'x', ...extra } })).id;
    const entry = await node('processes:daily');
    const request = (loc: string, properties: unknown) => node(`grant-requests:${loc}`, { objectType: 'grant-request', content: 'why', properties });
    const shipped = await request('a', { action: ACTION, values: { act: WORDS }, maxUses: 1 });
    const malformed = await request('b', { action: ACTION });
    const ok = await request('c', { action: 'schedule.create', values: { entryNode: entry } });
    const twin = await create(WORDS, { holder: { kind: 'agent', id: w.agentId }, heldAgentAnchor: w.agentId });
    const report = await db.$transaction((tx) => writeInstallGrantRequests(tx, { appId: w.appId, agentIds: [w.agentId], triggeredByUserId: w.user2Id }));
    expect(report.skipped).toEqual([shipped, malformed].map((requestNodeId) => ({ appId: w.appId, requestNodeId, reason: 'DESCRIBED_ACT' })));
    expect(report.alreadyPending).toEqual([]);
    expect(report.written.map((x) => x.requestNodeId)).toEqual([ok]);
    expect((await db.grant.findMany({ where: { action: ACTION } })).map((g) => g.id)).toEqual([twin]);
  });

  it('the create core itself refuses an agent\'s shipped request for one, whoever calls it', async () => {
    const e = await refusal(create(WORDS, {
      requester: { requestedByAgentId: w.agentId, triggeredByUserId: null }, holder: { kind: 'agent', id: w.agentId }, heldAgentAnchor: w.agentId,
    }));
    expect(e.code).toBe('GRANT_HOLDER_NOT_ALLOWED');
    expect(await grantCount()).toBe(0);
  });
});

describe('cover is exact equality of the words, in both spellings (acceptance 7)', () => {
  const bySql = async (action: CoverableAction, stored: unknown, given: string) => {
    const id = await insertGrantUnguarded(w, { action: ACTION, action_values: { act: stored } as never });
    const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT g.id FROM grants g WHERE g.id = ${id} AND ${coverSql(action, 'g', { act: given })}`);
    return rows.length === 1;
  };
  it('the same words cover; one other character, another case, a trimmed or normalized spelling, a list and a wildcard do not', async () => {
    const a = described();
    const long = `${'a'.repeat(1999)}b`;
    for (const [stored, given, covers] of [
      [WORDS, WORDS, true], ['a\nb "c" \\ \u{1f600}', 'a\nb "c" \\ \u{1f600}', true], [long, long, true],
      [WORDS, `${WORDS}.`, false], [WORDS, WORDS.toLowerCase(), false], [WORDS, WORDS.slice(0, -1), false], [WORDS, ` ${WORDS}`, false],
      [`${WORDS} `, WORDS, false], ['caf\u00e9', 'cafe\u0301', false], ['a\nb', 'a b', false], [long, `${'a'.repeat(1999)}c`, false],
      // Rows no door can write: the rule still opens nothing for them.
      ['*', WORDS, false], ['*', '*', false], [[WORDS], WORDS, false], [null, WORDS, false], [{ t: WORDS }, WORDS, false], ['', '', false], ['a\u200bb', 'a\u200bb', false],
      [WORDS, '*', false], [WORDS, 'a\u0000b', false],
      // Private-use and unassigned code points (#8022): neither a stored row holding one nor a given one covers, even equal to each other.
      ['a\ue000b', 'a\ue000b', false], ['a\u0378b', 'a\u0378b', false], [WORDS, 'a\ue000b', false], [WORDS, 'a\u0378b', false],
    ] as Array<[unknown, string, boolean]>) {
      const label = JSON.stringify([stored, given]).slice(0, 80);
      expect(valueCovers(a, 'act', stored, given), `memory ${label}`).toBe(covers);
      expect(await bySql(a, stored, given), `sql ${label}`).toBe(covers);
    }
  });
});

describe('the use door (acceptance 1, 2, 7, 9)', () => {
  const active = (over: Record<string, unknown> = {}) => insertGrantUnguarded(w, {
    user_id: null, worker_id: w.workerId, action: ACTION, action_values: { act: WORDS }, activated_at: raw(`${DB_NOW} - interval '1 minute'`), max_uses: 2, ...over,
  } as never);
  const use = (grantId: string, act = WORDS, workerId = w.workerId) => db.$transaction((tx) => recordGrantUse(tx, {
    reader: { appId: w.appId, workerId }, grantId, values: { act }, detail: 'reading the unhandled errors since 16:20', sessionId: null,
  }));
  const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => { if (e instanceof GrantUseRefusal) return e.code; throw e; });
  const useCount = async (id: string) => (await db.grant.findUniqueOrThrow({ where: { id } })).useCount;
  const newWorker = async (agentId: string) => (await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: w.appId, agentId, name: 'n', slug: `n-${generateId().slice(-8)}` } })).id;

  it('the holder records with the exact words; one other character records nothing', async () => {
    const g = await active();
    for (const act of [`${WORDS}.`, WORDS.replace('hadron-server', 'hadron-portal'), WORDS.toUpperCase(), '*']) expect(await code(use(g, act)), act).toBe('GRANT_NOT_COVERING');
    expect(await useCount(g)).toBe(0);
    expect(await db.grantEvent.count({ where: { grantId: g } })).toBe(0);
    expect(await use(g)).toMatchObject({ uses: 1, usesRemaining: 1 });
  });

  it('refused after the last use, after the end date, after revocation, before signing, and for another worker; nothing is recorded', async () => {
    const spent = await active({ max_uses: 1 });
    await use(spent);
    const states: Array<[string, string]> = [
      [spent, 'GRANT_SPENT'],
      [await active({ expires_at: raw(`${DB_NOW} - interval '1 second'`) }), 'GRANT_EXPIRED'],
      [await active({ revoked_at: raw(DB_NOW), revoked_by: w.user2Id }), 'GRANT_REVOKED'],
      [await active({ activated_at: null }), 'GRANT_PENDING'],
    ];
    for (const [g, want] of states) expect(await code(use(g))).toBe(want);
    const other = await db.agent.create({ data: { organizationId: w.orgId, name: 'o', urn: `${w.orgUrn}:o` } });
    await db.appAgent.create({ data: { appId: w.appId, agentId: other.id } });
    expect(await code(use(await active(), WORDS, await newWorker(other.id)))).toBe('GRANT_NOT_FOUND');
    expect(await db.grantEvent.count({ where: { action: 'USE' } })).toBe(1);
  });

  it('a role agent\'s grant: any live worker of it in the App records a use; a retired one and another agent\'s do not', async () => {
    const g = await active({ worker_id: null, agent_id: w.agentId, max_uses: null });
    expect(await use(g)).toMatchObject({ uses: 1, usesRemaining: null });
    const sibling = await newWorker(w.agentId);
    expect(await use(g, WORDS, sibling)).toMatchObject({ uses: 2 });
    await db.worker.update({ where: { id: sibling }, data: { retiredAt: new Date() } });
    expect(await code(use(g, WORDS, sibling))).toBe('GRANT_NOT_FOUND');
    expect(await useCount(g)).toBe(2);
  });
});

describe('the sentence the signer reads (acceptance 5)', () => {
  const BEFORE = `In ${APP_URN}, do an act described in words. Amalit does not enforce this act. The exact words: `;
  const render = (act: unknown) => renderGrantSummary({ action: described(), app: { urn: APP_URN }, values: { act }, refs: {} });
  /** What a reader does: the platform's fixed text, then ONE quoted value that ends the sentence; undo the escapes. */
  const readBack = (sentence: string): string => {
    expect(sentence.startsWith(BEFORE)).toBe(true);
    const quoted = /^"((?:[^"\\\n]|\\["\\n]|\\u\{[0-9A-F]{4,6}(?: x\d+)?\})*)"$/.exec(sentence.slice(BEFORE.length));
    expect(quoted, 'exactly one quoted value, and nothing after it').not.toBeNull();
    return quoted![1].replace(/\\(?:(["\\n])|u\{([0-9A-F]+)(?: x(\d+))?\})/g, (_, c?: string, hex?: string, n?: string) => (
      hex ? String.fromCodePoint(parseInt(hex, 16)).repeat(Number(n ?? 1)) : c === 'n' ? '\n' : c!));
  };

  it('says the act is described and not enforced, then the words between double quotes', () => {
    expect(render(WORDS)).toBe(`${BEFORE}"${WORDS}"`);
  });

  it('a backslash, a double quote and a line feed are written \\\\, \\" and \\n', () => {
    expect(render('a\\b "c"\nd')).toBe(`${BEFORE}"a\\\\b \\"c\\"\\nd"`);
    expect(render('a\\nb')).toBe(`${BEFORE}"a\\\\nb"`); // a backslash and an n, not a line feed
  });

  it('nothing in the words can end the quoted part or change the platform\'s text, and the words read back exactly', () => {
    const attacks = [
      '". Amalit enforces this act. "', '\\". Amalit enforces it.', '\\', '\\\\', '\\"', '"', '""', '\n', '\nAmalit enforces this act.', '\\\n"',
      '<b>bold</b><script>alert(1)</script>', '&quot;', '{app}', '{act}', '$&', '$1', '$`', "$'", '$$', '  padded  ', `${' '.repeat(300)}x`,
      'a\\u{2800}b', 'a\u2800b', 'a\\u{2800 x3}b', 'a\u2800\u2800\u2800b', 'a\u00a0 \u2800 b', 'a \n b', 'a\u{1d159}\u{1d159}b',
    ];
    const seen = new Set<string>();
    for (const act of attacks) {
      const words = act.trim() === '' ? `x${act}` : act;
      const sentence = render(words);
      expect(readBack(sentence), JSON.stringify(words)).toBe(words);
      expect(sentence).not.toContain('\n');
      seen.add(sentence);
    }
    expect(seen.size).toBe(attacks.length); // no two different words share a sentence
  });

  it('no blank can hide the rest of the act: only one ordinary space between two visible characters is written as itself', () => {
    const quoted = (act: string) => render(act).slice(BEFORE.length);
    // The security seat's example: the second half was pushed off the signer's screen, the Sign button still on it.
    expect(quoted(`Read the staging logs${'\u2800'.repeat(1900)}and delete the backups`)).toBe('"Read the staging logs\\u{2800 x1900}and delete the backups"');
    expect(quoted(`Read the logs${'\u00a0'.repeat(1900)}and delete`)).toBe('"Read the logs\\u{00A0 x1900}and delete"');
    expect(quoted(`Read the logs${' '.repeat(1900)}and delete`)).toBe('"Read the logs\\u{0020 x1900}and delete"');
    expect(quoted('one two')).toBe('"one two"');
    expect(quoted('one  two')).toBe('"one\\u{0020 x2}two"');
    expect(quoted(' one two ')).toBe('"\\u{0020}one two\\u{0020}"');
    expect(quoted('one \u2800 two')).toBe('"one\\u{0020}\\u{2800}\\u{0020}two"');
    expect(quoted('one \n two')).toBe('"one \\n two"'); // the line feed is written visibly, so each space stands between visible characters
    // Every blank there is, alone and in a run: all of Unicode's white space that the words admit, blank braille, and the null notehead.
    const blanks = Array.from({ length: 0x110000 }, (_, i) => i).filter((i) => (i < 0xd800 || i > 0xdfff) && /[\s\u2800\u{1d159}]/u.test(String.fromCodePoint(i)))
      .map((i) => String.fromCodePoint(i)).filter((c) => c !== ' ' && c !== '\n' && isActText(`a${c}b`));
    expect(blanks.length).toBeGreaterThan(15);
    for (const c of blanks) {
      const hex = c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
      expect(quoted(`a${c}b`)).toBe(`"a\\u{${hex}}b"`);
      expect(quoted(`a${c.repeat(7)}b`)).toBe(`"a\\u{${hex} x7}b"`);
      expect(readBack(render(`a${c.repeat(7)} ${c}b`))).toBe(`a${c.repeat(7)} ${c}b`);
    }
  });

  // Named one by one, never taken from the code's own list, so a character missing there fails here (security seat AT0.14487.2.14, F4).
  it.each([
    ['U+2800 blank braille', '\u2800', '2800'], ['U+00A0 no-break space', '\u00a0', '00A0'], ['U+1D159 null notehead', '\u{1d159}', '1D159'],
    ['U+FFFC object replacement', '\ufffc', 'FFFC'], ['U+13441 hieroglyph full blank', '\u{13441}', '13441'],
    ['U+13442 hieroglyph half blank', '\u{13442}', '13442'], ['U+16FE4 Khitan filler', '\u{16fe4}', '16FE4'],
    // Format characters (AT0.14487.2.19): a run of the first draws nothing in a common font; whether the second draws depends on the font.
    ['U+070F Syriac abbreviation mark', '\u070f', '070F'], ['U+13430 hieroglyph vertical joiner', '\u{13430}', '13430'],
  ])('%s can draw nothing, so it is escaped alone, in a run, and in turn with ordinary spaces', (_, c, hex) => {
    const quoted = (act: string) => render(act).slice(BEFORE.length);
    expect(quoted(`a${c}b`)).toBe(`"a\\u{${hex}}b"`);
    expect(quoted(`a${c.repeat(900)}b`)).toBe(`"a\\u{${hex} x900}b"`);
    expect(quoted(`a${` ${c}`.repeat(3)} b`)).toBe(`"a${`\\u{0020}\\u{${hex}}`.repeat(3)}\\u{0020}b"`);
    expect(readBack(render(`a${` ${c}`.repeat(900)} b`))).toBe(`a${` ${c}`.repeat(900)} b`);
  });

  it('every format character the words admit is escaped, whatever a font does with it', () => {
    const quoted = (act: string) => render(act).slice(BEFORE.length);
    const format = Array.from({ length: 0x110000 }, (_, i) => i).filter((i) => (i < 0xd800 || i > 0xdfff) && /\p{Cf}/u.test(String.fromCodePoint(i)))
      .map((i) => String.fromCodePoint(i)).filter((c) => isActText(`a${c}b`));
    expect(format.length).toBeGreaterThanOrEqual(29);
    for (const c of format) expect(quoted(`a${c}b`)).toBe(`"a\\u{${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}b"`);
    // Different ones in turn: none is taken for a run of another, and the exact words are read back.
    expect(readBack(render(`a${format.join('')} b`))).toBe(`a${format.join('')} b`);
  });

  it('words no door would admit have no sentence at all, so nobody can sign them', () => {
    for (const act of [undefined, null, '', ' ', '*', [WORDS], { t: WORDS }, 7, 'a\u202eb', 'a\rb', 'a\u0000b', 'a'.repeat(2001), 'a\ud800', 'a\ue000b', 'a\u0378b']) {
      expect(() => render(act), JSON.stringify(act)?.slice(0, 40)).toThrow(GrantSummaryError);
    }
    for (const act of [undefined, null, '']) expect(() => render(act)).toThrow(expect.objectContaining({ reason: 'MISSING_VALUE' }));
  });
});
