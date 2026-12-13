/**
 * #6153 — which memory addresses are taken: the lookup a derived memory address is minted against
 * (`memoryTakenAmong`, and the alias half `mintMemoryUrnV2` asks), held to a recording.
 *
 * The golden file beside this one (`memorySlugProbe6153.golden.json`) was recorded on the lookups as they were in
 * `platform/lib/derivedSlugProbes.ts`, in the commit that added this file: for one set of rows, the answer of each
 * call AND every query it made (the model, the filter, the selection, in order). The next commit moves the memory
 * lookups into `core` (the owner's "yes", turn 197 of the design discussion: which memory addresses are taken is
 * `core`'s own business). The recording is the proof that the same questions are asked of the same tables and get
 * the same answers.
 *
 * The alias half is recorded for an Agent and an App too (`aliasedAmong`): those lookups stay in `platform`, and the
 * move gives the three kinds one statement of the alias rule.
 *
 * After the move the memory lookups are `core`'s (`core/lib/memorySlugProbes.ts`); `platform`'s `aliasedAmong` still
 * answers the three kinds (the owner-rename reroot asks each), a memory through `core`'s lookup. The second test holds
 * `core`'s own alias lookup to the same recording.
 *
 * "Taken" (#5203, #5609): a memory holds the address as its `urn` or its `legacyUrn`, live or soft-deleted, or a
 * MEMORY alias still forwards it to a memory row that exists (live or soft-deleted). An alias to a row that is gone,
 * and an alias of another kind of thing, hold nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { memoryAliasedAmong, memoryTakenAmong } from '../../modules/core/lib/memorySlugProbes.js';
import { aliasedAmong } from '../../modules/platform/lib/derivedSlugProbes.js';

const RECORDED = JSON.parse(readFileSync(fileURLToPath(new URL('./memorySlugProbe6153.golden.json', import.meta.url)), 'utf8')) as Record<string, unknown>;

const ROOT = 'slugprobe.example';
const OTHER_KINDS = ['agent-old', 'agent-deleted-old', 'agent-gone', 'app-old', 'app-uninstalled-old', 'app-gone'].map((k) => `slugprobe.example:${k}`);
const CANDIDATES = ['alpha', 'beta', 'gamma', 'gamma-new', 'delta', 'epsilon', 'zeta', 'eta', 'theta', 'iota'];

type Query = { model: string; where: unknown; select: unknown };
/** A filter with every `in` list sorted: the ids of an `in` come from rows read without an order, and a set has none. */
function inSorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inSorted);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'in' && Array.isArray(v) ? [...v].sort() : inSorted(v)]));
  }
  return value;
}
/** A client that passes every `findMany` of the four tables through to the database and records it. */
function recordingDb(): { client: Parameters<typeof aliasedAmong>[0]; log: Query[] } {
  const log: Query[] = [];
  const table = (model: 'memory' | 'agent' | 'app' | 'urnAlias') => ({
    findMany: async (args: { where?: unknown; select?: unknown }) => {
      log.push({ model, where: inSorted(args.where), select: args.select });
      return (db[model] as unknown as { findMany: (a: unknown) => Promise<unknown[]> }).findMany(args);
    },
  });
  return { client: { memory: table('memory'), agent: table('agent'), app: table('app'), urnAlias: table('urnAlias') } as never, log };
}
/** One call: its answer (sorted: the order among the taken is not promised) and the queries it made, in order. */
async function recorded<T extends Iterable<string>>(run: (client: Parameters<typeof aliasedAmong>[0]) => Promise<T>) {
  const { client, log } = recordingDb();
  const answer = [...await run(client)].sort();
  return { answer, queries: log };
}

