/**
 * The flow-node lookup has one rule, kept in one place: `loadFlowNode` and `canLoadFlowNode` answer from the same lookup. For
 * each way a node can be out of reach, `canLoadFlowNode` is false exactly when `loadFlowNode` throws, and `loadFlowNode` keeps its
 * message for that way. A database fault is no answer for either.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { runAuthContext } from '../../auth/lib/auth/runPrincipal.js';
import { canLoadFlowNode, loadFlowNode } from '../lib/runner/loadFlowNode.js';

beforeEach(() => cleanDb(db));

async function fixture() {
  const org = await db.organization.create({ data: { name: 'o', urn: 'oflp' } });
  const other = await db.organization.create({ data: { name: 'x', urn: 'xflp' } });
  const app = await db.app.create({ data: { name: 'a', urn: 'oflp:a', organizationId: org.id } });
  const entry = async (urn: string, data: Record<string, unknown>, nodeData: Record<string, unknown> = {}) => {
    const memory = await db.memory.create({ data: { name: urn, urn, organizationId: org.id, ...data } as never });
    const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'entry', name: 'E', isRunnable: true, nodeType: 'task', content: 'ok', ...nodeData } });
    return { memory, node, urn: `hrn:node:${urn}:entry` };
  };
  const readable = await entry('oflp:appmem', { class: 'app', appId: app.id });
  const unreadable = await entry('oflp:loose', { class: 'knowledge' });
  const encrypted = await entry('oflp:enc', { class: 'app', appId: app.id, isEncrypted: true });
  const foreign = await entry('xflp:flow', { class: 'app', appId: app.id, organizationId: other.id });
  const encryptedUnreadable = await entry('oflp:encloose', { class: 'knowledge', isEncrypted: true });
  const softDeleted = await entry('oflp:gone', { class: 'app', appId: app.id }, { deletedAt: new Date() });
  const principal = runAuthContext({ id: 'flp', appId: app.id, userId: null, organizationId: org.id });
  return { org, readable, unreadable, encrypted, encryptedUnreadable, foreign, softDeleted, principal, tenant: { organizationId: org.id } };
}

describe('loadFlowNode and canLoadFlowNode answer from one lookup', () => {
  it('each way a node is out of reach: false and a throw, with the message it had', async () => {
    const f = await fixture();
    const cases: Array<[string, string, RegExp | null]> = [
      ['loads', f.readable.urn, null],
      ['memory the tenant does not own', f.foreign.urn, /^Flow memory not found for "hrn:node:xflp:flow:entry"\.$/],
      ['no such memory', 'hrn:node:oflp:nomemory:entry', /^Flow memory not found for /],
      ['encrypted memory', f.encrypted.urn, /^Headless runs are unavailable on encrypted memories — flow routed into /],
      ['encrypted memory the principal cannot read either: the encryption is judged first', f.encryptedUnreadable.urn, /^Headless runs are unavailable on encrypted memories — flow routed into /],
      ['memory the run principal cannot read', f.unreadable.urn, /^Flow memory not readable under the run principal\.$/],
      ['soft-deleted node', f.softDeleted.urn, /^Flow node not found: /],
      ['no such node', 'hrn:node:oflp:appmem:nope', /^Flow node not found: "hrn:node:oflp:appmem:nope"\.$/],
    ];
    for (const [label, urn, message] of cases) {
      const can = await canLoadFlowNode(db, urn, f.tenant, f.principal);
      const loaded = await loadFlowNode(db, urn, f.tenant, f.principal).then(() => null, (e: Error) => e.message);
      expect(can, label).toBe(message === null);
      if (message === null) expect(loaded, label).toBeNull();
      else expect(loaded, label).toMatch(message);
    }
  });

  it('a database fault on the node read reaches both as the fault', async () => {
    const f = await fixture();
    const spy = vi.spyOn(db.node, 'findUnique').mockRejectedValue(new Error('connection lost'));
    try {
      await expect(canLoadFlowNode(db, f.readable.urn, f.tenant, f.principal)).rejects.toThrow('connection lost');
      await expect(loadFlowNode(db, f.readable.urn, f.tenant, f.principal)).rejects.toThrow('connection lost');
    } finally {
      spy.mockRestore();
    }
  });

  it('the yes-or-no form reads the node\'s flags, not its content; the loading form reads the content', async () => {
    const f = await fixture();
    const spy = vi.spyOn(db.node, 'findUnique');
    try {
      await canLoadFlowNode(db, f.readable.urn, f.tenant, f.principal);
      const asked = spy.mock.calls.map(([args]) => (args as { select?: Record<string, boolean> }).select);
      expect(asked).toHaveLength(1);
      expect(asked[0]).not.toHaveProperty('content');
      expect(asked[0]).not.toHaveProperty('data');
      spy.mockClear();
      expect((await loadFlowNode(db, f.readable.urn, f.tenant, f.principal)).node.content).toBe('ok');
    } finally {
      spy.mockRestore();
    }
  });
});
