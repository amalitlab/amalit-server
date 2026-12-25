/**
 * #7240 (BLIND AT0.14313.1.14 F2): a coverage check on every writer that could give an organization's OWNER role. It lists
 * each write to `org_members` or `user_invitations` in `src`, `scripts` and `prisma/*.ts` (tests and `test/` folders left
 * out), keyed by file and the nearest NAMED enclosing function, parsed with the TypeScript compiler so a comment that names a
 * writer is not a site. Each must have an entry below: either the door calls `confirmActOrStage(…, 'OWNER_GRANT', …)`
 * (hrn:node:hadronmemory.com:specs:cor:aut:040, #6560), or the entry says why it is exempt. A new writer with neither fails,
 * and so does an entry whose writer is gone. The start list is #7225 comment 7861626173.
 *
 * Each entry also pins how many writes it holds (`writes`), so a new OWNER write inside an already-listed function, or
 * a second function of the same name in one file, fails here. The check does NOT show that the gate dominates the write: a
 * gated entry only has to call `confirmActOrStage(…, 'OWNER_GRANT', …)` somewhere in its function.
 *
 * Seen: `x.orgMember.<write>(` / `x.userInvitation.<write>(` whatever `x` is, a nested relation write under `members`,
 * `memberships`, `invitations` or `sentInvitations`, and raw SQL that inserts into or updates either table. Not seen: a
 * destructured delegate, SQL built from pieces at run time.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

type Entry = ({ gate: 'OWNER_GRANT' } | { exempt: string }) & { writes: number };
const ORG = 'src/modules/auth/api/graphql/schema/resolvers.mutation.org.ts';
const CANNOT = 'cannot set OWNER: ';

/** Every writer, and how it stands. The reasons are what a reviewer checks when the list changes. */
const WRITERS: Record<string, Entry> = {
  [`${ORG}#createUserInvitation`]: { gate: 'OWNER_GRANT', writes: 1 },
  [`${ORG}#addOrgMember`]: { gate: 'OWNER_GRANT', writes: 2 },
  [`${ORG}#updateOrgMember`]: { gate: 'OWNER_GRANT', writes: 1 },
  // QQV = A (hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QQV): accepting carries the role of an invitation
  // whose creation is gated; an OWNER invitation created before the deploy, or while a passkey switch was off, is accepted
  // as grandfathered.
  [`${ORG}#acceptInvitation`]: { exempt: 'carries a gated invitation\'s role; older OWNER invitations grandfathered per QQV = A', writes: 2 },
  [`${ORG}#createOrganization`]: { exempt: 'not a grant to another person: the creator owns their own new organization', writes: 1 },
  // QQW = A (hrn:node:hadronmemory.com:hadron-dev-team-shared:questions:QQW).
  'src/modules/auth/controller/operations/mergeUsers.ts#runMergeTxn': { exempt: 'out of scope per QQW = A: OWNER carried between one person\'s two accounts (the merge\'s starter plus both accounts\' fresh-login consent, #8145); its user_invitations write only retargets sender and new user', writes: 3 },
  [`${ORG}#inviteUser`]: { exempt: `${CANNOT}an invitation to no organization, as READER`, writes: 1 },
  [`${ORG}#removeOrgMember`]: { exempt: `${CANNOT}sets deletedAt only`, writes: 1 },
  'src/modules/auth/controller/operations/deleteUser.ts#runDeletionTxn': { exempt: `${CANNOT}soft-deletes the deleted person's memberships`, writes: 1 },
  'src/modules/auth/lib/auth/revokeOrgInvitations.ts#revokeOrgInvitationsByIssuer': { exempt: `${CANNOT}revokes invitations`, writes: 1 },
  'src/modules/auth/lib/auth/revokeOrgInvitations.ts#revokeAllOrgInvitations': { exempt: `${CANNOT}revokes invitations`, writes: 1 },
  'src/modules/platform/controller/operations/ensureAppMember.ts#requireOwnerIsOrgMember': { exempt: `${CANNOT}SET id = id, a row lock`, writes: 1 },
  'scripts/e2e/seed.ts#seed': { exempt: 'not a runtime path: the disposable E2E stack\'s seed', writes: 1 },
  'prisma/seed.ts#main': { exempt: 'not a runtime path: the dev database seed', writes: 1 },
  'src/modules/platform/lib/grants/branchReadFixtures5982.ts#alicesMemory': { exempt: 'not a runtime path: a test fixture', writes: 1 },
  'src/modules/platform/lib/grants/triggerGrantFixtures3483.ts#seedTriggerWorld': { exempt: 'not a runtime path: a test fixture', writes: 1 },
};

const REPO_ROOT = process.cwd();
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'generated' || entry === 'node_modules' || entry === 'test' || entry === 'migrations') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|mts|mjs)$/.test(entry) && !/\.test\.[mc]?ts$/.test(entry) && !entry.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

