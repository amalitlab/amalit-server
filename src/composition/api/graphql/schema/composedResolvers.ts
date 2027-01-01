/**
 * #7519: the modules' `composedResolvers` join the composed resolver map by type name, whatever the type and whichever
 * module states it, so no module's part has to be named where the map is built.
 *
 * Two things are refused, each at load: a type name the schema does not declare as an object type (nothing would serve
 * those resolvers), and a field that the map or another module already defines (the later would silently win).
 */
import { Kind, parse } from 'graphql';
import { mergeResolverMaps, type ModuleManifest } from '../../../../shared/lib/moduleManifest.js';

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never;

/** What the manifests given add, by type name, as one type. */
type ComposedOf<M> = UnionToIntersection<M extends { readonly composedResolvers: infer R } ? R : never>;

/** The names the schema text declares as object types, `extend type` included. */
export function objectTypeNames(typeDefs: string): ReadonlySet<string> {
  return new Set(parse(typeDefs).definitions.flatMap((d) =>
    d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION ? [d.name.value] : []));
}

/** What every module states for one type, as one map; a field two modules state is refused. */
export function composedFieldsOf<const M extends ModuleManifest, T extends string>(
  manifests: readonly M[],
  type: T,
): T extends keyof ComposedOf<M> ? ComposedOf<M>[T] : object {
  let out: object = {};
  for (const manifest of manifests) out = mergeResolverMaps(`${manifest.name}.${type}`, out, manifest.composedResolvers?.[type] ?? {});
  return out as T extends keyof ComposedOf<M> ? ComposedOf<M>[T] : object;
}

/** `base` with every module's `composedResolvers` merged in by type name, but for the types in `merged`. `base` is not changed. */
export function withComposedResolvers<B extends object, const M extends ModuleManifest>(
  base: B,
  manifests: readonly M[],
  typeNames: ReadonlySet<string>,
  merged: readonly string[] = [],
): B & Omit<ComposedOf<M>, 'Node'> {
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const manifest of manifests) {
    for (const [type, fields] of Object.entries(manifest.composedResolvers ?? {})) {
      if (!typeNames.has(type)) {
        throw new Error(`Module ${manifest.name}: composedResolvers names ${type}, which the schema does not declare as an object type, so nothing would serve it.`);
      }
      if (merged.includes(type)) continue;
      out[type] = mergeResolverMaps(`${manifest.name}.${type}`, (out[type] ?? {}) as object, fields);
    }
  }
  return out as B & Omit<ComposedOf<M>, 'Node'>;
}
