/**
 * hadron-internal#150 (cor:acl:010:01 "Stays out", cor:acl:100:03): the share arm's refusal is structural at every GraphQL
 * door, not a convention each door keeps.
 *
 * - G1: no non-MCP source file names the raw `granteeShareAccess` (a call, an import, an alias of it, a member access by dot
 *   or by a constant string key, `ns['granteeShareAccess']` or `ns['granteeShare' + 'Access']`; a key computed at run time is
 *   for review, no scan sees it). Its
 *   users are its own file, MCP's gate (behind `actsAsThemselves`) and `granteeShareAccessFor`, the one GraphQL way, which
 *   carries the refusal. A new door that asks the raw predicate fails here. It guards that function, not the idea: a door
 *   that reads `memoryShare` rows itself is for review and for the door tests of memoryShareDoors149.
 * - G2 (F8 of the #84 review): the rows below name every branch of `refusedShareArm` as the source states it. The body
 *   is exactly two statements, the `binding` declaration and one `return` of `||` branches; a branch added to that return
 *   without a row fails, a row for a branch no longer there fails, and so does any other statement in the body (an early
 *   return, a bare `return`, a second `return`).
 * - G3: each row is refused by `refusedShareArm` and by `granteeShareAccessFor`, which still admits the grantee acting
 *   as themselves and a context the server builds for the person. Each row is refused by its own branch alone: lifting
 *   what that branch reads leaves the caller unrefused, so no other field the row sets refuses it too.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { actsAsThemselves, refusedShareArm } from '../../modules/core/lib/auth/granteeShareAccess.js';
import { canWriteToMemory, EXPLICIT_REF } from '../../modules/core/mcp/access-control.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import * as objectStore from '../../modules/core/integrations/objectstore/index.js';
import { amalitStoreFile } from '../../modules/platform/lib/runner/tools/storeTools.js';
import type { RunToolContext } from '../../modules/platform/lib/runner/tools/types.js';
import type { AppRun } from '../../generated/prisma/index.js';
import { granteeShareAccessFor, userPrincipalOnly } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import type { Context } from '../api/graphql/schema/resolvers.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const CASE_TIMEOUT = 60_000;
/**
 * `scanSource` parses every file under `src` (over 300): about 2.1-2.5 s alone, 5.6 s on a loaded CI shard, against vitest's
 * 5 s default. The two scanning tests state a budget of their own: more than five times the slowest cost seen, and still a
 * bound, so a scan that grows into the tens of seconds fails instead of waiting.
 */
const SCAN_TIMEOUT = 30_000;
const LIB = 'src/modules/core/lib/auth/granteeShareAccess.ts';
const MCP_GATE = 'src/modules/core/mcp/access-control.ts';
const HELPERS = 'src/modules/core/api/graphql/schema/resolvers.helpers.ts';

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'generated' || name === 'test' || name === 'node_modules') continue;
      sourceFiles(full, out);
    } else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(full);
  }
  return out;
}
/** The string a constant key expression spells (`'a'`, `` `a` ``, `'a' + 'b'`, parenthesized), or null when it is computed. */
function constantString(e: ts.Expression): string | null {
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isParenthesizedExpression(e)) return constantString(e.expression);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = constantString(e.left);
    const right = left === null ? null : constantString(e.right);
    return right === null ? null : left + right;
  }
  return null;
}
const RAW = 'granteeShareAccess';
const parseText = (rel: string, text: string) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
const parse = (rel: string) => parseText(rel, readFileSync(join(ROOT, rel), 'utf8'));

/** The name of the function, method or arrow-bound constant a node sits in, or null at module level. */
function enclosingFunction(node: ts.Node): string | null {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) return n.name.text;
  }
  return null;
}

