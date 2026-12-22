/**
 * #6931 items 9 and 10 (the #6826 seats): the batch write gate, `filterWritableMemoryIds`, is the single gate, row by row,
 * and its two preloads do their work.
 *
 * - Item 9 (cor:dmo:050:13 is untouched: this changes who may write nothing): over the access world of #6153, every
 *   caller and every memory, the batch has an id exactly when `canWriteToMemory` called WITHOUT `EXPLICIT_REF` writes it
 *   (the world's `mW` column passes `EXPLICIT_REF`, which admits an owner's own personal memory in cases the batch leaves
 *   out by design, so it is the wrong comparison). Run with the batch's own access map and with the caller's preloaded
 *   one. The comparison has teeth: with an EMPTY access map the batch loses the write of organization owners, admins
 *   and contributors, and that must show here.
 * - Item 10: the lookup of which rows hold an Agent's instructions (`definitionManagers.liveAgentDefinitionMemoryIds`) is
 *   asked once per batch, for one `system` row and for several, not once per row. Each Agent `system` row still asks its
 *   own rule (`manages`), which the #6826 ruling accepts, so the total is not pinned, only that lookup.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { canWriteToMemory, filterWritableMemoryIds, getMemoryAccess } from '../../modules/core/mcp/access-control.js';
import { memoryAccessRules } from '../../modules/core/lib/auth/memoryAccessRules.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { callers, memories, seedWorld } from './accessGateWorld6153.js';

const HOOK_TIMEOUT = 180_000;
const CASE_TIMEOUT = 180_000;

beforeAll(async () => { await seedWorld(); }, HOOK_TIMEOUT);
afterAll(async () => { vi.restoreAllMocks(); await cleanDb(db); });

const memoryIds = () => Object.values(memories).map((m) => m.id);
const differences = async (opts: (auth: (typeof callers)[string]) => Promise<{ access?: Map<string, string> }>) => {
  const found: string[] = [];
  const everyId = memoryIds();
  const nameOf = new Map(Object.entries(memories).map(([name, m]) => [m.id, name]));
  for (const [caller, auth] of Object.entries(callers)) {
    if (!auth.userId) continue; // the gate has no anonymous arm: MCP answers 401 before it runs (accessGateDecisions6153)
    const batch = await filterWritableMemoryIds(db, auth, everyId, await opts(auth));
    for (const id of everyId) {
      const single = await canWriteToMemory(db, auth, id);
      if (batch.has(id) !== single) found.push(`${caller} | ${nameOf.get(id)}: batch ${batch.has(id)} gate ${single}`);
    }
  }
  return found;
};

describe('#6931 item 9: the batch write gate is the single gate over the access world', { timeout: CASE_TIMEOUT }, () => {
  it('with its own access map, it writes exactly what canWriteToMemory writes, for every caller and memory', async () => {
    expect(Object.keys(callers).length).toBeGreaterThan(10);
    expect(await differences(async () => ({}))).toEqual([]);
  });

  it('with the caller\'s preloaded access map (getMemoryAccess), the same', async () => {
    expect(await differences(async (auth) => ({ access: await getMemoryAccess(db, auth) }))).toEqual([]);
  });

  it('teeth: an EMPTY access map is caught, and it costs organization owners, admins and contributors their writes', async () => {
    const found = await differences(async () => ({ access: new Map<string, string>() }));
    expect(found.length).toBeGreaterThan(0);
    for (const who of ['o1-owner', 'o1-admin', 'o1-contrib']) {
      expect(found.some((line) => line.startsWith(`${who} |`)), who).toBe(true);
    }
  });
});

describe('#6931 item 10: the Agent-instructions lookup is asked once per batch', { timeout: CASE_TIMEOUT }, () => {
  const asked = async (names: string[]) => {
    const spy = vi.spyOn(memoryAccessRules().definitionManagers, 'liveAgentDefinitionMemoryIds');
    try {
      await filterWritableMemoryIds(db, callers.padmin!, names.map((n) => memories[n]!.id));
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  };

  it('once for one `system` row, and once for several', async () => {
    expect(await asked(['sys:agentA'])).toBe(1);
    expect(await asked(['sys:agentA', 'sys:agentPub', 'sys:agentSolo'])).toBe(1);
  });
});
