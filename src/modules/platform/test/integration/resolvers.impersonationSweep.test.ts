/**
 * #876 cross-cutting guard — keeps the impersonation sweep from rotting.
 *
 * The security review's root finding was a CLASS, not four instances: a
 * resolver that authorizes on `ctx.userId` as an owner/creator grants an
 * impersonated session identity-scoped access unless it also consults
 * `ctx.impersonation`. Fixing the known ones is a snapshot; this test is what
 * makes the rule stick.
 *
 * The check is deliberately coarse — file-level, not line-level — because a
 * precise one would be brittle. If a read module grows an identity predicate,
 * that FILE must also mention `ctx.impersonation` somewhere. That forces a
 * conscious decision (guard it, or add it to the allowlist below with a
 * reason) instead of the surface leaking silently, which is exactly how all
 * four #876 bypasses shipped.
 *
 * This cannot prove the guard is in the RIGHT place — only that the module's
 * author considered impersonation at all. The per-surface assertions in
 * resolvers.impersonation.test.ts are the real behavioural proof.
 *
 * KNOWN BLIND SPOT, stated because this file otherwise reads as broader
 * coverage than it has (#1094). A SHARED PREDICATE in a module that already
 * mentions `ctx.impersonation` is invisible here: `resolvers.helpers.ts`
 * mentions it a dozen times, so `isAppParticipant` shipped with an unguarded
 * AppMember arm and this sweep stayed green — the fifth #876 instance, and the
 * first inside a predicate rather than a resolver. Making the check line-level
 * would catch it and is exactly the brittleness rejected above, so the coverage
 * for that class is behavioural instead: a case per PREDICATE in
 * resolvers.impersonation.test.ts (see the #1094 block), not per module.
 * When you add a shared authorization predicate, that is where it belongs —
 * a green run here says nothing about it.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { absDirsOf } from '../../../../shared/test/layout.js';
import { join } from 'path';
import ts from 'typescript';


/**
 * Predicates that authorize/filter on the caller's identity as an owner or
 * creator — the shape that silently re-points at the target under
 * impersonation. (`organizationId: ..., userId: ctx.userId` membership lookups
 * are org-derived and safe, so the bare-`userId` pattern is matched only when
 * it is not part of a membership where-clause; the file-level granularity
 * makes that distinction unnecessary in practice.)
 */
const IDENTITY_PREDICATES = [
  /ownerUserId:\s*ctx\.userId/,
  /createdBy:\s*ctx\.userId/,
  /granteeId:\s*ctx\.userId/,
  /grantedByUserId:\s*ctx\.userId/,
  /principalId\s*=\s*ctx\.userId/,
  /uploadedBy:\s*ctx\.userId/,
];

/**
 * `resolvers.mutation.*` is skipped categorically: the read-only plugin
 * rejects every mutation for an impersonated session, so an identity
 * predicate there is unreachable rather than merely unguarded.
 */
const MUTATION_MODULE = /^resolvers\.mutation\./;

/**
 * Mixed read/write modules whose identity predicates are audit-actor STAMPS
 * on writes (`createdBy` in a `data` payload — recording who acted) rather
 * than read authorization (`createdBy` in a `where` clause — filtering by
 * creator). The stamps sit on mutations the plugin blocks, and each module's
 * READ paths are org-gated via requireOrgRole / requireOwnerOrOrgRole, which
 * the feature narrowed. Each entry needs a reason: an empty allowlist would
 * be ideal, but an explicit justified one beats a silently wrong rule.
 */
const ALLOWLIST: Record<string, string> = {
  'resolvers.agentTask.ts':
    'every task write runs inTaskWriteTx, which re-runs requireWritable on the transaction client; requireWritable refuses ctx.impersonation and lives in platform/appAccessGate.ts since #6881 (typeDefs.refusalDescriptions2325 pins both), so this file no longer names it; task reads gate on participation (resolveTaskActor, same file) or the App key, never on a bare identity predicate',
  'resolvers.appRun.ts':
    'createdBy is an audit-actor stamp on run writes (plugin-blocked); appRuns/appRun/latestAppRun reads are org-gated; quotaCounters/setQuotaLimit refuse an impersonated session on a person-owned App and on userRef (#5074)',
  'resolvers.metering.ts':
    'createdBy is an audit-actor stamp on grantCredits/adjustCredits/setAiModelPrice (platform-admin or BILLING mutations); organization ledger reads are org-derived, and a person\'s ledger reads go through requirePersonRecordRead, which refuses an impersonated session first (#5014)',
  'resolvers.helpers.agentInstall.ts':
    'createdBy is an audit-actor stamp in the data of two install writes (the app_agents row and the action-register rows), never a where clause; the file has no read keyed on the caller, and its install and uninstall cores are called only by the four install mutations in resolvers.mutation.app.ts (plugin-blocked). The code moved here unchanged from core resolvers.helpers.ts (#6153), where this file-level sweep could not see it',
};

