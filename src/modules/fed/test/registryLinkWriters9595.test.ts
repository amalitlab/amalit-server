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

/** Repo-relative production files that may write the two tables. Empty on purpose. */
export const ALLOWED_WRITERS: readonly string[] = [];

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
});
