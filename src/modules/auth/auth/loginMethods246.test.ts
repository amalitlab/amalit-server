/**
 * hadron-internal#246: the login methods a verified login callback writes are ONE set. The JWT claim's type, the fresh
 * sign-in gate and the merge-consent approval read it from one constant, so a method added to one is added to all.
 */
import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { transportRateIdentity } from '../lib/rateLimit/identity.js';
import { beginUserMergeConsent, approveUserMergeConsent } from '../lib/userMergeConsent.js';
import { requireFreshPortalPerson } from '../lib/auth/freshPortalSignIn.js';
import { portalPersonCtx } from '../test/portalPerson.js';
import type { AuthRequest } from '../lib/auth/authRequest.js';
import { LOGIN_METHODS, isLoginMethod, type LoginMethod, type AmalitJwtPayload } from './jwt.js';

beforeEach(() => cleanDb(db));

const ACCEPTED = ['github', 'google', 'apple', 'email'];
/**
 * Values no login callback writes: each gate must refuse every one, so a gate that alone admits another method is caught.
 * `passkey` is listed because no callback writes it TODAY (a passkey confirms an act; it is not a sign-in). If a passkey
 * sign-in ever becomes a login method, this list and ACCEPTED need an edit with it: the test then fails on purpose, to say
 * the set changed.
 */
const OUTSIDE = ['dev', 'passkey'];
const code = async (p: Promise<unknown>) => p.then(() => 'NO_ERROR', (e) => ((e as { extensions?: { code?: string } }).extensions?.code) ?? String(e));

