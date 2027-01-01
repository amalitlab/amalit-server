/**
 * #8700 (QAES = a, Holger 2026-12-26; hrn:node:hadronmemory.com:specs:cor:acl:060:01 as amended): a METADATA-ONLY record.
 *
 * A platform ADMIN / OWNER with no other claim opens a person's knowledge or group memory, or a person's App, as its
 * metadata: name, class, owner, and what they may do with it (Vera's FIT, issuecomment-8087709450). `memory(ref)` and
 * `app(ref)` hand such a caller a new object holding only the row's metadata columns, marked here, and {@link guardMetadataOnlyFields} makes every
 * field of `Memory` and `App` outside {@link METADATA_FIELDS} answer nothing on a marked object.
 *
 * Why a guard on every field, not a check in a few: a nested field resolver does not re-check the parent's gate (the
 * #552 class; AGENTS.md "Relaxing a read gate re-derives the whole field surface it admits"), and most `Memory` and many
 * `App` fields have no gate of their own: they return a column, or trust an admission the parent query recorded. The
 * guard is a default-deny list read from the schema text, so a field added later answers nothing on a metadata record
 * until someone adds it to {@link METADATA_FIELDS} on purpose (pinned per field in platformAdminMetadataRecord8700.test.ts).
 *
 * What a guarded field answers on a marked object: `null` where the field is nullable, `[]` where it is a non-null list, an
 * empty page with total 0 where it is a non-null page of a list (#9342), and a FORBIDDEN field error where it is a non-null scalar (no invented value: the error nulls the record, which the
 * caller already knows exists). An unmarked object is untouched: every other caller gets the field's own resolver.
 */
import { defaultFieldResolver, GraphQLError, Kind, parse, type TypeNode } from 'graphql';

/** The objects handed out as metadata records. A WeakSet: membership dies with the object, never with a request. */
const metadataOnly = new WeakSet<object>();

/**
 * The columns a metadata record carries (#8799 BLIND P2-1): its metadata fields' own columns, and the identity, ownership and
 * lifecycle columns the gates of its capability fields read (`canDelete`, `viewerManages`, ...). No content (`description`,
 * `data`, `schema`, `tags`, `policy`, `properties`, a source, a key, a config) and no relation: a caller that reads the object
 * past the guard, or a copy that loses the mark, finds nothing of the content on it (pinned in
 * platformAdminMetadataRecord8700.test.ts).
 */
export const METADATA_COLUMNS: Readonly<Record<'Memory' | 'App', readonly string[]>> = {
  Memory: [
    'id', 'urn', 'legacyUrn', 'name', 'class', 'visibility', 'organizationId', 'ownerUserId', 'userId', 'appId',
    'userMemoryOfAgentId', 'sharedMemoryOfAgentId', 'installOfAgentId', 'isInstallMemory', 'appUserMemory',
    'createdAt', 'createdBy', 'updatedAt', 'deletedAt',
  ],
  App: [
    'id', 'urn', 'legacyUrn', 'name', 'appType', 'organizationId', 'ownerUserId',
    'createdAt', 'createdBy', 'updatedAt', 'deletedAt', 'uninstalledAt',
  ],
};

/** A new object holding only `kind`'s {@link METADATA_COLUMNS} of `row`, marked as a metadata record. */
export function asMetadataOnlyRecord<T extends object>(kind: 'Memory' | 'App', row: T): T {
  const copy: Record<string, unknown> = {};
  for (const column of METADATA_COLUMNS[kind]) if (column in row) copy[column] = (row as Record<string, unknown>)[column];
  return markedForGuardPins(copy) as T;
}

/**
 * Marks `object` itself, whatever it holds. Only {@link asMetadataOnlyRecord} and the guard's pins use it: the pins hand the
 * guard a marked object with every column filled, so the guard is proved on its own, apart from the projection.
 */
export function markedForGuardPins<T extends object>(object: T): T {
  metadataOnly.add(object);
  return object;
}

/** Was this object handed out as a metadata record? */
export function isMetadataOnlyRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && metadataOnly.has(value);
}

/**
 * The fields a metadata record answers, each through its own resolver. Address and date (`id`, `urn`, `portalUrl`,
 * `createdAt`, `updatedAt`); name, class (`class`, its restatement `shareable`, an App's `appType`) and owner
 * (`ownerUserId`, `organizationId`, and `organization`, which re-checks the caller on its own); and the caller's own
 * capabilities, each judged by its own gate (`canDelete`, `canWrite`, `canSeeShares`, `viewerManages`,
 * `viewerManageSources`). The list is Proposed (Vera's FIT item 1) and stated in the pull request.
 */