/** Where a file other than the allowed ones names the raw predicate: `file:line`. The wrapper in the helpers is allowed. */
function rawPredicateUses(sf: ts.SourceFile, rel: string): string[] {
  const uses: string[] = [];
  const visit = (n: ts.Node): void => {
    // Identifiers only (a comment is not code); an import specifier, an export, a call and a reference all count.
    if (ts.isIdentifier(n) && n.text === RAW) {
      const fn = enclosingFunction(n);
      const inImport = ts.findAncestor(n, ts.isImportDeclaration) !== undefined;
      // An import of it under another name (`import { granteeShareAccess as raw }`) hides the later calls from this scan.
      const aliased = ts.isImportSpecifier(n.parent) && n.parent.propertyName === n && n.parent.name !== n;
      const inWrapper = rel === HELPERS && !aliased && (fn === 'granteeShareAccessFor' || inImport);
      // A type-only lookup of its signature (Parameters<typeof granteeShareAccess>) is no call.
      const inTypeof = ts.findAncestor(n, ts.isTypeQueryNode) !== undefined;
      if (!inWrapper && !inTypeof) uses.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    }
    // A member access by a constant string key has no identifier to find: `ns['granteeShareAccess']`, `ns['granteeShare' + 'Access']`.
    if (ts.isElementAccessExpression(n) && constantString(n.argumentExpression) === RAW) {
      uses.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return uses;
}

/**
 * What each file uses, parsed once and shared by the scans of one run. The skip set is applied after, per scan, never when
 * the entry is made: a scan that exempts a file must not hide it from the scan that does not.
 */
const usesByFile = new Map<string, string[]>();

/** Every non-test source file under `src` except `skip`, scanned for the raw predicate. */
function scanSource(skip: ReadonlySet<string>): { uses: string[]; visited: number; files: string[] } {
  const uses: string[] = [];
  const files: string[] = [];
  let visited = 0;
  for (const full of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, full);
    if (skip.has(rel)) continue;
    visited++;
    files.push(rel);
    let found = usesByFile.get(rel);
    if (!found) usesByFile.set(rel, found = rawPredicateUses(parse(rel), rel));
    uses.push(...found);
  }
  return { uses, visited, files };
}

describe('hadron-internal#150 G1: the raw share predicate has no GraphQL caller', () => {
  it('names granteeShareAccess only in its own file, in MCP\'s gate and inside granteeShareAccessFor', () => {
    const { uses, visited, files } = scanSource(new Set([LIB, MCP_GATE]));
    // A positive control: a scan that visits nothing, or skips more than it should, would pass on an empty list. The floor
    // sits near the real count (about 1,200 files), so a walk that drops a whole module fails; the named files prove the
    // GraphQL doors are in the walk, not only the tree's size.
    expect(visited, 'the scan walked the source tree').toBeGreaterThan(1000);
    expect(files, 'the scan reached the GraphQL wrapper').toContain(HELPERS);
    expect(files.filter((f) => /\/api\/graphql\/.*resolvers[^/]*\.ts$/.test(f) && f !== HELPERS).length, 'the scan reached other GraphQL resolver files').toBeGreaterThan(0);
    expect(files, 'MCP\'s gate is exempt, so not walked').not.toContain(MCP_GATE);
    expect(uses, 'ask granteeShareAccessFor(ctx, memory, opts) instead').toEqual([]);
  }, SCAN_TIMEOUT);

  it('lifting the MCP gate\'s exemption makes the scan report it (a positive control)', () => {
    const { uses } = scanSource(new Set([LIB]));
    expect(uses.some((u) => u.startsWith(MCP_GATE))).toBe(true);
    expect(uses.every((u) => u.startsWith(MCP_GATE))).toBe(true);
  }, SCAN_TIMEOUT);

  it('lifting the wrapper\'s allowance makes the scan report it (a positive control for the GraphQL door)', () => {
    // The same file read as any other path has no allowance: the import and the wrapper's one call are both reported.
    const asOther = rawPredicateUses(parse(HELPERS), 'src/composition/api/graphql/schema/door.ts');
    expect(asOther.length).toBeGreaterThanOrEqual(2);
    expect(rawPredicateUses(parse(HELPERS), HELPERS)).toEqual([]);
  });

  it('the scan sees an aliased import in the helpers, a call through a namespace and a new export (mutants of the guard)', () => {
    const at = (text: string) => rawPredicateUses(parseText(HELPERS, text), HELPERS);
    expect(at(`import { granteeShareAccess, refusedShareArm } from './x.js';`)).toEqual([]);
    expect(at(`import { granteeShareAccess as raw } from './x.js';`)).toHaveLength(1);
    expect(at(`import * as g from './x.js'; export const f = () => g.granteeShareAccess();`)).toHaveLength(1);
    expect(at(`import { granteeShareAccess } from './x.js'; export { granteeShareAccess };`)).toHaveLength(1);
    expect(at(`import { granteeShareAccess } from './x.js'; export const door = () => granteeShareAccess();`)).toHaveLength(1);
  });

  it('the scan sees a member access by a constant string key, and not an unrelated one (mutants of the guard)', () => {
    const at = (text: string) => rawPredicateUses(parseText('src/composition/door.ts', text), 'src/composition/door.ts');
    expect(at(`import * as g from './x.js'; export const f = () => g['granteeShareAccess']();`)).toHaveLength(1);
    expect(at(`import * as g from './x.js'; export const f = () => g['granteeShare' + 'Access']();`)).toHaveLength(1);
    expect(at('import * as g from \'./x.js\'; export const f = () => g[`granteeShareAccess`]();')).toHaveLength(1);
    expect(at(`import * as g from './x.js'; export const f = () => g[('granteeShare' + 'Acc') + 'ess']();`)).toHaveLength(1);
    expect(at(`import * as g from './x.js'; export const f = () => g['granteeShareAccessFor']();`)).toEqual([]);
    expect(at(`const o: Record<string, number> = {}; export const f = (k: string) => o[k] + o['other'];`)).toEqual([]);
  });

  it('the wrapper is the only caller in resolvers.helpers.ts, and it asks the refusal itself', () => {
    const sf = parse(HELPERS);
    const calls: string[] = [];
    let wrapper: ts.FunctionDeclaration | undefined;
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) && n.name?.text === 'granteeShareAccessFor') wrapper = n;
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'granteeShareAccess') calls.push(enclosingFunction(n) ?? '(module)');
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(calls).toEqual(['granteeShareAccessFor']);
    const text = wrapper!.getText(sf);
    expect(text.indexOf('shareArmRefusedTo(ctx)')).toBeGreaterThan(-1);
    expect(text.indexOf('shareArmRefusedTo(ctx)')).toBeLessThan(text.indexOf('granteeShareAccess(ctx.db'));
  });
});

