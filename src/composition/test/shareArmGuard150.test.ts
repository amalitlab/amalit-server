/**
 * hadron-internal#150 (cor:acl:010:01 "Stays out", cor:acl:100:03): the share arm's refusal is structural at every GraphQL
 * door, not a convention each door keeps.
 *
 * - G1: no non-MCP source file names the raw `granteeShareAccess` (a call, an import, an alias of it, a member access). Its
 *   users are its own file, MCP's gate (behind `actsAsThemselves`) and `granteeShareAccessFor`, the one GraphQL way, which
 *   carries the refusal. A new door that asks the raw predicate fails here. It guards that function, not the idea: a door
 *   that reads `memoryShare` rows itself is for review and for the door tests of memoryShareDoors149.
 * - G2 (F8 of the #84 review): the rows below name every branch of `refusedShareArm` as the source states it. The body
 *   is exactly the `binding` declaration and one `return` of `||` branches; a branch added to that return without a row
 *   fails, a row for a branch no longer there fails, and so does any other statement in the body (an early return).
 * - G3: each row is refused by `refusedShareArm` and by `granteeShareAccessFor`, which still admits the grantee acting
 *   as themselves and a context the server builds for the person.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';
import { runAuthContext } from '../../modules/auth/lib/auth/runPrincipal.js';
import { refusedShareArm } from '../../modules/core/lib/auth/granteeShareAccess.js';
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
    if (ts.isIdentifier(n) && n.text === 'granteeShareAccess') {
      const fn = enclosingFunction(n);
      const inImport = ts.findAncestor(n, ts.isImportDeclaration) !== undefined;
      // An import of it under another name (`import { granteeShareAccess as raw }`) hides the later calls from this scan.
      const aliased = ts.isImportSpecifier(n.parent) && n.parent.propertyName === n && n.parent.name !== n;
      const inWrapper = rel === HELPERS && !aliased && (fn === 'granteeShareAccessFor' || inImport);
      // A type-only lookup of its signature (Parameters<typeof granteeShareAccess>) is no call.
      const inTypeof = ts.findAncestor(n, ts.isTypeQueryNode) !== undefined;
      if (!inWrapper && !inTypeof) uses.push(`${rel}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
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
function scanSource(skip: ReadonlySet<string>): { uses: string[]; visited: number } {
  const uses: string[] = [];
  let visited = 0;
  for (const full of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, full);
    if (skip.has(rel)) continue;
    visited++;
    let found = usesByFile.get(rel);
    if (!found) usesByFile.set(rel, found = rawPredicateUses(parse(rel), rel));
    uses.push(...found);
  }
  return { uses, visited };
}

describe('hadron-internal#150 G1: the raw share predicate has no GraphQL caller', () => {
  it('names granteeShareAccess only in its own file, in MCP\'s gate and inside granteeShareAccessFor', () => {
    const { uses, visited } = scanSource(new Set([LIB, MCP_GATE]));
    // A positive control: a scan that visits nothing, or skips more than it should, would pass on an empty list.
    expect(visited, 'the scan walked the source tree').toBeGreaterThan(300);
    expect(uses, 'ask granteeShareAccessFor(ctx, memory, opts) instead').toEqual([]);
  }, SCAN_TIMEOUT);

  it('lifting the MCP gate\'s exemption makes the scan report it (a positive control)', () => {
    const { uses } = scanSource(new Set([LIB]));
    expect(uses.some((u) => u.startsWith(MCP_GATE))).toBe(true);
    expect(uses.every((u) => u.startsWith(MCP_GATE))).toBe(true);
  }, SCAN_TIMEOUT);

  it('the scan sees an aliased import in the helpers, a call through a namespace and a new export (mutants of the guard)', () => {
    const at = (text: string) => rawPredicateUses(parseText(HELPERS, text), HELPERS);
    expect(at(`import { granteeShareAccess, refusedShareArm } from './x.js';`)).toEqual([]);
    expect(at(`import { granteeShareAccess as raw } from './x.js';`)).toHaveLength(1);
    expect(at(`import * as g from './x.js'; export const f = () => g.granteeShareAccess();`)).toHaveLength(1);
    expect(at(`import { granteeShareAccess } from './x.js'; export { granteeShareAccess };`)).toHaveLength(1);
    expect(at(`import { granteeShareAccess } from './x.js'; export const door = () => granteeShareAccess();`)).toHaveLength(1);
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

/**
 * One row per branch of `refusedShareArm`, keyed by the branch's source text (whitespace removed), each a caller the
 * branch alone refuses.
 */
