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
 * bracket access to the model, or a helper that takes the model's name as an argument. A slice that writes through such a helper lists
 * the helper's file.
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
 */
export const ALLOWED_WRITERS: readonly string[] = ['src/modules/fed/lib/applyChange.ts'];

const RULE = 'the rule in the header of src/modules/fed/lib/registrySourceUnlinked.ts: a writer carries the account\'s identity id and serializes with the account row';
const WRITE_CALL = /\b(?:registryLinkTarget|registryPendingLink)\s*\.\s*(?:create|createMany|createManyAndReturn|update|updateMany|upsert)\b/;
/** #9666: a nested write through the user's relation field. A plain `true`/`false` (a select or include) is a read; anything else is flagged. */
const NESTED_WRITE = /\bregistryLinkTargets\s*:(?!\s*(?:true|false)\b)/;
/** #9666: the table name bare, quoted, or qualified by the `public` schema (quoted or not). */
const WRITE_SQL = /\b(?:INSERT\s+INTO|UPDATE|MERGE\s+INTO|COPY)\s+(?:"?public"?\s*\.\s*)?"?(?:registry_link_targets|registry_pending_links)\b/i;

/** The first write of one of the two tables in `source`, or null. Deletes and reads are not writes. */
export function linkWriteIn(source: string): string | null {
  const code = withoutComments(source);
  const hit = WRITE_CALL.exec(code) ?? NESTED_WRITE.exec(code) ?? WRITE_SQL.exec(code);
  return hit ? hit[0].replace(/\s+/g, ' ') : null;
}

/**
 * #9666: what is wrong with `applyChange.ts` as a writer, or an empty list. Every `registryPendingLink.<method>(` is counted by name, so a
 * second call of any method (a `deleteMany`, a write whose data nests two levels) is seen however its arguments are written; there must be
 * exactly one, an `updateMany`, whose `data` sets `flaggedAt` and nothing else; and the file must not name `registryLinkTarget` at all.
 */
export function applyChangeWriterProblems(source: string): string[] {
  const code = withoutComments(source);
  const problems: string[] = [];
  const methods = [...code.matchAll(/\bregistryPendingLink\s*\.\s*(\w+)\s*\(/g)].map((m) => m[1]!);
  if (methods.length !== 1 || methods[0] !== 'updateMany') problems.push(`registryPendingLink calls: ${methods.join(', ') || 'none'} (expected exactly one updateMany)`);
  // The data of the (first) updateMany call: the first `data: { … }` after it, with no nested braces allowed inside.
  const at = code.search(/\bregistryPendingLink\s*\.\s*updateMany\s*\(/);
  const data = at < 0 ? null : /\bdata\s*:\s*\{([^{}]*)\}/.exec(code.slice(at))?.[1]?.trim() ?? null;
  if (data === null || !/^flaggedAt\s*:\s*now\s*,?$/.test(data)) problems.push('no data: { flaggedAt: now } for the updateMany');
  if (/registryLinkTarget/.test(code)) problems.push('names registryLinkTarget');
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
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO public.registry_pending_links (jti) VALUES (${j})`')).toBe('INSERT INTO public.registry_pending_links');
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO "public"."registry_link_targets" (user_id) VALUES (${u})`')).toBe('INSERT INTO "public"."registry_link_targets');
    expect(linkWriteIn('await tx.$executeRaw`UPDATE "registry_pending_links" SET flagged_at = now()`')).toBe('UPDATE "registry_pending_links');
    expect(linkWriteIn('await tx.$executeRawUnsafe(`update public . registry_link_targets set server_id = $1`, s)')).toBe('update public . registry_link_targets');
    // A plain select or include of the relation, and a statement on another schema's table of another name, are not writes.
    expect(linkWriteIn('await tx.user.findUnique({ where: { id }, include: { registryLinkTargets: true } })')).toBeNull();
    expect(linkWriteIn('await tx.user.findMany({ select: { _count: { select: { registryLinkTargets: false } } } })')).toBeNull();
    expect(linkWriteIn('await tx.$executeRaw`UPDATE public.registry_link_targets_archive SET x = 1`')).toBeNull();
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
    // A link target named anywhere.
    expect(applyChangeWriterProblems(`${flag}\nawait tx.registryLinkTarget.count({});`)).toEqual(['names registryLinkTarget']);
  });
});
