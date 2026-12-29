/**
 * amalit-server#9262 (QAAI = A, hrn:node:hadronmemory.com:specs:cor:acl:140:02; gate correction 1): the guard that does not depend on the
 * `actions` table. `reach`, `reachesRuns` and `listParameters` are code-only (never stored or served), so the deploy's stored-versus-code
 * comparison cannot see a change to them. `platformActionMeanings.json` is a checked-in record of every registered action's FULL meaning:
 * every field the deploy stores plus the code-only ones. It is append-only: an entry is never edited or removed, and a new action is a new
 * entry with a new name. This test fails on any change of meaning under an existing name.
 *
 * Absent code-only fields are recorded as what they mean (`reach` WORKER, `reachesRuns` true, no list parameter, no limit), so writing a
 * default out explicitly is no change.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PLATFORM_ACTIONS, type ActionDefinition } from './actions.js';

const SNAPSHOT_FILE = new URL('./platformActionMeanings.json', import.meta.url);
type Meaning = Record<string, unknown> & { name: string };
const snapshot = JSON.parse(readFileSync(SNAPSHOT_FILE, 'utf8')) as Meaning[];

/** Every property an action definition may carry. A new one is a new part of an action's meaning: decide whether it counts, then add it here and to {@link meaningOf}. */
const KNOWN_PROPERTIES = new Set<keyof ActionDefinition>([
  'name', 'source', 'parameters', 'tool', 'enforcement', 'issuerRule', 'summaryTemplate', 'maxUses', 'lifetimeSeconds', 'reach', 'reachesRuns', 'listParameters',
]);

const meaningOf = (a: ActionDefinition): Meaning => ({
  name: a.name, source: a.source, parameters: a.parameters, tool: a.tool, enforcement: a.enforcement, issuerRule: a.issuerRule,
  summaryTemplate: a.summaryTemplate, maxUses: a.maxUses ?? null, lifetimeSeconds: a.lifetimeSeconds ?? null, reach: a.reach ?? 'WORKER',
  reachesRuns: a.reachesRuns ?? true, listParameters: [...(a.listParameters ?? [])].sort(),
});

const HOW = 'an action\'s meaning never changes under its name (cor:acl:140:02): a change of meaning is a new action with a new name, '
  + 'and platformActionMeanings.json is append-only';

describe('#9262 the checked-in record of every action\'s meaning', () => {
  it('names each action once, in name order', () => {
    const names = snapshot.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
  });

  it('every recorded action is still in the code list, with the same meaning (stored fields and code-only fields alike)', () => {
    for (const recorded of snapshot) {
      const current = PLATFORM_ACTIONS.find((a) => a.name === recorded.name);
      expect(current, `${recorded.name} left the code list; ${HOW}`).toBeDefined();
      expect(meaningOf(current!), `${recorded.name} changed meaning; ${HOW}`).toEqual(recorded);
    }
  });

  it('every action in the code list is recorded (a new name is appended in the same change)', () => {
    const recorded = new Set(snapshot.map((m) => m.name));
    for (const a of PLATFORM_ACTIONS) expect(recorded.has(a.name), `${a.name} is not in platformActionMeanings.json`).toBe(true);
  });

  it('no definition carries a property the record does not cover', () => {
    for (const a of PLATFORM_ACTIONS) {
      for (const k of Object.keys(a)) expect(KNOWN_PROPERTIES.has(k as keyof ActionDefinition), `${a.name}.${k} is not part of the recorded meaning`).toBe(true);
    }
  });
});