let orgId: string, grantee: string, owner: string;
let shared: { id: string; organizationId: string | null; class: string; userMemoryOfAgentId: string | null };

const userKey = (userId: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ userId, clientId: `email:${userId}@example.test`, apiKeyId: generateId(), roles: [], workerCredential: null, ...extra });
const ctxOf = (auth: AuthContext): Context => ({ db, ...auth } as unknown as Context);

/** One memory of `owner` in `orgId`, shared to `grantee` with a `writer` share, on a clean database. */
async function seedShare(): Promise<void> {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org150.example' } })).id;
  [owner, grantee] = await Promise.all(['owner150', 'grantee150'].map(async (handle) => (await db.user.create({ data: { handle } })).id));
  for (const userId of [owner, grantee]) await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'READER' } });
  shared = await db.memory.create({
    data: { id: generateId(), urn: 'org150.example:shared', name: 'shared', class: 'personal', userId: owner, organizationId: orgId },
    select: { id: true, organizationId: true, class: true, userMemoryOfAgentId: true },
  });
  await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
}


/**
 * One row per branch of `refusedShareArm`, keyed by the branch's source text (whitespace removed), each a caller the
 * branch alone refuses. The third member lifts what the branch reads and nothing else: the caller left must not be refused,
 * which shows no other field the row sets refuses it too (`runAuthContext` sets an App id, a user and an organization besides
 * its client id).
 */
type Row = readonly [what: string, make: () => AuthContext, lift: (auth: AuthContext) => AuthContext];
const without = (auth: AuthContext, ...keys: Array<keyof AuthContext>): AuthContext => {
  const rest = { ...auth };
  for (const k of keys) delete rest[k];
  return rest;
};
const rows: Readonly<Record<string, Row>> = {
  '!!auth.appKeyId': ['an App key carrying the grantee', () => userKey(grantee, { appKeyId: generateId() }), (a) => without(a, 'appKeyId')],
  '!!auth.impersonation': ['an impersonation of the grantee', () => userKey(grantee, {
    // The real shape (ImpersonationContext), so a renamed field fails to compile instead of passing on truthiness.
    impersonation: { sessionId: generateId(), actorUserId: owner, orgId, expiresAt: new Date(Date.now() + 3_600_000) },
  }), (a) => without(a, 'impersonation')],
  'isRunPrincipal(auth)': ['a run for the grantee', () => runAuthContext({ id: generateId(), appId: generateId(), userId: grantee, organizationId: orgId }), (a) => ({ ...a, clientId: `email:${grantee}@example.test` })],
  '!!binding.sessionId': ['a session bound at init', () => userKey(grantee, { sessionId: generateId() }), (a) => without(a, 'sessionId')],
  'binding.sessionBindingRefused===true': ['a refused binding', () => userKey(grantee, { sessionBindingRefused: true }), (a) => without(a, 'sessionBindingRefused')],
};

