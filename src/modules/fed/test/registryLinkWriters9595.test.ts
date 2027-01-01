/**
 * amalit-server#9595 (2), from #9399: production code writes `registryLinkTarget` or `registryPendingLink` only where `ALLOWED_WRITERS`
 * says (today `applyChange.ts`, which only flags pending links; the later slices add the writers that create rows). The merge refusal
 * `MERGE_SOURCE_LINKED` keys on the account's identity id, so a writer that is added must follow the rule in the header of
 * `registrySourceUnlinked.ts`. This test fails when production code writes either table outside `ALLOWED_WRITERS`; the slice that adds a
 * writer adds its file here, in the same pull request, and cites the rule.
 *
 * It sees a write call on either model, a nested write through `User.registryLinkTargets` (any use of that relation field other than a
 * plain `true`/`false` select or include, so a read with arguments is flagged too and is listed or rewritten), and a write statement in raw
 * SQL with the table name bare, quoted or schema-qualified (#9666). The scan reads source text, so it still has limits: it does not see
 * bracket access to the model, a helper that takes the model's name as an argument, an alias of the model (`const t = tx.registryLinkTarget`), or the shorthand property `{ registryLinkTargets }`
 * (indistinguishable in text from a destructuring read). A slice that writes through such a helper or shorthand lists its file.
 */
