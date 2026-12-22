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
