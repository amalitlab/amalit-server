/** hadron-server#7162 — how the GraphQL mounts are matched, for the request scope and for the large-body parser. */
import { describe, expect, it } from 'vitest';
import { graphqlMountMatcher } from './requestMounts.js';

describe('#7162 graphqlMountMatcher', () => {
  const matches = graphqlMountMatcher(['/graphql', '/Core/V1/graphql']);

  it('matches a mount, any case, a trailing slash, and every subpath', () => {
    for (const path of ['/graphql', '/GraphQL', '/graphql/', '/graphql//', '/graphql/x', '/GRAPHQL/x/y', '/core/v1/graphql', '/CORE/V1/GRAPHQL/x']) {
      expect(matches(path), path).toBe(true);
    }
  });

  it('stops at the segment boundary and matches nothing else', () => {
    for (const path of ['/graphqlx', '/graphq', '/x/graphql', '/', '', '/mcp', '/core/v1/graphqlx']) {
      expect(matches(path), path).toBe(false);
    }
  });

  it('normalises a mount registered with a trailing slash once, so it still matches', () => {
    const slashed = graphqlMountMatcher(['/x/', '/y//']);
    expect(slashed('/x')).toBe(true);
    expect(slashed('/X/')).toBe(true);
    expect(slashed('/x/sub')).toBe(true);
    expect(slashed('/y/z')).toBe(true);
    expect(slashed('/xy')).toBe(false);
  });

  it('refuses a mount at the root, which would claim every path, and an empty or relative one', () => {
    expect(() => graphqlMountMatcher(['/'])).toThrow(/root/);
    expect(() => graphqlMountMatcher(['//'])).toThrow(/root/);
    expect(() => graphqlMountMatcher([''])).toThrow(/mount/);
    expect(() => graphqlMountMatcher(['graphql'])).toThrow(/mount/);
  });
});