const rows: Readonly<Record<string, readonly [string, () => AuthContext]>> = {
  '!!auth.appKeyId': ['an App key carrying the grantee', () => userKey(grantee, { appKeyId: generateId() })],
  '!!auth.impersonation': ['an impersonation of the grantee', () => userKey(grantee, {
    // The real shape (ImpersonationContext), so a renamed field fails to compile instead of passing on truthiness.
    impersonation: { sessionId: generateId(), actorUserId: owner, orgId, expiresAt: new Date(Date.now() + 3_600_000) },
  })],
  'isRunPrincipal(auth)': ['a run for the grantee', () => runAuthContext({ id: generateId(), appId: generateId(), userId: grantee, organizationId: orgId })],
  '!!binding.sessionId': ['a session bound at init', () => userKey(grantee, { sessionId: generateId() })],
  'binding.sessionBindingRefused===true': ['a refused binding', () => userKey(grantee, { sessionBindingRefused: true })],
};

/** Other shapes `refusedShareArm` refuses through the same binding branches (`mcpRequestSessionContext` derives them). */
const bindingShapes: ReadonlyArray<readonly [string, () => AuthContext]> = [
  ['a session bound per request', () => userKey(grantee, { requestSession: { sessionId: generateId(), refused: false } } as Partial<AuthContext>)],
  ['a binding refused per request', () => userKey(grantee, { requestSession: { sessionId: undefined, refused: true } } as unknown as Partial<AuthContext>)],
];

/** The operands of `refusedShareArm`'s return, as the source writes them. */
function refusedShareArmBranches(text?: string): string[] {
  const sf = text === undefined ? parse(LIB) : parseText(LIB, text);
  let ret: ts.Expression | undefined;
  const others: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'refusedShareArm') {
      for (const st of n.body!.statements) {
        if (ts.isReturnStatement(st)) ret = st.expression;
        else others.push(st.getText(sf).replace(/\s+/g, ''));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // The one statement besides the return reads the session binding; any other (an `if (...) return`) is a branch this
  // test cannot enumerate, so it fails instead of passing unseen.
  if (others.length !== 1 || others[0] !== 'constbinding=mcpRequestSessionContext(auth);') {
    throw new Error(`refusedShareArm's body is no longer the binding declaration and one return: ${others.join(' | ')}`);
  }
  const out: string[] = [];
  const flatten = (e: ts.Expression): void => {
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken) { flatten(e.left); flatten(e.right); }
    else out.push(e.getText(sf).replace(/\s+/g, ''));
  };
  flatten(ret!);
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
    expect(() => refusedShareArmBranches(live)).not.toThrow();
  });
});

describe('hadron-internal#150 G3: the wrapper refuses each refused shape and admits the grantee', { timeout: CASE_TIMEOUT }, () => {
  beforeEach(async () => {
    await cleanDb(db);
    orgId = (await db.organization.create({ data: { id: generateId(), name: 'org', urn: 'org150.example' } })).id;
    [owner, grantee] = await Promise.all(['owner150', 'grantee150'].map(async (handle) => (await db.user.create({ data: { handle } })).id));
    for (const userId of [owner, grantee]) await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'READER' } });
    shared = await db.memory.create({
      data: { id: generateId(), urn: 'org150.example:shared', name: 'shared', class: 'personal', userId: owner, organizationId: orgId },
      select: { id: true, organizationId: true, class: true, userMemoryOfAgentId: true },
    });
    await db.memoryShare.create({ data: { memoryId: shared.id, granteeId: grantee, grantorId: owner, role: 'writer' } });
  });

  const everyShape: Array<[string, string, () => AuthContext]> = [
    ...Object.entries(rows).map(([branch, [what, make]]) => [what, branch, make] as [string, string, () => AuthContext]),
    ...bindingShapes.map(([what, make]) => [what, 'binding', make] as [string, string, () => AuthContext]),
  ];
  for (const [what, branch, make] of everyShape) {
    it(`${what} (${branch}) is refused by the predicate and holds no share, read or write`, async () => {
      const auth = make();
      expect(refusedShareArm(auth)).toBe(true);
      expect(await granteeShareAccessFor(ctxOf(auth), shared)).toBe(false);
      expect(await granteeShareAccessFor(ctxOf(auth), shared, { requireWrite: true })).toBe(false);
      // Narrowed by userPrincipalOnly (the binding dropped, the refusal kept), it stays refused.
      expect(await granteeShareAccessFor(userPrincipalOnly(ctxOf(auth)), shared)).toBe(false);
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
