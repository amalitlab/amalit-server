import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * #1880 (S3): many doors, most of them MCP tools, build their caller field by field from the request's principal. A copy
 * that leaves out `workerCredential` turns a worker's credential back into its holder for every rule behind that door. So
 * each hand-built copy names the field, and a new copy without it fails here.
 */
const ROOT = join(import.meta.dirname, '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' || e.name === 'node_modules' ? [] : sources(path);
    return /\.ts$/.test(e.name) && !/\.(test|fixture)\.ts$/.test(e.name) ? [path] : [];
  });
}

/** The object literal around `at`, by brace count. */
function literalAround(text: string, at: number): string {
  let depth = 0;
  let from = at;
  for (; from > 0; from--) {
    if (text[from] === '}') depth++;
    else if (text[from] === '{' && depth-- === 0) break;
  }
  depth = 0;
  let to = from;
  for (; to < text.length; to++) {
    if (text[to] === '{') depth++;
    else if (text[to] === '}' && --depth === 0) break;
  }
  return text.slice(from, to + 1);
}

/** A variable or a path (`req.auth`) as a pattern. */
const quote = (from: string) => from.replace(/[$.]/g, (ch) => `\\${ch}`);

/**
 * Every literal that copies a principal, whatever the variable is called (`auth`, `ctx`, `caller`, …): its user beside its
 * roles, sign-in or impersonation, from the same variable. #7701 item 3: the first scan knew only `auth`, and missed copies
 * made from `ctx`.
 */
function copies(text: string): Array<{ line: number; literal: string; from: string }> {
  return [...text.matchAll(/\buserId: ([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.userId\b/g)]
    .map((m) => ({ line: text.slice(0, m.index).split('\n').length, literal: literalAround(text, m.index!), from: m[1]! }))
    .filter(({ literal, from }) => new RegExp(`\\b(roles|impersonation|signInId): ${quote(from)}\\.`).test(literal));
}

/** Does the copy carry the credential: named from the same variable, or the whole variable spread into it? */
function carries(c: { literal: string; from: string }): boolean {
  const v = quote(c.from);
  return new RegExp(`\\bworkerCredential: ${v}\\.workerCredential\\b`).test(c.literal) || new RegExp(`\\.\\.\\.${v}\\b(?!\\.)`).test(c.literal);
}

/**
 * Literals the scan finds that are not a caller handed to a rule, by file and the variable copied, each with how many there
 * are and why. The count keeps an entry from exempting a new copy made in the same file from the same variable (#7701, blind
 * P3). A new entry needs the same: a record or an answer, or a door the credential's table refuses before the copy is made.
 */
const NOT_A_CALLER: Record<string, readonly [copies: number, why: string]> = {
  'modules/auth/auth/authHandoff.ts args': [1, 'the login handoff row being written (its user and sign-in), not a caller'],
  'modules/auth/auth/authHandoff.ts row': [1, 'the login handoff row read back, not a caller'],
  'modules/auth/api/graphql/schema/resolvers.query.org.ts ctx': [1, 'the `authContext` answer returned to the client, not a caller'],
  'modules/platform/api/graphql/schema/resolvers.mutation.session.ts ctx': [1, 'the connect-start arguments (its user, roles and org); starting a connection is not on the credential\'s table, and a credential\'s roles are already empty'],
  'modules/platform/integrations/mailboxConnect.ts args': [1, 'the same connect-start arguments, passed on to requireOrgRole'],
  'modules/core/api/graphql/schema/resolvers.mutation.memoryTransfer.ts ctx': [2, '`assetLimitCaller` reads only the user and impersonation; transferring a memory is not on the credential\'s table (who owns a memory is a person-only act)'],
};

describe('a hand-built copy of the principal keeps the worker credential (#1880)', () => {
  it('finds a copy without it, from any variable (#7701 item 3)', () => {
    expect(copies('const ctx = { db, userId: auth.userId, roles: auth.roles };')).toHaveLength(1);
    expect(copies('log({ userId: auth.userId, sid });')).toHaveLength(0);
    for (const from of ['ctx', 'caller', 'principal']) {
      const [copy] = copies(`const c = { db, userId: ${from}.userId, roles: ${from}.roles };`);
      expect(copy, from).toBeDefined();
      expect(carries(copy!), from).toBe(false);
      expect(carries(copies(`const c = { userId: ${from}.userId, roles: ${from}.roles, workerCredential: ${from}.workerCredential };`)[0]!), from).toBe(true);
      expect(carries(copies(`const c = { ...${from}, userId: ${from}.userId, roles: ${from}.roles };`)[0]!), from).toBe(true);
    }
    // A nested source is a variable too (`req.auth`).
    expect(carries(copies('const c = { userId: req.auth.userId, roles: req.auth.roles };')[0]!)).toBe(false);
    expect(carries(copies('const c = { userId: req.auth.userId, roles: req.auth.roles, workerCredential: req.auth.workerCredential };')[0]!)).toBe(true);
    // Another variable's credential, or a field of the variable spread, is not this copy's.
    expect(carries(copies('const c = { userId: ctx.userId, roles: ctx.roles, workerCredential: auth.workerCredential };')[0]!)).toBe(false);
    expect(carries(copies('const c = { ...ctx.request, userId: ctx.userId, roles: ctx.roles };')[0]!)).toBe(false);
  });

  it('every copy in the source names it', () => {
    const all = sources(ROOT).flatMap((file) => copies(readFileSync(file, 'utf8')).map((c) => ({ file: file.slice(ROOT.length + 1), ...c })));
    expect(all.length).toBeGreaterThan(40);
    const without = all.filter((c) => !carries(c));
    expect(without.filter((c) => !NOT_A_CALLER[`${c.file} ${c.from}`]).map((c) => `${c.file}:${c.line} (from ${c.from})`)).toEqual([]);
    // Each allowed entry names exactly as many copies as it says: a stale one is removed, and a new copy beside it is seen.
    const counted: Record<string, number> = {};
    for (const c of without) counted[`${c.file} ${c.from}`] = (counted[`${c.file} ${c.from}`] ?? 0) + 1;
    expect(Object.fromEntries(Object.entries(NOT_A_CALLER).map(([k]) => [k, counted[k] ?? 0])))
      .toEqual(Object.fromEntries(Object.entries(NOT_A_CALLER).map(([k, [n]]) => [k, n])));
  });
});
