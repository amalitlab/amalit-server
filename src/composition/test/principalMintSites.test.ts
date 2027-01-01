/**
 * amalit-server#8925 (S3c) — the guard of the registry epic's thirteen mint sites: no principal is minted outside a place that
 * is wrapped by the claim wrapper (`withClaimedRoot`, `confirmClaimInTx`), or listed here as still to be wrapped. It reads the
 * source, as the other structure tests of this repository do.
 *
 * A new call of `mintPrincipal(`, `ensureUserPrincipal(` or `ensureOrgPrincipal(` in a file that is not listed, or one more call
 * in a listed file than its line says, fails. `mintTemporaryPrincipal(` has NO line: until temporary handles are built and wrapped
 * (S5, deferred), any call of it fails. A direct `principal.create(` outside `mintPrincipal.ts` fails too.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..', '..');

/** One line per file: how many calls it holds, which slice wrapped them (or "not yet"). */
export const WRAPPED_SITES: Array<{ file: string; calls: number; note: string }> = [
  { file: 'src/modules/auth/auth/google.ts', calls: 1, note: 'S3a: Google sign-up' },
  { file: 'src/modules/auth/auth/apple.ts', calls: 1, note: 'S3a: Apple sign-up' },
  { file: 'src/modules/auth/auth/userProvision.ts', calls: 3, note: 'S3a: GitHub sign-up, email sign-up, and the email path\'s island mint for an existing user' },
  { file: 'src/modules/auth/lib/userHandle.ts', calls: 2, note: 'S3c: ensureUserHandle, common and rare path' },
  { file: 'src/modules/auth/api/graphql/schema/resolvers.mutation.org.ts', calls: 2, note: 'S3c: createAppUser; S4 (#8926): organization create (the handle and organization renames moved to the two files below, #8927)' },
  { file: 'src/modules/auth/lib/user/renameUserHandle.ts', calls: 1, note: '#8927: the local half of a handle rename, called by updateMyProfile and by the open-claims recovery' },
  { file: 'src/modules/auth/lib/org/renameOrganizationRoot.ts', calls: 1, note: '#8927: the local half of an organization rename, called by updateOrganization and by the open-claims recovery' },
  { file: 'src/modules/auth/admin/mint-bootstrap-token.ts', calls: 1, note: 'S3c: mintServiceUser' },
  { file: 'src/modules/platform/api/graphql/schema/resolvers.mutation.session.ts', calls: 1, note: 'S3c: startAgentSession implicit end user' },
  { file: 'src/modules/core/api/graphql/schema/resolvers.mutation.memory.ts', calls: 1, note: 'S3c: linkMemoryToUser' },
  { file: 'src/modules/fed/lib/registryBackfill.ts', calls: 1, note: '#8930 (S6): the backfill gives a live organization without a principal row one and claims it in the same step, inside withClaimedRoot' },
  { file: 'scripts/rename/moveOrgRoot.ts', calls: 1, note: 'amalit-server#8229, NOT YET WRAPPED: the org-root move mints the new root (forRootMove); a hand-run script, one register-granted window' },
];

/** The definitions of the mint functions; they may call each other. */
const DEFINITIONS = 'src/modules/auth/lib/principal/mintPrincipal.ts';

