/**
 * A module's manifest: what the module contributes to a server (#6153; decision D7 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`, Holger, turn 031: a typed
 * manifest per module, one list of modules in the composition, and the providing module fills the manifest itself).
 *
 * A module writes its manifest in its own `module.ts`. The composition reads the manifests from its one list
 * (`src/composition/modules.ts`) and builds the server from them; it does not import a module's resolver files by
 * name. The manifest states today:
 *
 * | Field | What it is |
 * |---|---|
 * | `name` | The module's name, as in `src/modules/<name>`; it is the first part of the endpoint's path |
 * | `graphql` | The module's part of the public API (decisions D15 and D15a): the version of that part, its part of the schema text, and the resolvers of exactly that part |
 * | `composedResolvers` | Resolver maps the module adds to the composed schema that `/graphql` serves, by type name (#6896). The schema text stays where it is; this carries only resolvers, for a module that has no endpoint of its own. The composition merges them by type name and refuses a type the schema does not declare and a field defined twice (#7519) |
 * | `admission` | The module's entries in the GraphQL cost tables (#6896): a list field's fixed size and a field's fixed cost, keyed `Type.field` |
 * | `mcpTools` | Registers the module's MCP tools on the composed server (#6896). It is handed a host: the server and what a tool needs from the call. The module types the host it needs; the composition's host satisfies it. One function, or named groups for a module whose tools do not stand together in the pinned tool list (#7499): the composition then calls each group where it stands, as it does for `routes` |
 * | `jobs` | The module's background jobs, in the order they start (#6896): each names itself, says why it is off (`null` when it runs) and starts. The composition starts them in one loop |
 * | `routes` | The module's HTTP mounts, by name (#6896). Named, not one function: Express runs routes and middleware in the order they were added, so the composition mounts each where it stands among the others |
 * | `fill` | Fills the slots the module provides in the registers of the modules below it (#6896; D7: the providing module fills them itself). It lives in the module's own `fill.ts`, which `module.ts` re-exports: `src/composition/hooks.ts`, the first import of every stand-alone script, imports that file and not the manifest, so a script does not load the module's resolvers |
 *
 * What the schema part may hold: the module's own types, and the queries and mutations it answers, written as
 * `extend type Query` and `extend type Mutation`. It may name a type of a module below it, never one above it: a
 * field that points upward is added by the upper module with `extend type`, so a module's own endpoint does not
 * have it. The scalars come from the schema base (`shared/api/graphql/schema/typeDefs.ts`).
 *
 * Further contributions (settings, start checks) get a field here when the first module's move needs one; none is
 * declared before it is used.
 *
 * `shared` holds this because it belongs to no module. It imports nothing.
 */

/** A resolver map: type name to field name to resolver, or a scalar's implementation. */
export type ModuleResolvers = Readonly<Record<string, unknown>>;

/** A module's part of the GraphQL API. */
export interface ModuleGraphql<R extends ModuleResolvers = ModuleResolvers> {
  /** The version of this part of the API, as it stands in the endpoint's path (`v1`). */
  readonly version: string;
  /** The module's part of the schema text. */
  readonly typeDefs: string;
  /** The resolvers of that part, and of nothing else. */
  readonly resolvers: R;
}

/** A module's entries in the GraphQL cost tables (`src/composition/api/graphql/admissionComplexity.ts`), keyed `Type.field`. */
export interface ModuleAdmission {
  /** A list field whose length the module bounds: counted at this size instead of the page or list factor. */
  readonly fixedListSize?: Readonly<Record<string, number>>;
  /** A field whose resolver does heavy work whatever is selected: a fixed cost added to its children's. */
  readonly fixedFieldCost?: Readonly<Record<string, number>>;
}

/** One background job of a module (#6896). */
export interface ModuleJob {
  /** The job's name, unique in its module. */
  readonly name: string;
  /** Why the job does not run here (`NODE_ENV=test`, `DISABLE_ASSET_JANITOR=true`), or `null` when it runs. Read at start. */
  disabledReason(): string | null;
  /** Starts the job. A job whose start must finish before the next job starts returns a promise. */
  start(): void | Promise<void>;
}

