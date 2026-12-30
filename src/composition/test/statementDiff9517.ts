/**
 * #9517: the text a statement-count failure prints. A count one short in `accessListPageStatements9342.test.ts` may be a statement that
 * runs only on a cold cache or a one-time lookup, so when two runs' counts differ the failure shows both lists (the query log's own text,
 * whitespace collapsed, in the order they ran) and the statements only one run ran. Test only.
 */

/** The statement as the query log has it, whitespace collapsed: parameters are already `$n` placeholders, so no value is in it. */
export const normaliseStatement = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

/** The statements in `a` that `b` does not account for, counted: three of one against two leaves one. */
function onlyIn(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const s of b) left.set(s, (left.get(s) ?? 0) + 1);
  const out: string[] = [];
  for (const s of a) {
    const n = left.get(s) ?? 0;
    if (n > 0) left.set(s, n - 1); else out.push(s);
  }
  return out;
}

/** Both lists and what each ran that the other did not; the empty string when the lists agree (nothing is dumped). */
export function statementDiff(aName: string, aStatements: readonly string[], bName: string, bStatements: readonly string[]): string {
  const a = aStatements.map(normaliseStatement);
  const b = bStatements.map(normaliseStatement);
  const aOnly = onlyIn(a, b);
  const bOnly = onlyIn(b, a);
  if (aOnly.length === 0 && bOnly.length === 0) return '';
  const list = (name: string, items: readonly string[]) => [`${name} (${items.length} statements)`, ...items.map((s, i) => `  ${i + 1}. ${s}`)];
  return [
    ...list(aName, a), ...list(bName, b),
    ...aOnly.map((s) => `only in ${aName}: ${s}`),
    ...bOnly.map((s) => `only in ${bName}: ${s}`),
  ].join('\n');
}
