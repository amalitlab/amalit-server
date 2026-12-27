/**
 * hadron-internal#256 / #257 (cor:api:040:01, cor:urn:030:02, cor:api:140:03): an old (moved-node) `#data` address read by an App
 * key that holds a `branch` grant.
 *
 *   - `amalit_get_node`, through a memory the key reads only by its `branch` grant (#256): the literal old address is tried, then
 *     its parent, each judged under the read predicate and the branch, as on the whole-read path. The parent answers with and
 *     without a literal `#data` alias that names nothing the key may read; a parent outside the branch answers as a never-used
 *     address does.
 *   - `amalit_get_nodes`, the batch's moved-node fallback (#257): the `#data` note is kept when the PARENT answers, and a
 *     moved node whose current memory the key reads only by its `branch` grant is returned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { emitNodeUrnV2 } from '../../shared/lib/urnEmit.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 180_000 });

const DATA_NOTE = '"#data" addresses this node\'s data';
const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(keyAuth()).callToolText(tool, args);
const mk = (memoryId: string, loc: string, content: string) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content } as never });
const alias = (urn: string, nodeId: string) =>
  db.urnAlias.create({ data: { id: generateId(), urn, entityType: 'NODE' as const, entityId: nodeId, reason: 'RENAME' as const } });
const norm = (text: string, ...refs: string[]) => refs.reduce((t, r) => t.replaceAll(r, 'REF'), text);

/** Memory `y`, read by the App key only through a `branch` grant on `docs`, and a memory `hidden` it does not read at all. */
let y: { id: string; urn: string };
let hidden: { id: string; urn: string };

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  await seedBranchRig('md256');
  y = await alicesMemory();
  await activeGrant({ memory: y.id, branch: 'docs' });
  hidden = await alicesMemory();
});

describe('amalit_get_node, an old #data address through a memory read only by a branch grant (#256)', () => {
  /** `docs:was` is the old address of `docs:now`, inside the branch. */
  async function moved() {
    const parent = await mk(y.id, 'docs:now', 'PARENT256');
    await alias(`${y.urn}:docs:was`, parent.id);
    return { parent, ref: `${emitNodeUrnV2(y.urn, 'docs:was')}#data` };
  }

  it('with no literal #data alias: reads the parent, with the #data note', async () => {
    const { parent, ref } = await moved();
    const answer = await call('amalit_get_node', { urn: ref });
    expect(answer).toContain(`ID: ${parent.id}`);
    expect(answer).toContain('PARENT256');
    expect(answer).toContain(DATA_NOTE);
  });

  it.each(['outside the branch', 'in a memory it does not read'] as const)(
    'with a literal #data alias naming a node %s: the same answer as with no literal alias', async (where) => {
      const { ref } = await moved();
      const unused = await call('amalit_get_node', { urn: ref });
      const other = where === 'outside the branch' ? await mk(y.id, 'other:secret', 'HIDDEN256') : await mk(hidden.id, 'secret', 'HIDDEN256');
      await alias(`${y.urn}:docs:was#data`, other.id);
      const answer = await call('amalit_get_node', { urn: ref });
      expect(answer).not.toContain('HIDDEN256');
      expect(answer).toBe(unused);
    });

  it('with a literal #data alias naming a node inside the branch: reads that node, with no #data note', async () => {
    const { ref } = await moved();
    const literal = await mk(y.id, 'docs:literal', 'LITERAL256');
    await alias(`${y.urn}:docs:was#data`, literal.id);
    const answer = await call('amalit_get_node', { urn: ref });
    expect(answer).toContain(`ID: ${literal.id}`);
    expect(answer).toContain('LITERAL256');
    expect(answer).not.toContain(DATA_NOTE);
  });

  describe('an old address in the branch-only memory whose node now lives in a memory read whole', () => {
    async function movedToWholeRead() {
      const r = await alicesMemory();
      await activeGrant({ memory: r.id });
      return r;
    }

    it('a literal #data alias: reads that node with its content, with no #data note', async () => {
      const r = await movedToWholeRead();
      const literal = await mk(r.id, 'now#literal', 'WHOLELITERAL256');
      const parent = await mk(r.id, 'now', 'WHOLEPARENT256');
      await alias(`${y.urn}:docs:was`, parent.id);
      await alias(`${y.urn}:docs:was#data`, literal.id);
      const answer = await call('amalit_get_node', { urn: `${emitNodeUrnV2(y.urn, 'docs:was')}#data` });
      expect(answer).toContain(`ID: ${literal.id}`);
      expect(answer).toContain('WHOLELITERAL256');
      expect(answer).not.toContain('WHOLEPARENT256');
      expect(answer).not.toContain(DATA_NOTE);
    });

    it('only the parent aliased: reads the parent, with the #data note', async () => {
      const r = await movedToWholeRead();
      const parent = await mk(r.id, 'now', 'WHOLEPARENT256');
      await alias(`${y.urn}:docs:was`, parent.id);
      const answer = await call('amalit_get_node', { urn: `${emitNodeUrnV2(y.urn, 'docs:was')}#data` });
      expect(answer).toContain(`ID: ${parent.id}`);
      expect(answer).toContain('WHOLEPARENT256');
      expect(answer).toContain(DATA_NOTE);
    });
  });

  it.each(['outside the branch', 'in a memory it does not read'] as const)(
    'a parent %s answers as a never-used address does', async (where) => {
      const parent = where === 'outside the branch' ? await mk(y.id, 'other:now', 'HIDDEN256') : await mk(hidden.id, 'now', 'HIDDEN256');
      await alias(`${y.urn}:docs:was`, parent.id);
      const ref = `${emitNodeUrnV2(y.urn, 'docs:was')}#data`;
      const never = `${emitNodeUrnV2(y.urn, 'docs:never-used')}#data`;
      const answer = await call('amalit_get_node', { urn: ref });
      expect(answer).not.toContain('HIDDEN256');
      expect(norm(answer, ref)).toBe(norm(await call('amalit_get_node', { urn: never }), never));
    });
});