/** Other shapes `refusedShareArm` refuses through the same binding branches (`mcpRequestSessionContext` derives them). */
const bindingShapes: readonly Row[] = [
  ['a session bound per request', () => userKey(grantee, { requestSession: { sessionId: generateId(), refused: false } } as Partial<AuthContext>), (a) => without(a, 'requestSession')],
  ['a binding refused per request', () => userKey(grantee, { requestSession: { sessionId: undefined, refused: true } } as unknown as Partial<AuthContext>), (a) => without(a, 'requestSession')],
];

/** The operands of `refusedShareArm`'s return, as the source writes them. */
function refusedShareArmBranches(text?: string): string[] {
  const sf = text === undefined ? parse(LIB) : parseText(LIB, text);
  let ret: ts.Expression | undefined;
  let body: ts.NodeArray<ts.Statement> | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'refusedShareArm') body = n.body!.statements;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // Exactly two statements: the one that reads the session binding, then the one return. Any other (an `if (...) return`, a
  // bare `return`, a second `return` above the real one) is a branch this test cannot enumerate, so it fails instead of
  // passing unseen.
  const shape = (body ?? []).map((st) => st.getText(sf).replace(/\s+/g, ''));
  const last = body?.[1];
  if (!body || body.length !== 2 || shape[0] !== 'constbinding=mcpRequestSessionContext(auth);' || !last || !ts.isReturnStatement(last) || !last.expression) {
    throw new Error(`refusedShareArm's body is no longer the binding declaration and one return: ${shape.join(' | ')}`);
  }
  ret = last.expression;
  const out: string[] = [];
  const flatten = (e: ts.Expression): void => {
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken) { flatten(e.left); flatten(e.right); }
    else out.push(e.getText(sf).replace(/\s+/g, ''));
  };
  flatten(ret);
  return out;
}

describe('hadron-internal#150 G2: every branch of refusedShareArm has a refused-context row', () => {
  it('the rows name exactly the branches the predicate states', () => {
    expect(refusedShareArmBranches().sort(), 'a branch added to refusedShareArm needs a row in `rows` and a test below').toEqual(Object.keys(rows).sort());
  });

  it('fails on a branch added as an early return, true or false, which the final return does not show (mutants of the guard)', () => {
    const live = readFileSync(join(ROOT, LIB), 'utf8');
    const decl = 'const binding = mcpRequestSessionContext(auth);';
    expect(live).toContain(decl);
    expect(() => refusedShareArmBranches(live.replace(decl, `${decl}\n  if (auth.clientId) return true;`))).toThrow(/no longer the binding declaration and one return/);
    expect(() => refusedShareArmBranches(live.replace(decl, `${decl}\n  if (auth.apiKeyId) return false;`))).toThrow(/no longer the binding declaration and one return/);
    // A bare `return` or a second `return <branches>` above the real one: the last return alone used to be read.
    expect(() => refusedShareArmBranches(live.replace(decl, `${decl}\n  return;`))).toThrow(/no longer the binding declaration and one return/);
    expect(() => refusedShareArmBranches(live.replace(decl, `${decl}\n  return !!auth.apiKeyId || !!auth.userId;`))).toThrow(/no longer the binding declaration and one return/);
    expect(() => refusedShareArmBranches(live.replace(decl, `${decl}\n  return !!auth.apiKeyId;\n`).replace(/\n  return /, `\n  return !!auth.userId;\n  return `))).toThrow(/no longer the binding declaration and one return/);
    expect(() => refusedShareArmBranches(live)).not.toThrow();
  });
});

