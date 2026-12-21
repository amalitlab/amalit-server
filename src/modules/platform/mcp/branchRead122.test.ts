/**
 * hadron-internal#122 (cor:aut:020:02): the branch arm of the MCP node reads (#5412, `core/mcp/branchRead.ts`) judges a pure
 * App key by the same session binding as every other MCP gate: a session named only on a later request binds it exactly as
 * one named on `initialize`, and a refused binding reaches nothing. And the in-gate refusal holds on its own, without the
 * tool wrapper in front of it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant } from '../lib/grants/branchReadFixtures5982.js';
import { EXPLICIT_REF, canReadMemory, getMemoryAccess } from '../../core/mcp/access-control.js';
import { mcpBranchPrefixesFor, mcpNodeBranchScopes } from '../../core/mcp/branchRead.js';

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => seedBranchRig('br122m'));

const S = 'session-s';
const named = {
  'none (CONTROL)': (): AuthContext => keyAuth(),
  'on initialize': (): AuthContext => ({ ...keyAuth(), sessionId: S, requestSession: { sessionId: undefined, refused: false } }),
  'only on a later request': (): AuthContext => ({ ...keyAuth(), requestSession: { sessionId: S, refused: false } }),
  'refused on a later request': (): AuthContext => ({ ...keyAuth(), requestSession: { sessionId: undefined, refused: true } }),
  'refused on initialize': (): AuthContext => ({ ...keyAuth(), sessionBindingRefused: true, requestSession: { sessionId: undefined, refused: false } }),
};

describe('hadron-internal#122: the branch arm reads the gate binding', () => {
  for (const [how, auth] of Object.entries(named)) {
    it(`a session named ${how}: ${how.startsWith('none') ? 'the branch is read' : 'no branch is read'}`, async () => {
      const m = await alicesMemory();
      await activeGrant({ memory: m.id, branch: 'docs' });
      const expected = how.startsWith('none') ? ['docs'] : undefined;
      expect((await mcpNodeBranchScopes(db, auth())).get(m.id)).toEqual(expected);
      expect(await mcpBranchPrefixesFor(db, auth(), m.id)).toEqual(expected);
    });
  }
});

describe('hadron-internal#122: the in-gate refusal holds without the tool wrapper', () => {
  it('a whole grant: the unbound key reads the memory, a refused binding reads nothing (canReadMemory, getMemoryAccess)', async () => {
    const m = await alicesMemory();
    await activeGrant({ memory: m.id });
    expect(await canReadMemory(db, keyAuth(), m.id, EXPLICIT_REF)).toBe(true); // CONTROL
    expect((await getMemoryAccess(db, keyAuth())).has(m.id)).toBe(true); // CONTROL
    for (const refused of [named['refused on a later request'](), named['refused on initialize']()]) {
      expect(await canReadMemory(db, refused, m.id, EXPLICIT_REF)).toBe(false);
      expect((await getMemoryAccess(db, refused)).has(m.id)).toBe(false);
    }
  });
});
