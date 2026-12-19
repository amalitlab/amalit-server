/**
 * #6997 — `rootLocForMemory` refuses a two-atom memory ref whose slug atom fails loc validation (the
 * `validateLocOrThrow` catch branch): the BAD_USER_INPUT GraphQLError becomes an `InvalidRootMemoryError` carrying the
 * fixed single-atom-slug text, never the raw validation error. The two-atom happy path and the atom-count refusals are
 * held by `rootLocParity5798.test.ts` and `syncGraphFromGithub.root1228.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { INVALID_ROOT_MEMORY_TEXT, InvalidRootMemoryError, rootLocForMemory } from './loadNodeFromFs.js';

describe('#6997 rootLocForMemory: a two-atom ref whose slug fails validation', () => {
  it.each([
    ['a space in the slug', 'hrn:mem:acme.com:Bad Slug'],
    ['an uppercase slug, bare form', 'acme.com:Bad Slug'],
    ['a slash in the slug', 'urn:memory:acme.com:bad/slug'],
  ])('%s throws InvalidRootMemoryError with the fixed text', (_name, urn) => {
    let thrown: unknown;
    try { rootLocForMemory(urn); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(InvalidRootMemoryError);
    expect((thrown as Error).message).toBe(INVALID_ROOT_MEMORY_TEXT.singleAtomSlug);
  });

  it('a valid slug still returns its loc', () => {
    expect(rootLocForMemory('hrn:mem:acme.com:good-slug')).toBe('good-slug');
  });
});
