/**
 * hadron-server#6469: every refusal of `amalit_get_nodes` is a tool error (`isError`), including the three node-cap paths
 * (explicit refs, a prefix over a whole memory, and a prefix read only under a branch grant), and the wrong-type refusal
 * spells the memory kind `hrn:mem:`. A success, even one with an Unavailable list, is not an error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { BATCH_READ_MAX_NODES } from '../../core/lib/batchRead.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, node } from '../lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => seedBranchRig('get6469'));

const call = async (args: Record<string, unknown>) =>
  (await createTestableMcpServer(keyAuth()).callTool('amalit_get_nodes', args)) as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };

const refused = async (args: Record<string, unknown>, text: string) => {
  const result = await call(args);
  expect(result.content[0]).toMatchObject({ text: expect.stringContaining(text) });
  expect(result.isError).toBe(true);
};

/** A memory the App key reads under `grant`, holding one node more than the cap under `docs:`. */
async function overCap(grant: { branch?: string }) {
  const memory = await alicesMemory();
  await db.node.createMany({
    data: Array.from({ length: BATCH_READ_MAX_NODES + 1 }, (_, i) => ({ id: generateId(), memoryId: memory.id, loc: `docs:n${i}`, name: `n${i}` })),
  });
  await activeGrant({ memory: memory.id, ...grant });
  return `hrn:mem:${memory.urn}`;
}

describe('#6469: amalit_get_nodes refusals are tool errors', () => {
  it.each<[string, Record<string, unknown>]>([
    ['neither form', {}],
    ['an empty refs list', { refs: [] }],
    ['both forms', { refs: ['hrn:node:a:b:c'], memoryUrn: 'hrn:mem:a:b', locPrefix: '' }],
  ])('%s', async (_label, args) => {
    await refused(args, 'provide EITHER');
  });

  it('over the node cap: explicit refs', async () => {
    const refs = Array.from({ length: BATCH_READ_MAX_NODES + 1 }, (_, i) => `hrn:node:a:b:c${i}`);
    await refused({ refs }, `${BATCH_READ_MAX_NODES + 1} refs exceeds the ${BATCH_READ_MAX_NODES}-node cap`);
  });

  it('over the node cap: a prefix over a whole memory', async () => {
    const memoryUrn = await overCap({});
    await refused({ memoryUrn, locPrefix: 'docs' }, `matches more than the ${BATCH_READ_MAX_NODES}-node cap`);
  });

  it('over the node cap: a prefix read under a branch grant', async () => {
    const memoryUrn = await overCap({ branch: 'docs' });
    await refused({ memoryUrn, locPrefix: 'docs' }, `matches more than the ${BATCH_READ_MAX_NODES}-node cap`);
  });

  it('a wrong-type ref is named hrn:mem:, not hrn:memory:', async () => {
    const result = await call({ refs: ['hrn:mem:a:b'] });
    expect(result.content[0]).toMatchObject({
      text: 'amalit_get_nodes: Expected node URN (hrn:node:...), got hrn:mem:... (the ref at index 0)',
    });
    expect(result.isError).toBe(true);
  });

  it('control: a success with an Unavailable list is not an error', async () => {
    const memory = await alicesMemory();
    const readable = await node(memory.id, 'docs');
    await activeGrant({ memory: memory.id });
    const result = await call({ refs: [readable.id, generateId()] });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('returned 1 node(s); 1 unavailable') });
    expect(result.isError).toBeFalsy();
  });
});