describe('amalit_get_nodes, the moved-node fallback (#257)', () => {
  it('a parent that answers a #data address whose literal alias the caller may not read keeps the #data note', async () => {
    const r = await alicesMemory();
    await activeGrant({ memory: r.id });
    const parent = await mk(r.id, 'now', 'PARENT257');
    await alias(`${r.urn}:was`, parent.id);
    await alias(`${r.urn}:was#data`, (await mk(hidden.id, 'secret', 'HIDDEN257')).id);
    const answer = await call('amalit_get_nodes', { refs: [`${emitNodeUrnV2(r.urn, 'was')}#data`] });
    expect(answer).toContain(`ID: ${parent.id}`);
    expect(answer).not.toContain('HIDDEN257');
    expect(answer).toContain(DATA_NOTE);
  });

  it('a moved node whose current memory it reads only by a branch grant is returned inside the branch, not outside it', async () => {
    const r = await alicesMemory();
    await activeGrant({ memory: r.id });
    const inside = await mk(y.id, 'docs:now', 'INSIDE257');
    const outside = await mk(y.id, 'other:now', 'OUTSIDE257');
    await alias(`${r.urn}:was-in`, inside.id);
    await alias(`${r.urn}:was-out`, outside.id);
    const answer = await call('amalit_get_nodes', { refs: [emitNodeUrnV2(r.urn, 'was-in'), emitNodeUrnV2(r.urn, 'was-out')] });
    expect(answer).toContain(`ID: ${inside.id}`);
    expect(answer).toContain('INSIDE257');
    expect(answer).not.toContain('OUTSIDE257');
    expect(answer).toContain('1 unavailable');
  });
});

describe('amalit_get_node, a failure of the moved-node resolver (the helper both read paths share)', () => {
  /** A memory the key reads only by its branch grant, and one it reads whole: a missing node in each reaches the helper. */
  const paths = [
    ['a memory read only by a branch grant', async () => `${emitNodeUrnV2(y.urn, 'docs:gone')}`],
    ['a memory read whole', async () => { const r = await alicesMemory(); await activeGrant({ memory: r.id }); return `${emitNodeUrnV2(r.urn, 'gone')}`; }],
  ] as const;

  it.each(paths)('%s: a node nobody has is a miss, answered "Node not found."', async (_name, ref) => {
    expect(await call('amalit_get_node', { urn: await ref() })).toContain('Node not found.');
  });

  it.each(paths)('%s: any other failure of the lookup propagates, and is never answered as not found', async (_name, ref) => {
    const urn = await ref();
    // The alias lookup of a node address fails; every other alias lookup (memories) is the real one.
    const real = db.urnAlias.findMany.bind(db.urnAlias) as (args?: { where?: { entityType?: string } }) => Promise<unknown>;
    const failing = vi.spyOn(db.urnAlias, 'findMany').mockImplementation(((args?: { where?: { entityType?: string } }) =>
      args?.where?.entityType === 'NODE' ? Promise.reject(new Error('alias lookup down 8812')) : real(args)) as never);
    const outcome = await call('amalit_get_node', { urn }).then((text) => ({ text }), (error: unknown) => ({ error }));
    const shown = 'error' in outcome ? String((outcome.error as Error)?.message ?? outcome.error) : outcome.text;
    expect(failing).toHaveBeenCalled();
    // The tool boundary hides the failure's text and answers it as an internal error (the cause is logged), never as a miss.
    expect(shown).toContain('INTERNAL_SERVER_ERROR');
    expect(shown).not.toContain('Node not found.');
  });
});
