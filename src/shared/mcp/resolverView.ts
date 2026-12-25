/**
 * One typed view over one or more of a module's resolver maps, for an MCP tool file (#6153).
 *
 * `resolverView<Declared>()(mapA, mapB)` answers an object with the resolvers `Declared` names. Two things hold:
 *
 * - **Every declared name is held by a map passed.** It is checked when the file compiles: a name in `Declared` that
 *   none of the maps holds is a type error at the call, so a tool cannot declare a resolver of a map it forgot to pass
 *   and meet `undefined` when a user calls it. (The composed GraphQL map held every name, so the cast the tools used
 *   before could not miss one.)
 * - **Each name is read from its map when it is used**, not copied when the view is built: the tool calls whatever the
 *   map holds at that moment, as it did when it read the composed map, so a test can stand a resolver in on the map
 *   that owns it. The names themselves are those the maps hold when the view is built; a later map wins a shared
 *   name, as in an object spread.
 */

/** The names any of the maps holds. */
type Held<Maps extends readonly object[]> = Maps[number] extends infer One ? (One extends unknown ? keyof One : never) : never;

export function resolverView<Declared extends object>() {
  return <Maps extends readonly object[]>(
    ...maps: Maps & ([keyof Declared] extends [Held<Maps>] ? unknown : { 'a declared resolver is in none of these maps': Exclude<keyof Declared, Held<Maps>> })
  ): Declared => {
    const view = {};
    for (const map of maps) {
      for (const name of Object.keys(map)) {
        Object.defineProperty(view, name, { enumerable: true, configurable: true, get: () => (map as Record<string, unknown>)[name] });
      }
    }
    return view as Declared;
  };
}
