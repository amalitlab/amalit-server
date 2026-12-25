/**
 * #6997 — `rootLocForMemory` refuses a two-atom memory ref whose slug atom fails loc validation (the
 * `validateLocOrThrow` catch branch): the BAD_USER_INPUT GraphQLError becomes an `InvalidRootMemoryError` carrying the
 * fixed single-atom-slug text, never the raw validation error. The atom-count refusals and the happy path are held
 * by the other root-loc tests; the valid control here only shows the failing refs are refused for their slug.
 */
import { GraphQLError } from 'graphql';
import { describe, expect, it } from 'vitest';
import { validateLocOrThrow } from '../../../../modules/core/lib/validateLocOrThrow.js';
import { INVALID_ROOT_MEMORY_TEXT, InvalidRootMemoryError, rootLocForMemory } from './loadNodeFromFs.js';

const BAD_SLUGS = [
  ['a space in the slug', 'hrn:mem:acme.com:Bad Slug', 'Bad Slug'],
  ['a slug over the 64-character atom cap, bare form', `acme.com:${'a'.repeat(65)}`, 'a'.repeat(65)],
  ['a slash in the slug', 'urn:memory:acme.com:bad/slug', 'bad/slug'],
] as const; // invalid-charset (twice) and too-long: uppercase is a legal slug, so it is not listed

describe('#6997 rootLocForMemory: a two-atom ref whose slug fails validation', () => {
  it.each(BAD_SLUGS)('%s: validateLocOrThrow raises BAD_USER_INPUT, and the refusal is the fixed InvalidRootMemoryError', (_name, urn, slug) => {
    // The slug really fails the validator, so the throw below comes from the catch branch, not the atom-count check.
    expect(() => validateLocOrThrow(slug, 'loc')).toThrow(GraphQLError);
    expect(() => rootLocForMemory(urn)).toThrow(InvalidRootMemoryError);
    expect(() => rootLocForMemory(urn)).toThrow(INVALID_ROOT_MEMORY_TEXT.singleAtomSlug);
    expect(() => rootLocForMemory(urn)).not.toThrow(GraphQLError);
  });

  it('a valid slug still returns its loc', () => {
    expect(rootLocForMemory('hrn:mem:acme.com:good-slug')).toBe('good-slug');
  });
});