describe('hadron-internal#150 G3: the wrapper refuses each refused shape and admits the grantee', { timeout: CASE_TIMEOUT }, () => {
  beforeEach(seedShare);

  const everyShape: Array<[string, string, Row[1], Row[2]]> = [
    ...Object.entries(rows).map(([branch, [what, make, lift]]) => [what, branch, make, lift] as [string, string, Row[1], Row[2]]),
    ...bindingShapes.map(([what, make, lift]) => [what, 'binding', make, lift] as [string, string, Row[1], Row[2]]),
  ];
  for (const [what, branch, make, lift] of everyShape) {
    it(`${what} (${branch}) is refused by the predicate and holds no share, read or write`, async () => {
      const auth = make();
      expect(refusedShareArm(auth)).toBe(true);
      expect(await granteeShareAccessFor(ctxOf(auth), shared)).toBe(false);
      expect(await granteeShareAccessFor(ctxOf(auth), shared, { requireWrite: true })).toBe(false);
      // Narrowed by userPrincipalOnly (the binding dropped, the refusal kept), it stays refused.
      expect(await granteeShareAccessFor(userPrincipalOnly(ctxOf(auth)), shared)).toBe(false);
    });

    it(`${what} (${branch}) is refused by that branch alone: lifting what it reads leaves the grantee's share held`, async () => {
      const lifted = lift(make());
      expect(refusedShareArm(lifted), 'another field the row sets also refuses it').toBe(false);
      expect(await granteeShareAccessFor(ctxOf(lifted), shared)).toBe(true);
    });
  }

  it('the grantee acting as themselves, and a context the server builds for the person, hold the share (control)', async () => {
    for (const ctx of [ctxOf(userKey(grantee)), { db, userId: grantee, roles: [] } as unknown as Context, userPrincipalOnly(ctxOf(userKey(grantee)))]) {
      expect(await granteeShareAccessFor(ctx, shared)).toBe(true);
      expect(await granteeShareAccessFor(ctx, shared, { requireWrite: true })).toBe(true);
    }
  });

  it('a context with no user, and a user with no share, hold none', async () => {
    expect(await granteeShareAccessFor({ db, roles: [] } as unknown as Context, shared)).toBe(false);
    expect(await granteeShareAccessFor(ctxOf(userKey(owner)), shared)).toBe(false);
  });
});

/**
 * #9641 (SECURITY P3 of #9639): `actsAsThemselves` asks two things of a caller, that the share arm does not refuse it (the G2/G3 rows
 * above pin every refusing branch) and that it holds a credential of a person: `signInCredential`, `apiKeyId` or a `portalHumanUserId`
 * equal to its user. Every row above fails a caller on the first half; none fails one on the second. A caller with a plain `userId`
 * and no credential, not a run and bound to nothing, is refused only by the credential half, so dropping that half leaves the file
 * green. The rows here are that caller on a memory its user holds a `writer` share of: the write gate and the MCP and run write doors
 * that ask it refuse it and write nothing, and each credential alone, with nothing else, admits (so the refusal is for the missing
 * credential and for nothing else).
 */