export const METADATA_FIELDS: Readonly<Record<'Memory' | 'App', ReadonlySet<string>>> = {
  Memory: new Set([
    'id', 'urn', 'portalUrl', 'name', 'class', 'shareable', 'ownerUserId', 'organizationId', 'organization',
    'createdAt', 'updatedAt', 'canDelete', 'canWrite', 'canSeeShares',
  ]),
  App: new Set([
    'id', 'urn', 'portalUrl', 'name', 'appType', 'ownerUserId', 'organizationId', 'organization',
    'createdAt', 'updatedAt', 'canDelete', 'viewerManages', 'viewerManageSources',
  ]),
};

type FieldResolver = (parent: any, args: any, ctx: any, info: any) => unknown;
type ResolverMap = Record<string, unknown>;

/**
 * What a guarded field answers on a metadata record, by its declared type. #9342: a non-null page of a list (a type whose
 * fields are exactly `items`, `total` and `hasMore`) is the page form of `[]`: an empty page with total 0, as the list it pages
 * answers `[]` here.
 */
function withheld(type: TypeNode, typeName: string, field: string, pageTypes: ReadonlySet<string>): () => unknown {
  if (type.kind !== Kind.NON_NULL_TYPE) return () => null;
  if (type.type.kind === Kind.LIST_TYPE) return () => [];
  if (type.type.kind === Kind.NAMED_TYPE && pageTypes.has(type.type.name.value)) return () => ({ items: [], total: 0, hasMore: false });
  return () => {
    throw new GraphQLError(`${typeName}.${field} is not part of a metadata record`, { extensions: { code: 'FORBIDDEN' } });
  };
}

/** Marks a guard so a resolver map guarded twice (a module's own, then the composed one) wraps each field once. */
const GUARDED = Symbol('metadataOnlyGuarded');
/** The field's own resolver a guard wraps (absent where the field had only the default one). */
const ORIGINAL = Symbol('metadataOnlyOriginal');

/**
 * The field's own resolver under a guard, or `resolver` itself where it is none: for pins that a particular function serves
 * a field (resolvers.appMemberRead5636.test.ts), which the guard must not hide.
 */
export function unguardedResolver(resolver: unknown): unknown {
  return typeof resolver === 'function' && (resolver as { [GUARDED]?: true })[GUARDED] ? (resolver as { [ORIGINAL]?: unknown })[ORIGINAL] : resolver;
}

/**
 * `resolvers` with every field of `Memory` and `App` that `typeDefs` declares (in a definition or an `extend type`)
 * outside {@link METADATA_FIELDS} guarded: on a metadata record it answers {@link withheld}; on any other object it runs
 * the field's own resolver, or the default one (the parent's property of that name) where the map has none.
 */
export function guardMetadataOnlyFields<R extends ResolverMap>(resolvers: R, typeDefs: string): R {
  if (!typeDefs.trim()) return resolvers;
  const declared = new Map<string, Map<string, TypeNode>>();
  const pageTypes = new Set<string>();
  for (const def of parse(typeDefs).definitions) {
    if (def.kind === Kind.OBJECT_TYPE_DEFINITION && [...(def.fields ?? [])].map((f) => f.name.value).sort().join() === 'hasMore,items,total') {
      pageTypes.add(def.name.value);
    }
    if ((def.kind !== Kind.OBJECT_TYPE_DEFINITION && def.kind !== Kind.OBJECT_TYPE_EXTENSION) || !(def.name.value in METADATA_FIELDS)) continue;
    const fields = declared.get(def.name.value) ?? new Map<string, TypeNode>();
    for (const f of def.fields ?? []) fields.set(f.name.value, f.type);
    declared.set(def.name.value, fields);
  }
  const out: ResolverMap = { ...resolvers };
  for (const [typeName, fields] of declared) {
    const allowed = METADATA_FIELDS[typeName as 'Memory' | 'App'];
    const own = (out[typeName] ?? {}) as Record<string, unknown>;
    const guarded: Record<string, unknown> = { ...own };
    for (const [field, type] of fields) {
      if (allowed.has(field)) continue;
      const original = own[field];
      if (typeof original === 'function' && (original as { [GUARDED]?: true })[GUARDED]) continue;
      if (original !== undefined && typeof original !== 'function') {
        throw new Error(`#8700: ${typeName}.${field} has a resolver object, which the metadata guard cannot wrap`);
      }
      const answer = withheld(type, typeName, field, pageTypes);
      const resolve: FieldResolver = typeof original === 'function'
        ? (parent, args, ctx, info) => (isMetadataOnlyRecord(parent) ? answer() : (original as FieldResolver)(parent, args, ctx, info))
        // GraphQL's own default (it calls a function-valued property, as an object a resolver returns may hold one).
        : (parent, args, ctx, info) => (isMetadataOnlyRecord(parent) ? answer() : defaultFieldResolver(parent, args, ctx, info ?? { fieldName: field }));
      guarded[field] = Object.assign(resolve, { [GUARDED]: true as const, [ORIGINAL]: original });
    }
    out[typeName] = guarded;
  }
  return out as R;
}