const WRITE_METHODS = new Set(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert']);
const MODELS = new Set(['orgMember', 'userInvitation']);
const RELATIONS = new Set(['members', 'memberships', 'invitations', 'sentInvitations']);
const NESTED_WRITES = new Set([...WRITE_METHODS, 'connectOrCreate']);
const SQL = /\b(INSERT\s+INTO|UPDATE)\s+"?(org_members|user_invitations)\b/i;

const isFunctionLike = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);
function nameOf(n: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
  if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
    if (ts.isFunctionExpression(n) && n.name) return n.name.getText();
    const p = n.parent;
    if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return p.name.getText();
  }
  return null;
}
/** The nearest named enclosing function, through callbacks and transaction bodies; `<module>` at top level. */
function enclosing(n: ts.Node): ts.FunctionLikeDeclaration | null {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (isFunctionLike(p) && nameOf(p) !== null) return p;
  return null;
}

function isWrite(n: ts.Node): boolean {
  if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && WRITE_METHODS.has(n.expression.name.text)) {
    const target = n.expression.expression;
    if (ts.isPropertyAccessExpression(target) && MODELS.has(target.name.text)) return true;
  }
  if (ts.isPropertyAssignment(n) && RELATIONS.has(n.name.getText()) && ts.isObjectLiteralExpression(n.initializer)) {
    return n.initializer.properties.some((p) => p.name !== undefined && NESTED_WRITES.has(p.name.getText()));
  }
  if (ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n) || ts.isStringLiteral(n)) return SQL.test(n.getText());
  return false;
}

/** Does `fn` call `confirmActOrStage` with the literal act `OWNER_GRANT`? */
function callsOwnerGate(fn: ts.Node): boolean {
  let hit = false;
  const visit = (n: ts.Node) => {
    if (hit) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'confirmActOrStage' &&
        n.arguments.some((a) => ts.isStringLiteral(a) && a.text === 'OWNER_GRANT')) { hit = true; return; }
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return hit;
}

function scan(): Map<string, { gated: boolean; lines: number[] }> {
  const sites = new Map<string, { gated: boolean; lines: number[] }>();
  const files = [...walk(join(REPO_ROOT, 'src')), ...walk(join(REPO_ROOT, 'scripts')),
    ...readdirSync(join(REPO_ROOT, 'prisma')).filter((f) => f.endsWith('.ts')).map((f) => join(REPO_ROOT, 'prisma', f))];
  for (const full of files) {
    const text = readFileSync(full, 'utf8');
    if (!/orgMember|userInvitation|org_members|user_invitations|members|invitations/i.test(text)) continue;
    const file = relative(REPO_ROOT, full).replace(/\\/g, '/');
    const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (isWrite(n)) {
        const fn = enclosing(n);
        const key = `${file}#${fn ? nameOf(fn) : '<module>'}`;
        const site = sites.get(key) ?? { gated: fn !== null && callsOwnerGate(fn), lines: [] };
        site.lines.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
        sites.set(key, site);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return sites;
}

describe('#7240 every writer that could give an organization\'s OWNER role is gated or named as exempt', () => {
  const sites = scan();

  it('finds the writers of the start list (the scan works)', () => {
    for (const key of [`${ORG}#addOrgMember`, `${ORG}#acceptInvitation`, 'src/modules/auth/controller/operations/mergeUsers.ts#runMergeTxn']) {
      expect(sites.has(key), key).toBe(true);
    }
  });

  it('a writer with no entry fails: gate it with confirmActOrStage(…, \'OWNER_GRANT\', …) or add an entry saying why it is exempt', () => {
    const unlisted = [...sites.keys()].filter((k) => !(k in WRITERS)).map((k) => `${k} (lines ${sites.get(k)!.lines.join(', ')})`);
    expect(unlisted).toEqual([]);
  });

  it('every gated entry calls confirmActOrStage with OWNER_GRANT in its own function', () => {
    const ungated = Object.entries(WRITERS).filter(([k, e]) => 'gate' in e && sites.has(k) && !sites.get(k)!.gated).map(([k]) => k);
    expect(ungated).toEqual([]);
  });

  it('the number of writes of each entry is pinned: a new write inside an exempt or gated function fails, two same-named functions in one file cannot hide one', () => {
    const counts = Object.fromEntries(Object.keys(WRITERS).filter((k) => sites.has(k)).map((k) => [k, sites.get(k)!.lines.length]));
    expect(counts).toEqual(Object.fromEntries(Object.entries(WRITERS).filter(([k]) => sites.has(k)).map(([k, e]) => [k, e.writes])));
  });

  it('no entry outlives its writer', () => {
    expect(Object.keys(WRITERS).filter((k) => !sites.has(k))).toEqual([]);
  });
});
