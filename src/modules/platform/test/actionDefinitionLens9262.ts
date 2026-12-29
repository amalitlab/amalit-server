/**
 * amalit-server#9262 (cor:acl:140:02; BLIND P2-2 on #9298): grant creation reads an action's definition from the CODE list, only while
 * the stored row holds the same meaning, so a test can no longer stand in a second definition by editing or inserting a table row.
 * Some generic rules (each list parameter bounded on its own; a parameter type no rule covers fails closed) have no shipped action
 * that exercises them. This lens lets a test register a test definition the way the code list would: `registeredDefinition` answers
 * it for that name, under the SAME rule as production (the stored row must hold the same meaning, `storedMeaningChanges`), and every
 * other name goes to the real function. Use it from a same-module test with:
 *
 *   const lens = vi.hoisted(() => new Map<string, unknown>());
 *   vi.mock('<path>/lib/grants/actions.js', async (orig) => withDefinitionLens(await orig(), lens));
 *
 * then `lens.set(name, definition)` (and `lens.clear()` after). The test writes the matching row itself (`upsertPlatformActions(db, [def])`
 * for a new name, or an UPDATE it restores, for a shipped one).
 */
import type * as Actions from '../lib/grants/actions.js';

export function withDefinitionLens(real: typeof Actions, lens: Map<string, unknown>): typeof Actions {
  return {
    ...real,
    registeredDefinition: async (db, name) => {
      const def = lens.get(name) as Actions.ActionDefinition | undefined;
      if (!def) return real.registeredDefinition(db, name);
      const changes = await real.storedMeaningChanges(db, def);
      return changes !== null && changes.length === 0 ? def : null;
    },
  };
}