beforeAll(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: 'sp6153-org', name: 'Slug Probe Org', urn: ROOT } });
  const memory = (key: string, extra: Record<string, unknown> = {}) =>
    db.memory.create({ data: { id: `sp6153-${key}`, organizationId: org.id, urn: `${ROOT}:${key}`, name: key, class: 'knowledge', ...extra } });
  await memory('alpha');                                              // a live holder
  await memory('beta', { deletedAt: new Date() });                    // a soft-deleted holder
  await memory('gamma-new', { legacyUrn: `${ROOT}:gamma` });          // holds `gamma` as its legacy address
  await memory('renamed-live');                                       // `delta` forwards here
  await memory('renamed-gone', { deletedAt: new Date() });            // `zeta` forwards here, a soft-deleted row
  await memory('theta-system');                                       // for the `-system` suffix
  const alias = (key: string, entityType: 'MEMORY' | 'AGENT' | 'APP', entityId: string) =>
    db.urnAlias.create({ data: { id: `sp6153-alias-${key}`, urn: `${ROOT}:${key}`, entityType, entityId, reason: 'RENAME', replacedByUrn: null } });
  await alias('delta', 'MEMORY', 'sp6153-renamed-live');
  await alias('zeta', 'MEMORY', 'sp6153-renamed-gone');
  await alias('epsilon', 'MEMORY', 'sp6153-no-such-row');             // forwards nowhere: holds nothing
  await alias('eta', 'AGENT', 'sp6153-renamed-live');                 // another kind of thing: holds no memory address
  // The same alias rule for an Agent and an App, whose lookups stay in `platform`: an Agent row holds live or
  // soft-deleted; an App row holds only on the active index (not uninstalled).
  await db.agent.create({ data: { id: 'sp6153-agent-live', organizationId: org.id, urn: `${ROOT}:agent-now`, name: 'agent now' } });
  await db.agent.create({ data: { id: 'sp6153-agent-deleted', organizationId: org.id, urn: `${ROOT}:agent-deleted-now`, name: 'agent deleted', deletedAt: new Date() } });
  await db.app.create({ data: { id: 'sp6153-app-live', organizationId: org.id, urn: `${ROOT}:app-now`, name: 'app now' } });
  await db.app.create({ data: { id: 'sp6153-app-uninstalled', organizationId: org.id, urn: `${ROOT}:app-uninstalled-now`, name: 'app uninstalled', uninstalledAt: new Date() } });
  await alias('agent-old', 'AGENT', 'sp6153-agent-live');
  await alias('agent-deleted-old', 'AGENT', 'sp6153-agent-deleted');
  await alias('agent-gone', 'AGENT', 'sp6153-no-such-row');
  await alias('app-old', 'APP', 'sp6153-app-live');
  await alias('app-uninstalled-old', 'APP', 'sp6153-app-uninstalled');
  await alias('app-gone', 'APP', 'sp6153-no-such-row');
});
afterAll(async () => { await cleanDb(db); });

describe('#6153 which memory addresses are taken', () => {
  it('the lookups answer, and ask the database, as recorded', async () => {
    const urns = CANDIDATES.map((c) => `${ROOT}:${c}`);
    const seen = {
      'memoryTakenAmong(root)': await recorded((client) => memoryTakenAmong(client, ROOT)(CANDIDATES) as Promise<Iterable<string>>),
      "memoryTakenAmong(root, '-system')": await recorded((client) => memoryTakenAmong(client, ROOT, '-system')(CANDIDATES) as Promise<Iterable<string>>),
      'memoryTakenAmong(root) of no candidate': await recorded((client) => memoryTakenAmong(client, ROOT)([]) as Promise<Iterable<string>>),
      "aliasedAmong('MEMORY')": await recorded((client) => aliasedAmong(client, 'MEMORY', urns)),
      // A URN comes back exactly as given. The lookup compares the form `normalizeUrnForLookup` gives it: as recorded,
      // a doubled colon is collapsed (`::zeta` is found), and a `hrn:mem:` prefix is not taken off here (`delta` is not).
      "aliasedAmong('MEMORY') of other spellings": await recorded((client) => aliasedAmong(client, 'MEMORY', [`hrn:mem:${ROOT}:delta`, `${ROOT}::zeta`, `${ROOT}:nobody`])),
      "aliasedAmong('MEMORY') of no URN": await recorded((client) => aliasedAmong(client, 'MEMORY', [])),
      "aliasedAmong('MEMORY') of URNs no alias holds": await recorded((client) => aliasedAmong(client, 'MEMORY', [`${ROOT}:iota`])),
      // The other two kinds, whose alias half is the same rule with another table behind it.
      "aliasedAmong('AGENT')": await recorded((client) => aliasedAmong(client, 'AGENT', [...urns, ...OTHER_KINDS])),
      "aliasedAmong('APP')": await recorded((client) => aliasedAmong(client, 'APP', [...urns, ...OTHER_KINDS])),
      "aliasedAmong('AGENT') of no URN": await recorded((client) => aliasedAmong(client, 'AGENT', [])),
      "aliasedAmong('APP') of URNs no alias holds": await recorded((client) => aliasedAmong(client, 'APP', [`${ROOT}:iota`])),
    };
    expect(seen).toEqual(RECORDED);
  });

  it("core's alias lookup for a memory is the one platform's three-kind lookup answers with", async () => {
    const urns = CANDIDATES.map((c) => `${ROOT}:${c}`);
    expect({
      "aliasedAmong('MEMORY')": await recorded((client) => memoryAliasedAmong(client, urns)),
      "aliasedAmong('MEMORY') of other spellings": await recorded((client) => memoryAliasedAmong(client, [`hrn:mem:${ROOT}:delta`, `${ROOT}::zeta`, `${ROOT}:nobody`])),
      "aliasedAmong('MEMORY') of no URN": await recorded((client) => memoryAliasedAmong(client, [])),
      "aliasedAmong('MEMORY') of URNs no alias holds": await recorded((client) => memoryAliasedAmong(client, [`${ROOT}:iota`])),
    }).toEqual(Object.fromEntries(Object.entries(RECORDED).filter(([key]) => key.startsWith("aliasedAmong('MEMORY')"))));
  });
});
