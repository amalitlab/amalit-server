/**
 * #8231 widened six signing CHECKs in `prisma/*signing-invariants.sql` with the `amalit-*` tags. The older migrations that carry
 * those files keep the text they shipped with, so their parity tests compare them with the file as it stood before #8231:
 * this reverses exactly the widening (and nothing else), so any other drift in the file still fails the older test.
 */
export function pre8231SigningSql(source: string): string {
  return source
    .replaceAll("(payload_version IN ('hadron-grant-signature-v1','amalit-grant-signature-v1'))", "(payload_version = 'hadron-grant-signature-v1')")
    .replaceAll(",'amalit-grant-signature-v1','amalit-grant-selection-signature-v1'", '')
    .replaceAll(",'amalit-grant-selection-signature-v1'", '')
    .replaceAll(",'amalit-signature-v3'", '');
}

/** The six CHECK blocks (DROP + ADD, each through its closing `);`) of a signing invariants file, by constraint name. */
export function checkBlocks(source: string, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(/ALTER TABLE (\w+) DROP CONSTRAINT IF EXISTS (chk_\w+);\nALTER TABLE \1 ADD CONSTRAINT \2 CHECK \(\n[\s\S]*?\n\);\n/g)) {
    if (names.includes(m[2])) out.push(m[0]);
  }
  return out;
}