describe('#9641 the credential half of actsAsThemselves: a plain user id with no credential is refused the share arm\'s write doors', { timeout: CASE_TIMEOUT }, () => {
  const bare = (): AuthContext => ({ userId: grantee, clientId: `email:${grantee}@example.test`, roles: [], workerCredential: null });
  const credentials: ReadonlyArray<[what: string, extra: Partial<AuthContext>]> = [
    ['a sign-in credential', { signInCredential: true }],
    ['an API key', { apiKeyId: 'key-9641' }],
    ['the portal\'s own human principal', { portalHumanUserId: 'self' }],
  ];
  const withCredential = (extra: Partial<AuthContext>): AuthContext => ({ ...bare(), ...extra, ...(extra.portalHumanUserId === 'self' ? { portalHumanUserId: grantee } : {}) });
  let sharedUrn: string;

  beforeEach(async () => {
    await seedShare();
    sharedUrn = 'org150.example:shared';
    await db.node.create({ data: { id: generateId(), memoryId: shared.id, loc: 'probe', name: 'probe', content: 'sentinel9641' } });
  });

  it('the caller is no run and bound to nothing, so only the credential half can refuse it (the row fails for the missing credential alone)', () => {
    expect(refusedShareArm(bare())).toBe(false);
    expect(actsAsThemselves(bare())).toBe(false);
    // A credential that names someone else is no credential of this user.
    expect(actsAsThemselves({ ...bare(), portalHumanUserId: owner })).toBe(false);
    for (const [, extra] of credentials) expect(actsAsThemselves(withCredential(extra))).toBe(true);
  });

  it('canWriteToMemory refuses it, named or not, and admits each credential alone (control)', async () => {
    expect(await canWriteToMemory(db, bare(), shared.id, EXPLICIT_REF)).toBe(false);
    expect(await canWriteToMemory(db, bare(), shared.id)).toBe(false);
    expect(await canWriteToMemory(db, { ...bare(), portalHumanUserId: owner }, shared.id, EXPLICIT_REF)).toBe(false);
    for (const [what, extra] of credentials) expect(await canWriteToMemory(db, withCredential(extra), shared.id, EXPLICIT_REF), what).toBe(true);
  });

  // #9665 (SECURITY P3 of #9657): the third term. A credential flag on a caller with no user id is no person acting as
  // themselves: the type predicate promises a user id, and the gates behind it read `auth.userId` as a string. No other row
  // holds a credentialed caller with no user id, so dropping `!!auth.userId` left the file green.
  it('a credential flag with no user id is refused by actsAsThemselves and by canWriteToMemory (the userId term)', async () => {
    const { userId: _bare, ...noUser } = bare();
    for (const [what, extra] of credentials.filter(([, e]) => e.portalHumanUserId === undefined)) {
      const caller: AuthContext = { ...noUser, ...extra } as AuthContext;
      expect(refusedShareArm(caller), what).toBe(false);
      expect(actsAsThemselves(caller), what).toBe(false);
      expect(await canWriteToMemory(db, caller, shared.id, EXPLICIT_REF), what).toBe(false);
      expect(await canWriteToMemory(db, caller, shared.id), what).toBe(false);
    }
    // The portal's principal compares its human to the user id: with neither set, undefined must not equal undefined.
    const portal = { ...noUser } as AuthContext;
    expect(actsAsThemselves(portal)).toBe(false);
  });

  it('amalit_update_node over MCP refuses it and writes nothing; a sign-in credential alone writes (control)', async () => {
    const urn = `hrn:node:${sharedUrn}:probe`;
    const refused = await createTestableMcpServer(bare()).callTool('amalit_update_node', { urn, content: 'rewritten9641' });
    expect(refused).toMatchObject({ isError: true });
    expect(await db.node.findFirstOrThrow({ where: { memoryId: shared.id, loc: 'probe' }, select: { content: true } })).toEqual({ content: 'sentinel9641' });
    const created = await createTestableMcpServer(bare()).callTool('amalit_create_node', { urn: `hrn:node:${sharedUrn}:by-bare`, name: 'by bare' });
    expect(created).toMatchObject({ isError: true });
    expect(await db.node.count({ where: { memoryId: shared.id, loc: 'by-bare' } })).toBe(0);
    // The control: the same call as a sign-in credential, and nothing else changed, is written.
    const admitted = await createTestableMcpServer(withCredential({ signInCredential: true })).callTool('amalit_update_node', { urn, content: 'rewritten9641' });
    expect(admitted).not.toMatchObject({ isError: true });
    expect(await db.node.findFirstOrThrow({ where: { memoryId: shared.id, loc: 'probe' }, select: { content: true } })).toEqual({ content: 'rewritten9641' });
  });

  it('amalit_store_file, which asks the same gate with a caller built from its principal, refuses it: nothing is stored', async () => {
    const put = vi.spyOn(objectStore, 'putObject').mockResolvedValue(undefined as never);
    // The tool's caller is its principal's identity fields (`runGateAuth`); this principal is a person's, no run, no credential field.
    const run = { id: generateId(), organizationId: orgId, ownerUserId: null } as unknown as AppRun;
    const ctx = { db, run, principal: { db, ...bare() }, log: vi.fn() } as unknown as RunToolContext;
    await expect(amalitStoreFile.execute(ctx, { urn: emitNodeUrnV2(sharedUrn, 'by-bare'), filename: 'f.txt', content: 'x' })).rejects.toThrow(/Memory not writable/);
    expect(put).not.toHaveBeenCalled();
    expect(await db.node.count({ where: { memoryId: shared.id, loc: 'by-bare' } })).toBe(0);
    expect(await db.asset.count({ where: { memoryId: shared.id } })).toBe(0);
  });
});
