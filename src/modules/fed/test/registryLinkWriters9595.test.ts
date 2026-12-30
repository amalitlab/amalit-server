/**
 * amalit-server#9595 (2), from #9399: nothing in production code writes `registryLinkTarget` or `registryPendingLink` today (the
 * later slices will). The merge refusal `MERGE_SOURCE_LINKED` keys on the account's identity id, so a writer that is added must
 * follow the rule in the header of `registrySourceUnlinked.ts`. This test fails when production code writes either table outside
 * `ALLOWED_WRITERS`, which is empty; the slice that adds a writer adds its file here, in the same pull request, and cites the rule.
 *
 * The scan reads source text, so it has limits: it does not see a schema-qualified or quoted table name in raw SQL, bracket access to the
 * model, or a helper that takes the model's name as an argument. A slice that writes through such a helper lists the helper's file.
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
const WRITE_SQL = /\b(?:INSERT\s+INTO|UPDATE|MERGE\s+INTO|COPY)\s+"?(?:registry_link_targets|registry_pending_links)\b/i;

/** The first line of `source` that writes one of the two tables, or null. Deletes and reads are not writes. */
export function linkWriteIn(source: string): string | null {
  const code = withoutComments(source);
  const hit = WRITE_CALL.exec(code) ?? WRITE_SQL.exec(code);
  return hit ? hit[0].replace(/\s+/g, ' ') : null;
}

describe('#9595 (2) no production code writes a link target or a pending link outside the allowlist', () => {
  it('the scan sees a write call, a write statement, and nothing in a delete, a count or a comment', () => {
    expect(linkWriteIn('await tx.registryLinkTarget.create({ data })')).toBe('registryLinkTarget.create');
    expect(linkWriteIn('await tx.registryPendingLink\n  .upsert({ where })')).toBe('registryPendingLink .upsert');
    expect(linkWriteIn('await tx.registryLinkTarget.createMany({ data })')).toBe('registryLinkTarget.createMany');
    expect(linkWriteIn('await tx.$executeRaw`INSERT INTO registry_pending_links (jti) VALUES (${j})`')).toBe('INSERT INTO registry_pending_links');
    expect(linkWriteIn('await tx.$executeRaw`UPDATE registry_link_targets SET server_id = ${s}`')).toBe('UPDATE registry_link_targets');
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
    const code = withoutComments(file);
    const calls = [...code.matchAll(/registryPendingLink\s*\.\s*(\w+)\s*\(\s*\{([^}]*(?:\{[^}]*\}[^}]*)*)\}\s*\)/g)];
    expect(calls.map((c) => c[1])).toEqual(['updateMany']);
    expect(calls[0]![2]).toMatch(/data:\s*\{\s*flaggedAt:\s*now\s*\}/);
    expect(code).not.toMatch(/registryLinkTarget/);
    expect(linkWriteIn(file)).toBe('registryPendingLink.updateMany');
  });
});
