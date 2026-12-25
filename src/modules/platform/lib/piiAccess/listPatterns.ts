/**
 * #6321: the glob dialect of an App's personal-data list, as the server accepts it. The server stores a pattern as given and
 * never matches one: the harness hook does (hadron-cli#3792), from the same fixture (`listPatterns.fixture.json`).
 *
 * `*` is any run of characters within one segment, `**` is any number of whole segments, `?` is one character. `/` separates
 * segments, matching is case-sensitive, and there are no braces, classes, negation or escapes. A pattern without a leading `/`
 * is matched against the path relative to the worktree root; one that starts with `/` matches absolute paths only.
 */

/** Why `pattern` is not in the dialect, or null when it is. Length is the caller's bound. */
export function pathPatternProblem(pattern: string): string | null {
  if (!pattern.trim()) return 'it is blank';
  if (pattern.includes('\u0000')) return 'it holds a NUL character';
  if (pattern.startsWith('!')) return 'negation (!) is not supported';
  if (/[{}[\]\\]/.test(pattern)) return 'braces, brackets and backslashes are not supported';
  const segments = (pattern.startsWith('/') ? pattern.slice(1) : pattern).split('/');
  for (const segment of segments) {
    if (segment === '') return 'it has an empty segment or ends in /';
    if (segment === '.' || segment === '..') return '. and .. segments never match a normalized path';
    if (segment.includes('**') && segment !== '**') return '** must be a whole segment';
  }
  return null;
}
