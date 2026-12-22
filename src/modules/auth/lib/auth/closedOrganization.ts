/**
 * An Organization row handed to a caller who may not read it (cor:acl:110:02 S3): only its identity (`id`, `urn`, `name`) and
 * the scalars the type cannot go without. Field resolvers that read an organization's contents by its id and judge nothing of
 * their own about the caller (they rely on the parent having been gated) answer empty for it.
 */
const CLOSED = Symbol('closedOrganization');

export function closeOrganization<T extends object>(row: T | null): T | null {
  return row ? Object.assign(Object.create(null) as object, row, { [CLOSED]: true }) as T : null;
}

export const isClosedOrganization = (row: object): boolean => (row as { [CLOSED]?: boolean })[CLOSED] === true;

/**
 * An organization closed to this caller lists nothing: every Organization field that reads its contents by id judges the caller by
 * the contents' own visibility, not by the organization's, and relies on the parent having been gated. Wrap the resolver map of
 * such fields (each a non-null list in the SDL) so closed is the default for each of them. `urn` and `hasGithubAppPrivateKey`
 * read the row alone and are not wrapped; a resolver in a map given here must be a list field.
 */
export function closedByDefault<T extends Record<string, (org: never, ...rest: never[]) => unknown>>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).map(([name, fn]) => [
    name,
    (org: object, ...rest: unknown[]) => (isClosedOrganization(org) ? [] : (fn as (...a: unknown[]) => unknown)(org, ...rest)),
  ])) as unknown as T;
}