import { describe, expect, it } from 'vitest';
import { productionFiles, withoutComments } from '../../../shared/test/sourceScan.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Repo-relative production files that may write the two tables, each with why it meets the rule.
 *
 * - `applyChange.ts` (#9457): the registry feed's `suspended` change sets `flaggedAt` on the pending links of an identity id. It is keyed by
 *   the identity id (rule 1). It creates and removes no row and changes no column the unlinked check reads (`registrySourceUnlinked`
 *   counts a pending link whether or not it is flagged), so the merge refusal sees the same rows before and after it, and there is nothing
 *   for the account row's lock to order (rule 2). Pinned below: this file writes `registryPendingLink` only by `updateMany` of `flaggedAt`.
 * - `acceptLinkStart.ts` (#8932): inserts a pending link keyed by the receipt's identity id (rule 1), and before it adds or removes one
 *   locks `FOR UPDATE`, in the same transaction, the account of this server that holds that id, if any (rule 2).
 */
export const ALLOWED_WRITERS: readonly string[] = ['src/modules/fed/lib/applyChange.ts', 'src/modules/fed/lib/issueLink.ts', 'src/modules/fed/lib/acceptLinkStart.ts'];

const RULE = 'the rule in the header of src/modules/fed/lib/registrySourceUnlinked.ts: a writer carries the account\'s identity id and serializes with the account row';
const WRITE_CALL = /\b(?:registryLinkTarget|registryPendingLink)\s*\??\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert)\b/;
/** #9666: a nested write through the user's relation field. A plain `true`/`false` (a select or include) is a read; anything else is flagged. */
const NESTED_WRITE = /(?:\b|['"])registryLinkTargets['"]?\s*:(?!\s*(?:true|false)\b)/;
/** #9666: the table name bare, quoted, or qualified by the `public` schema (quoted or not). */
const WRITE_SQL = /\b(?:INSERT\s+INTO|UPDATE(?:\s+ONLY)?|MERGE\s+INTO|COPY)\s+(?:"?public"?\s*\.\s*)?"?(?:registry_link_targets|registry_pending_links)\b/i;

/** The first write of one of the two tables in `source`, or null. Deletes and reads are not writes. */
export function linkWriteIn(source: string): string | null {
  const code = withoutComments(source);
  const hit = WRITE_CALL.exec(code) ?? NESTED_WRITE.exec(code) ?? WRITE_SQL.exec(code);
  return hit ? hit[0].replace(/\s+/g, ' ').replace(/^['"]/, '') : null;
}

/** The text inside the parentheses that open at `open`, or null when they never close. Strings are not special-cased (enough here). */
function balancedFrom(code: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')' && --depth === 0) return code.slice(open + 1, i);
  }
  return null;
}

/**
 * #9666: what is wrong with `applyChange.ts` as a writer, or an empty list. Every `registryPendingLink.<method>(` is counted by name, so a
 * second call of any method (a `deleteMany`, a write whose data nests two levels) is seen however its arguments are written; there must be
 * exactly one, an `updateMany`, whose `data` sets `flaggedAt` and nothing else; and the file must not name `registryLinkTarget` at all.
 */
export function applyChangeWriterProblems(source: string): string[] {
  const code = withoutComments(source);
  const problems: string[] = [];
  const methods = [...code.matchAll(/\bregistryPendingLink\s*\??\.\s*(\w+)\s*\(/g)].map((m) => m[1]!);
  if (methods.length !== 1 || methods[0] !== 'updateMany') problems.push(`registryPendingLink calls: ${methods.join(', ') || 'none'} (expected exactly one updateMany)`);
  // The data of the (first) updateMany call: the `data: { … }` inside that call's own parentheses (BLIND P3 on #9671: not the first one
  // anywhere after it), with no nested braces allowed inside.
  const call = /\bregistryPendingLink\s*\??\.\s*updateMany\s*\(/.exec(code);
  const args = call ? balancedFrom(code, call.index + call[0].length - 1) : null;
  const data = args === null ? null : /\bdata\s*:\s*\{([^{}]*)\}/.exec(args)?.[1]?.trim() ?? null;
  if (data === null || !/^flaggedAt\s*:\s*now\s*,?$/.test(data)) problems.push('no data: { flaggedAt: now } for the updateMany');
  // SECURITY P3-2 on #9671: the call is keyed by the identity id (rule 1), and the file reaches neither table in raw SQL (it is exempt
  // from the global scan and already uses `$executeRaw`, so a raw DELETE or INSERT beside the flag would pass unseen).
  const where = args === null ? null : /\bwhere\s*:\s*\{([^{}]*)\}/.exec(args)?.[1] ?? null;
  if (where === null || !/\bidentityId\s*:/.test(where)) problems.push('no where: { identityId: … } for the updateMany');
  if (/registryLinkTarget/.test(code)) problems.push('names registryLinkTarget');
  if (/\b(?:registry_link_targets|registry_pending_links)\b/i.test(code)) problems.push('names a link table in SQL');
  return problems;
}

describe('#9595 (2) no production code writes a link target or a pending link outside the allowlist', () => {
  it('the scan sees a write call, a write statement, and nothing in a delete, a count or a comment', () => {
    expect(linkWriteIn('await tx.registryLinkTarget.create({ data })')).toBe('registryLinkTarget.create');
    expect(linkWriteIn('await tx.registryPendingLink\n  .upsert({ where })')).toBe('registryPendingLink .upsert');
    expect(linkWriteIn('await tx.registryLinkTarget.createMany({ data })')).toBe('registryLinkTarget.createMany');
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO registry_pending_links (jti) VALUES (${j})`')).toBe('INSERT INTO registry_pending_links');
    expect(linkWriteIn('await tx.$executeRaw`UPDATE registry_link_targets SET server_id = ${s}`')).toBe('UPDATE registry_link_targets');
    // #9666: a nested write through the user's relation, and the table name quoted or qualified by the schema.
    expect(linkWriteIn('await tx.user.update({ where: { id }, data: { registryLinkTargets: { create: { serverId } } } })')).toBe('registryLinkTargets:');
    expect(linkWriteIn('await tx.user.create({ data: { handle, registryLinkTargets : {\n createMany: { data } } } })')).toBe('registryLinkTargets :');
    expect(linkWriteIn("await tx.user.update({ where: { id }, data: { 'registryLinkTargets': { create: { serverId } } } })")).toBe("registryLinkTargets':");
    expect(linkWriteIn('await tx.user.update({ where: { id }, data: { "registryLinkTargets": { create: { serverId } } } })')).toBe('registryLinkTargets":');
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO public.registry_pending_links (jti) VALUES (${j})`')).toBe('INSERT INTO public.registry_pending_links');
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO "public"."registry_link_targets" (user_id) VALUES (${u})`')).toBe('INSERT INTO "public"."registry_link_targets');
    expect(linkWriteIn('await tx.$executeRaw`UPDATE "registry_pending_links" SET flagged_at = now()`')).toBe('UPDATE "registry_pending_links');
    expect(linkWriteIn('await tx.$executeRawUnsafe(`update public . registry_link_targets set server_id = $1`, s)')).toBe('update public . registry_link_targets');
    // A plain select or include of the relation, and a statement on another schema's table of another name, are not writes.
    expect(linkWriteIn('await tx.user.findUnique({ where: { id }, include: { registryLinkTargets: true } })')).toBeNull();
    expect(linkWriteIn('await tx.user.findMany({ select: { _count: { select: { registryLinkTargets: false } } } })')).toBeNull();
    expect(linkWriteIn('await tx.$executeRaw`UPDATE public.registry_link_targets_archive SET x = 1`')).toBeNull();
    // SECURITY P3-1 on #9671: updateManyAndReturn, optional chaining, UPDATE ONLY.
    expect(linkWriteIn('await tx.registryPendingLink.updateManyAndReturn({ where, data })')).toBe('registryPendingLink.updateManyAndReturn');
    expect(linkWriteIn('await tx.registryLinkTarget?.create({ data })')).toBe('registryLinkTarget?.create');
    expect(linkWriteIn('await tx.$executeRaw`UPDATE ONLY registry_link_targets SET server_id = ${s}`')).toBe('UPDATE ONLY registry_link_targets');
    expect(linkWriteIn('await tx.registryLinkTarget.deleteMany({ where })')).toBeNull();
    expect(linkWriteIn('await tx.registryLinkTarget.count({ where })')).toBeNull();
    expect(linkWriteIn('await tx.registryPendingLink.findMany({})')).toBeNull();
    expect(linkWriteIn('// tx.registryLinkTarget.create(...) is a later slice\n/* registryPendingLink.update */ const a = 1;')).toBeNull();
  });

  it('no production file writes either table, and the allowlist names only files that do', () => {
    const files = productionFiles();
    const writers = files.filter((f) => linkWriteIn(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', f), 'utf8')) !== null);
    const unlisted = writers.filter((f) => !ALLOWED_WRITERS.includes(f));
    expect(unlisted, `these files write registryLinkTarget or registryPendingLink; follow ${RULE}, then list them in ALLOWED_WRITERS`).toEqual([]);
    expect(ALLOWED_WRITERS.filter((f) => !writers.includes(f)), 'a listed writer that no longer writes').toEqual([]);
  });

  it('the one listed writer only flags pending links: no create, no delete, no other column', () => {
    const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/applyChange.ts'), 'utf8');
    expect(applyChangeWriterProblems(file)).toEqual([]);
    expect(linkWriteIn(file)).toBe('registryPendingLink.updateMany');
  });

  it('#8931: issueLink writes one link target by upsert, only after it locks the account row and requires the identity id', () => {
    const file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../lib/issueLink.ts'), 'utf8');
    expect(file.match(/registryLinkTarget\s*\.\s*\w+/g)).toEqual(['registryLinkTarget.upsert']);
    expect(file).not.toMatch(/registryPendingLink/);
    const lock = file.indexOf('FROM users WHERE id = ${input.userId} FOR UPDATE');
    const need = file.indexOf('!user.identityId');
    expect(lock).toBeGreaterThan(0);
    expect(need).toBeGreaterThan(lock);
    // #8931 (BLIND F1, LOCAL F1): every judgement is read on the transaction, after the lock, never on the outer client.
    expect(file.indexOf('linkContext(tx,')).toBeGreaterThan(lock);
    expect(file).not.toMatch(/linkContext\(db\b/);
    expect(file.indexOf('registryLinkTarget.upsert')).toBeGreaterThan(need);
  });

  it('#9666: the applyChange pin turns red on a second call, however it is written, and on any other data', () => {
    const flag = 'await tx.registryPendingLink.updateMany({ where: { identityId: c.id, flaggedAt: null }, data: { flaggedAt: now } });';
    expect(applyChangeWriterProblems(flag)).toEqual([]);
    // A second write whose data nests two levels (the old pin's regex followed one level of braces and missed it).
    expect(applyChangeWriterProblems(`${flag}\nawait tx.registryPendingLink.updateMany({ where: { identityId: { in: ids } }, data: { meta: { set: { a: { b: 1 } } } } });`))
      .toEqual(['registryPendingLink calls: updateMany, updateMany (expected exactly one updateMany)']);
    // A delete (WRITE_CALL does not count deletes; this pin does).
    expect(applyChangeWriterProblems(`${flag}\nawait tx.registryPendingLink.deleteMany({ where: { identityId: c.id } });`))
      .toEqual(['registryPendingLink calls: updateMany, deleteMany (expected exactly one updateMany)']);
    // The one call writes another column too.
    expect(applyChangeWriterProblems(flag.replace('{ flaggedAt: now }', '{ flaggedAt: now, expiresAt: now }'))).toEqual(['no data: { flaggedAt: now } for the updateMany']);
    // BLIND P3 on #9671: an unrestricted data, with a `data: { flaggedAt: now }` of another call further down, is still red.
    expect(applyChangeWriterProblems('await tx.registryPendingLink.updateMany({ where: { identityId: c.id }, data: patch });\nawait tx.other.update({ where, data: { flaggedAt: now } });'))
      .toEqual(['no data: { flaggedAt: now } for the updateMany']);
    // SECURITY P3-2 on #9671: a where that is not keyed by the identity id, and either table reached in raw SQL beside the flag.
    expect(applyChangeWriterProblems(flag.replace('identityId: c.id, ', ''))).toEqual(['no where: { identityId: … } for the updateMany']);
    expect(applyChangeWriterProblems(`${flag}\nawait tx.$executeRaw\`DELETE FROM registry_pending_links WHERE jti = \${j}\`;`)).toEqual(['names a link table in SQL']);
    // A link target named anywhere.
    expect(applyChangeWriterProblems(`${flag}\nawait tx.registryLinkTarget.count({});`)).toEqual(['names registryLinkTarget']);
  });
});
