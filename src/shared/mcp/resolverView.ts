/**
 * One typed view over several of a module's resolver maps, for an MCP tool file that calls resolvers of more than
 * one map (#6153). Each name is read from its map when it is used, not copied when the view is built: the tool calls
 * whatever the map holds at that moment, as it did when it read the composed GraphQL map, so a test can stand a
 * resolver in on the map that owns it. A later map wins a shared name, as in an object spread.
 */
export function resolverView<T>(...maps: object[]): T {
  const view = {};
  for (const map of maps) {
    for (const name of Object.keys(map)) {
      Object.defineProperty(view, name, { enumerable: true, configurable: true, get: () => (map as Record<string, unknown>)[name] });
    }
  }
  return view as T;
}