/**
 * #6191: every identity-predicate hit in a source file, classified from the parsed tree and matched to the original text by
 * position. A hit is a regex match in the file's own text. If the match lies inside a property assignment (judged on its
 * original source span, so an intervening comment or reflow changes nothing), it is classed by the call that receives it,
 * the index of the argument and the property path: `tx.appAgent.create#arg0.data.createdBy`,
 * `ensureInstallRegisterRows#arg2.createdBy`. The path is accepted only through object literals and property assignments all
 * the way to that argument; any other node on the way (a function, a spread, a conditional, a call) makes the class
 * `<call>#(via <node kind>)`, so a stamp behind an expression never equals a pinned class. A match outside every property
 * is `(not a property)`, and each match is judged on its own span, so hits cannot cancel against one another.
 */
const IDENTITY_PREDICATE_GLOBAL = new RegExp(IDENTITY_PREDICATES.map((re) => `(?:${re.source})`).join('|'), 'g');
export function classifyIdentityHits(source: string): string[] {
  const file = ts.createSourceFile('hit.ts', source, ts.ScriptTarget.Latest, true);
  const properties: Array<{ start: number; end: number; cls: string }> = [];
  const classify = (node: ts.PropertyAssignment): string => {
    const path = [node.name.getText(file)];
    let call = 'none', arg = '';
    let child: ts.Node = node;
    for (let up: ts.Node | undefined = node.parent; up; child = up, up = up.parent) {
      if (ts.isCallExpression(up)) {
        call = up.expression.getText(file);
        const index = up.arguments.findIndex((a) => a === child);
        return index < 0 ? `${call}#(callee)` : `${call}#arg${index}.${path.join('.')}`;
      }
      if (ts.isObjectLiteralExpression(up)) continue;
      if (ts.isPropertyAssignment(up)) { path.unshift(up.name.getText(file)); continue; }
      return `${ts.SyntaxKind[up.kind]}#(via ${ts.SyntaxKind[up.kind]})`;
    }
    return `${call}#${arg}`;
  };
  const visit = (node: ts.Node) => {
    // Detected from the tree (name and initializer, so a comment or reflow inside the property cannot hide it), then
    // credited with every text match inside its own span.
    if (ts.isPropertyAssignment(node) && !ts.isObjectLiteralExpression(node.initializer)
        && IDENTITY_PREDICATES.some((re) => re.test(`${node.name.getText(file)}: ${node.initializer.getText(file)}`))) {
      properties.push({ start: node.getStart(file), end: node.getEnd(), cls: classify(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const classes: string[] = properties.map((p) => p.cls);
  // Each text match is judged on its own span: inside a detected property it is that property's; anywhere else it is not a
  // property. Positions, not counts, so one hit can never cancel another.
  for (const match of source.matchAll(IDENTITY_PREDICATE_GLOBAL)) {
    const at = match.index ?? 0;
    if (!properties.some((p) => at >= p.start && at < p.end)) classes.push('(not a property)');
  }
  return classes.sort();
}

/**
 * #6191: an allowlist entry covers a whole file, so a caller-keyed read added to it later would pass the sweep unseen.
 * A file listed here is allowlisted for exactly these classified hits (see classifyIdentityHits). Add one only if it is
 * another write stamp.
 */
const PINNED_HITS: Record<string, string[]> = {
  'resolvers.helpers.agentInstall.ts': ['ensureInstallRegisterRows#arg2.createdBy', 'tx.appAgent.create#arg0.data.createdBy'],
};

describe('#876 — identity-keyed resolver modules must consider impersonation', () => {
  // One entry per FILE, never per file name: two schema folders may hold a file of the same name (the composition's
  // and auth's `resolvers.types.ts` and `resolvers.ts`, amalit-server#6153), and a list keyed by name would sweep
  // one of them and skip the other without a word.
  const swept: Array<{ file: string; path: string }> = [];
  for (const dir of absDirsOf('api/graphql/schema')) {
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.ts') && !file.endsWith('.test.ts') && !MUTATION_MODULE.test(file)) swept.push({ file, path: join(dir, file) });
    }
  }
  swept.sort((a, b) => a.path.localeCompare(b.path));
  const files = swept.map((entry) => entry.file);

  const offenders: { file: string; predicate: string }[] = [];
  for (const { file, path } of swept) {
    if (file in ALLOWLIST) continue;
    const source = readFileSync(path, 'utf8');
    const hit = IDENTITY_PREDICATES.find((re) => re.test(source));
    if (hit && !source.includes('ctx.impersonation')) {
      offenders.push({ file: path.slice(path.indexOf('/src/') + 1), predicate: String(hit) });
    }
  }

  it('every module with an owner/creator identity predicate consults ctx.impersonation', () => {
    expect(
      offenders,
      offenders.length === 0
        ? ''
        : `These modules authorize on the caller's identity but never mention ctx.impersonation, ` +
          `so an impersonated session would be authorized as the TARGET (#876):\n` +
          offenders.map((o) => `  - ${o.file} (matched ${o.predicate})`).join('\n') +
          `\n\nGuard the surface (see resolvers.query.chat.ts) or add it to ALLOWLIST with a reason.`,
    ).toEqual([]);
  });

  it('#6191: a pinned allowlist entry covers only its listed identity-predicate lines', () => {
    for (const [file, pinned] of Object.entries(PINNED_HITS)) {
      expect(Object.keys(ALLOWLIST), `pinned file is not allowlisted: ${file}`).toContain(file);
      const paths = swept.filter((entry) => entry.file === file).map((entry) => entry.path);
      expect(paths, `pinned file is not under a swept schema folder: ${file}`).toHaveLength(1);
      const hits = classifyIdentityHits(readFileSync(paths[0], 'utf8'));
      expect(hits, `${file}: identity-predicate hits differ from the pinned write stamps`).toEqual([...pinned].sort());
    }
  });

  it('the allowlist stays justified (every entry names a real file and a reason)', () => {
    for (const [file, reason] of Object.entries(ALLOWLIST)) {
      expect(files, `allowlisted file no longer exists: ${file}`).toContain(file);
      // The allowlist names a file by its name alone, so the name must be one file: a second file of that name in
      // another module's schema folder would be exempted by a reason written for the first.
      expect(files.filter((f) => f === file), `allowlisted name is not exactly one file: ${file}`).toHaveLength(1);
      expect(reason.length, `allowlist entry ${file} needs a reason`).toBeGreaterThan(10);
    }
  });

  it('sweeps every file of every schema folder, also two files of one name in two folders (#6153)', () => {
    const paths = swept.map((entry) => entry.path.slice(entry.path.indexOf('/src/') + 1));
    expect(new Set(paths).size).toBe(paths.length);
    for (const path of [
      'src/composition/api/graphql/schema/resolvers.types.ts',
      'src/modules/auth/api/graphql/schema/resolvers.types.ts',
      'src/composition/api/graphql/schema/resolvers.ts',
      'src/modules/auth/api/graphql/schema/resolvers.ts',
    ]) {
      expect(paths, path).toContain(path);
    }
    // The composition's file is the one with identity predicates today; it passes because it consults impersonation,
    // not because a file of the same name was read in its place.
    const composition = readFileSync(swept.find((entry) => entry.path.endsWith('/composition/api/graphql/schema/resolvers.types.ts'))!.path, 'utf8');
    expect(IDENTITY_PREDICATES.some((re) => re.test(composition))).toBe(true);
    expect(composition).toContain('ctx.impersonation');
  });
});

// #3999: the request id is a polling capability only for its person requester; no actor envelope may borrow it.
describe('#3999 secret request query actor sweep', () => {
  it('answers null to impersonation, App keys and on-behalf-of runs before any data lookup', async () => {
    const { secretChangeQueries } = await import('../../api/graphql/schema/resolvers.secretChanges.js');
    const previous = process.env.PASSKEY_SIGNING_ENABLED;
    process.env.PASSKEY_SIGNING_ENABLED = 'true';
    try {
      for (const actor of [{ userId: 'person', impersonation: {} }, {}, { userId: 'person', clientId: 'run:synthetic' }, { userId: 'person', appKeyId: 'synthetic-key' }]) {
        const ctx = { ...actor, db: {} } as any;
        expect(await secretChangeQueries.secretChangeRequest({}, { id: 'known-or-missing' }, ctx)).toBeNull();
      }
    } finally { process.env.PASSKEY_SIGNING_ENABLED = previous; }
  });
});

describe('#6191 classifyIdentityHits', () => {
  const stamp = 'createdBy: ctx.userId ?? ctx.appId ?? ctx.clientId ?? null';
  const write = `async function f(tx: any, ctx: any) { await tx.appAgent.create({ data: { ${stamp} } }); await register(tx, { ${stamp} }); }`;
  it('classes a write stamp by its call, argument index and property path', () => {
    expect(classifyIdentityHits(write)).toEqual(['register#arg1.createdBy', 'tx.appAgent.create#arg0.data.createdBy']);
  });
  it('is not moved by blank lines, comments or a reflow', () => {
    const edited = write.replace(/\{ /g, '{\n\n  // note\n  ').replace(/ \}/g, '\n}');
    expect(classifyIdentityHits(edited)).toEqual(classifyIdentityHits(write));
  });
  it('changes when a stamp moves into a read\'s where', () => {
    const moved = `async function f(tx: any, ctx: any) { await tx.appAgent.create({ data: { ${stamp} } }); await tx.node.findMany({ where: { ${stamp} } }); }`;
    expect(classifyIdentityHits(moved)).toEqual(['tx.appAgent.create#arg0.data.createdBy', 'tx.node.findMany#arg0.where.createdBy']);
  });
  it('changes when the stamp moves to another argument of the same call', () => {
    const moved = write.replace('register(tx, {', 'register(tx, 0, {');
    expect(classifyIdentityHits(moved)).toEqual(['register#arg2.createdBy', 'tx.appAgent.create#arg0.data.createdBy']);
  });
  it('does not equal a pinned class when the stamp sits behind an expression (an uncalled function in a spread)', () => {
    const behind = `async function f(tx: any, ctx: any) { await tx.appAgent.create({ data: { ...(() => ({ ${stamp} })) } }); await register(tx, { ${stamp} }); }`;
    expect(classifyIdentityHits(behind)).not.toContain('tx.appAgent.create#arg0.data.createdBy');
    expect(classifyIdentityHits(behind)).toContain('register#arg1.createdBy');
    const named = `async function f(tx: any, ctx: any) { await tx.appAgent.create({ data: { unused: () => ({ ${stamp} }) } }); }`;
    expect(classifyIdentityHits(named)).not.toContain('tx.appAgent.create#arg0.data.createdBy');
  });
  it('a reformatted stamp (a comment inside) beside a separate hit on the same line does not cancel it', () => {
    const src = `await register(tx, { createdBy: /*\n*/ ctx.userId ?? ctx.appId ?? ctx.clientId ?? null }); const principalId = ctx.userId;`;
    expect(classifyIdentityHits(src)).toEqual(['(not a property)', 'register#arg1.createdBy']);
    const same = `const principalId = ctx.userId; await register(tx, { createdBy: /*\n*/ ctx.userId ?? null });`;
    expect(classifyIdentityHits(same)).toEqual(['(not a property)', 'register#arg1.createdBy']);
  });
  it('replacing the stamp with another identity predicate gives exactly that class and keeps the other', () => {
    expect(classifyIdentityHits(write.replace(stamp, 'uploadedBy: ctx.userId')))
      .toEqual(['register#arg1.createdBy', 'tx.appAgent.create#arg0.data.uploadedBy'].sort());
  });
  it('counts a hit that is not a property', () => {
    expect(classifyIdentityHits('const principalId = ctx.userId;')).toEqual(['(not a property)']);
  });
  it('does not let a non-property hit cancel against stamps put on one line', () => {
    const oneLine = `await tx.appAgent.create({ data: { ${stamp} } }); await register(tx, { ${stamp} });\nconst principalId = ctx.userId;`;
    expect(classifyIdentityHits(oneLine)).toEqual(['(not a property)', 'register#arg1.createdBy', 'tx.appAgent.create#arg0.data.createdBy']);
  });
});