export interface ModuleManifest<R extends ModuleResolvers = ModuleResolvers> {
  readonly name: string;
  readonly graphql?: ModuleGraphql<R>;
  readonly composedResolvers?: Readonly<Record<string, ModuleResolvers>>;
  readonly admission?: ModuleAdmission;
  /**
   * Registers the module's MCP tools. `never` here, so that any host a module declares fits the list's type; the
   * composition calls it with its own host, which must satisfy what the module declared (checked where it is called).
   */
  readonly mcpTools?: ((host: never) => void) | Readonly<Record<string, (host: never) => void>>;
  /** The module's background jobs, in start order. */
  readonly jobs?: readonly ModuleJob[];
  /** The module's HTTP mounts, by name; each is handed the composition's app (`never` here, as for `mcpTools`). */
  readonly routes?: Readonly<Record<string, (app: never) => void>>;
  /** Fills the module's slots in the registers below it. */
  readonly fill?: () => void;
}

/** One path segment: lower-case letters and digits, starting with a letter. */
const SEGMENT = /^[a-z][a-z0-9]*$/;

/**
 * First path segments that existing routes of the server occupy (#6363). A module is served under `/<name>/…`, so a name
 * that is one of these reads like an existing route: a route with a parameter (`/hooks/:secret/:name`, `/assets/:id`, `/signing/:id`,
 * `/sessions/:id/outcome`, `/schemas/team/:version.json`, `/passkeys/sign-in/:provider/start`) or a prefix mount
 * (`/graphql`, `/github/webhook`) would answer, or shadow, what the module serves; the exact routes (`/mcp`, `/oauth/…`,
 * `/health`, `/modules` …) are kept clear too, so the module's paths never read like them. The rule is "no route with a
 * parameter under a module's name", not these words: the words are today's inventory of it, and
 * `src/composition/test/moduleManifestRouteNames6363.test.ts` fails when a route with a parameter appears under a root that is not listed (it does
 * not find a new exact route: that is a hand edit of this list).
 * `auth` is deliberately absent: it is a module, and the routes under `/auth/` are literal (the provider names).
 */
export const RESERVED_ROUTE_ROOTS: readonly string[] = [
  'assets', 'capabilities', 'github', 'graphql', 'health', 'hooks', 'internal', 'mcp', 'modules', 'oauth', 'passkeys',
  'confirmations', 'ready', 'register', 'reload', 'schemas', 'sessions', 'signing',
  // Not a path segment a module may have (hyphens), listed so the inventory is whole: the ceremony pages' own roots.
  'grant-selection-signing', 'grant-signing', 'secret-changes', 'secret-reveal',
];

/**
 * States a module's manifest. The manifest is returned as given, with its exact types, so the composition reads a
 * module's resolvers with the types the module wrote. Refuses a name or a version that could not stand in a path, and a name that reads like an existing route
 * (`RESERVED_ROUTE_ROOTS`).
 */
export function defineModule<const M extends ModuleManifest>(manifest: M): M {
  if (!SEGMENT.test(manifest.name)) throw new Error(`A module's name must be one lower-case path segment: ${JSON.stringify(manifest.name)}`);
  if (RESERVED_ROUTE_ROOTS.includes(manifest.name)) {
    throw new Error(`A module's name must not read like an existing route: ${JSON.stringify(manifest.name)} is the first segment of routes the server already serves`);
  }
  if (manifest.graphql && !SEGMENT.test(manifest.graphql.version)) {
    throw new Error(`Module ${manifest.name}: the API version must be one lower-case path segment: ${JSON.stringify(manifest.graphql.version)}`);
  }
  return manifest;
}

/** The path a module's part of the API is served at (decision D15a): `/<name>/<version>/graphql`. */
export function moduleGraphqlPath(manifest: ModuleManifest): string | null {
  return manifest.graphql ? `/${manifest.name}/${manifest.graphql.version}/graphql` : null;
}

/** The paths of every module in the list that states a part of the API. */
export function moduleGraphqlPaths(manifests: readonly ModuleManifest[]): string[] {
  return manifests.map(moduleGraphqlPath).filter((path): path is string => path !== null);
}

/** The intersection of the maps given, in order: the type of their merge. */
type MergedMaps<T extends readonly object[]> = T extends readonly [infer H, ...infer R extends readonly object[]] ? H & MergedMaps<R> : unknown;

/**
 * #6896: merges a module's resolver maps for one type into one object, as spreading them would, but refuses a field
 * that two of them define (the later would silently win). `where` names the module and type for the error. The composition uses it too, for the modules' `composedResolvers` (#7519).
 */
export function mergeResolverMaps<const T extends readonly object[]>(where: string, ...maps: T): MergedMaps<T> {
  const out: Record<string, unknown> = {};
  for (const map of maps) {
    for (const key of Object.keys(map)) {
      if (key in out) throw new Error(`${where}: the field ${key} is defined by two of the merged resolver maps.`);
      out[key] = (map as Record<string, unknown>)[key];
    }
  }
  return out as MergedMaps<T>;
}
