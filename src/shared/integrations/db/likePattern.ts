/**
 * Prisma's string filters (`contains`, `startsWith`, `endsWith`, and `equals` with
 * `mode: 'insensitive'`) compile to PostgreSQL LIKE / ILIKE without escaping the caller's value,
 * so a `%`, `_` or `\` in it acts as a pattern. Pass caller text through this before such a
 * filter when it must match as written. PostgreSQL's default LIKE escape character is `\`, which
 * is what Prisma's generated SQL uses.
 */
export function escapePrismaLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}