describe('hadron-internal#246: one set of login methods', () => {
  it('the set is exactly the four methods the login callbacks write', () => {
    expect([...LOGIN_METHODS]).toEqual(ACCEPTED);
    for (const m of ACCEPTED) expect(isLoginMethod(m), m).toBe(true);
    for (const m of ['dev', 'passkey', 'GitHub', '', 'toString', 1, null, undefined]) expect(isLoginMethod(m), String(m)).toBe(false);
  });

  it('the JWT claim\'s method type is that set', () => {
    expectTypeOf<LoginMethod>().toEqualTypeOf<NonNullable<AmalitJwtPayload['login']>['method']>();
    expectTypeOf<LoginMethod>().toEqualTypeOf<(typeof LOGIN_METHODS)[number]>();
  });

  // Read from the syntax tree, not the text: a comment, a renamed variable or a different spacing changes nothing here.
  it('no gate restates the list: the three places read the constant, and each gate refuses on exactly that guard', () => {
    const parse = (rel: string) => ts.createSourceFile(rel, readFileSync(new URL(rel, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const methodLiteral = (n: ts.Node) => (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && ACCEPTED.includes(n.text);
    /** Every node of the file outside the declaration of the constant itself. */
    const walk = (n: ts.Node, visit: (n: ts.Node) => void) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'LOGIN_METHODS') return;
      visit(n);
      ts.forEachChild(n, (c) => walk(c, visit));
    };
    for (const rel of ['./jwt.ts', '../lib/auth/freshPortalSignIn.ts', '../lib/userMergeConsent.ts']) {
      // A list is two or more of the method names together: in an array, a union type or a case list.
      const restated: string[] = [];
      walk(parse(rel), (n) => {
        const holders = ts.isArrayLiteralExpression(n) ? n.elements : ts.isUnionTypeNode(n) ? n.types.map((t) => (ts.isLiteralTypeNode(t) ? t.literal : t)) : ts.isCaseBlock(n) ? n.clauses.map((c) => (ts.isCaseClause(c) ? c.expression : c)) : [];
        if (holders.filter(methodLiteral).length >= 2) restated.push(n.getText().slice(0, 60));
      });
      expect(restated, rel).toEqual([]);
    }
    // Each gate's refusal is the guard and nothing else: the `if` that calls isLoginMethod(login.method) negated throws, and its
    // condition has nothing beside the refusals (a second condition could admit a method of its own).
    for (const rel of ['../lib/auth/freshPortalSignIn.ts', '../lib/userMergeConsent.ts']) {
      const guards: ts.IfStatement[] = [];
      walk(parse(rel), (n) => {
        if (!ts.isIfStatement(n)) return;
        const negatedCalls: ts.Node[] = [];
        const find = (c: ts.Node) => {
          if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken && ts.isCallExpression(c.operand)
            && ts.isIdentifier(c.operand.expression) && c.operand.expression.text === 'isLoginMethod' && c.operand.arguments.length === 1
            && c.operand.arguments[0]!.getText() === 'login.method') negatedCalls.push(c);
          ts.forEachChild(c, find);
        };
        find(n.expression);
        if (negatedCalls.length) guards.push(n);
      });
      expect(guards, rel).toHaveLength(1);
      const guard = guards[0]!;
      const throws = ts.isThrowStatement(guard.thenStatement) || (ts.isBlock(guard.thenStatement) && guard.thenStatement.statements.length === 1 && ts.isThrowStatement(guard.thenStatement.statements[0]!));
      expect(throws, `${rel}: the guard throws`).toBe(true);
      expect(guard.elseStatement, `${rel}: no else`).toBeUndefined();
      // The condition is a chain of refusals joined by `||`: no `&&` (which could let a case through) and no string of its own.
      const extras: string[] = [];
      const scan = (c: ts.Node) => {
        if (ts.isStringLiteralLike(c)) extras.push(c.text);
        if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) extras.push('&&');
        ts.forEachChild(c, scan);
      };
      scan(guard.expression);
      expect(extras, `${rel}: the guard's condition has no string and no &&`).toEqual([]);
    }
  });

  it.each(ACCEPTED)('the fresh sign-in gate accepts %s and refuses a method outside the set', async (method) => {
    const user = await db.user.create({ data: { handle: `lm246-${method}`, roles: ['READER'] } });
    expect(await requireFreshPortalPerson(await portalPersonCtx(db, user.id, { method: method as LoginMethod }) as never)).toBe(user.id);
    for (const other of OUTSIDE) {
      const outside = { ...(await portalPersonCtx(db, user.id)), login: { at: Date.now() - 60_000, method: other } };
      expect(await code(requireFreshPortalPerson(outside as never)), other).toBe('FRESH_SIGN_IN_REQUIRED');
    }
  });

  it.each(ACCEPTED)('the merge-consent approval accepts %s and refuses a method outside the set', async (method) => {
    const admin = await db.user.create({ data: { handle: 'lm246-admin', roles: ['ADMIN'] } });
    // #9068: an approving provider sign-in must be one the account holds. This source holds all three and none is strong
    // (no identity_provider), so every method in the set is enough for it.
    const source = await db.user.create({ data: { handle: 'lm246-source', githubId: 246_001, googleId: 'g-lm246', appleId: 'a-lm246' } });
    const target = await db.user.create({ data: { handle: 'lm246-target' } });
    const { proof } = await beginUserMergeConsent(db, source.id, target.id, admin.id, transportRateIdentity({ workerCredential: null, userId: admin.id }));
    const row = await db.userMergeConsent.findUniqueOrThrow({ where: { proofHash: createHash('sha256').update(proof).digest('hex') } });
    const ctx = (userId: string, m: string) => ({ workerCredential: null, db, userId, roles: ['READER'], login: { at: row.createdAt.getTime(), method: m } }) as unknown as AuthRequest;
    for (const other of OUTSIDE) expect(await code(approveUserMergeConsent(ctx(source.id, other), proof, source.id, target.id)), other).toBe('MERGE_CONSENT_REQUIRED');
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).sourceLoginAt).toBeNull();
    expect(await approveUserMergeConsent(ctx(source.id, method), proof, source.id, target.id)).toBe(true);
    expect((await db.userMergeConsent.findUniqueOrThrow({ where: { id: row.id } })).sourceLoginMethod).toBe(method);
  });
});