const MINT_CALL = /\b(mintPrincipal|ensureUserPrincipal|ensureOrgPrincipal)\(/;
const TEMPORARY_CALL = /\bmintTemporaryPrincipal\(/;
const DIRECT_CREATE = /\bprincipal\.create\(/;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const rel = relative(ROOT, path);
    if (name === 'node_modules' || name === 'generated' || name === '.git') continue;
    if (statSync(path).isDirectory()) {
      if (/(^|\/)test(\/|$)/.test(rel)) continue; // test folders hold fixtures and helpers
      sourceFiles(path, out);
    } else if (/\.(ts|mjs)$/.test(name) && !/\.test\.|\.fixture\.|\.d\.ts$/.test(name)) out.push(rel);
  }
  return out;
}

/** A line of code (comments and the function declarations themselves are not calls). */
function codeLines(text: string): string[] {
  return text.split('\n').filter((l) => {
    const t = l.trim();
    return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') && !/\bfunction\s+\w+\(/.test(t);
  });
}

/** Counts per file of each kind of call, over the given files' text. */
export function scan(files: Record<string, string>) {
  const mint: Record<string, number> = {};
  const temporary: string[] = [];
  const direct: string[] = [];
  for (const [file, text] of Object.entries(files)) {
    for (const line of codeLines(text)) {
      if (MINT_CALL.test(line) && file !== DEFINITIONS) mint[file] = (mint[file] ?? 0) + 1;
      if (TEMPORARY_CALL.test(line)) temporary.push(file);
      if (DIRECT_CREATE.test(line) && file !== DEFINITIONS) direct.push(file);
    }
  }
  return { mint, temporary, direct };
}

/** What is wrong with a scan: the guard's verdict, as lines. */
export function violations(found: ReturnType<typeof scan>): string[] {
  const listed = new Map(WRAPPED_SITES.map((s) => [s.file, s.calls]));
  const out: string[] = [];
  for (const [file, n] of Object.entries(found.mint)) {
    const allowed = listed.get(file);
    if (allowed === undefined) out.push(`${file}: ${n} principal mint call(s) outside the listed sites`);
    else if (n > allowed) out.push(`${file}: ${n} calls, the list allows ${allowed}`);
  }
  for (const file of found.temporary) out.push(`${file}: mintTemporaryPrincipal( has no allowed caller`);
  for (const file of found.direct) out.push(`${file}: a direct principal.create( outside mintPrincipal.ts`);
  return out;
}

const read = (): Record<string, string> =>
  Object.fromEntries(['src', 'scripts', 'prisma'].flatMap((d) => sourceFiles(join(ROOT, d))).map((f) => [f, readFileSync(join(ROOT, f), 'utf8')]));

describe('every principal mint is at a listed site (amalit-server#8925)', () => {
  it('the source holds no mint call outside the list, no temporary mint and no direct principal.create', () => {
    expect(violations(scan(read()))).toEqual([]);
  });

  it('the list is exact: each listed file holds exactly its listed calls (a site that moved away is taken off the list)', () => {
    const found = scan(read()).mint;
    for (const site of WRAPPED_SITES) expect([site.file, found[site.file] ?? 0]).toEqual([site.file, site.calls]);
  });

  it.each([
    ['ensureUserPrincipal(', 'src/modules/auth/scratch.ts', 'await ensureUserPrincipal(tx, user);'],
    ['ensureOrgPrincipal(', 'src/modules/auth/scratch.ts', 'await ensureOrgPrincipal(tx, org);'],
    ['mintPrincipal(', 'src/modules/core/scratch.ts', "await mintPrincipal(tx, { kind: 'user', name: 'x' });"],
    ['mintTemporaryPrincipal(', 'src/modules/auth/auth/google.ts', "await mintTemporaryPrincipal(tx, { kind: 'user', name: 'tmp-x' });"],
    ['a direct principal.create(', 'src/modules/core/scratch.ts', 'await tx.principal.create({ data: {} });'],
  ])('a scratch file with %s fails the guard', (_name, file, line) => {
    const files = read();
    files[file] = `${files[file] ?? ''}\n${line}\n`;
    expect(violations(scan(files)).length).toBeGreaterThan(0);
  });

  it('a call in a comment or in a declaration is not a call', () => {
    const files = { 'src/modules/auth/scratch.ts': '// ensureUserPrincipal(tx, user)\n/** mintPrincipal(x) */\nexport async function ensureUserPrincipal(a) {}\n' };
    expect(violations(scan(files))).toEqual([]);
  });
});
