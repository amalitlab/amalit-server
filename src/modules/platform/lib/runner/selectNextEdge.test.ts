/**
 * plan-multi-node §5 + §8 step 2 — edge selection for the flow walker.
 *
 * Pins:
 *   - D-MN-4: only `next*`-named edges route; `documents`/`depends-on`
 *     (condition-less, therefore "always firing") never do.
 *   - D7 ordering: priority ASC, then numeric <index> (numeric, not
 *     lexical — next.2 before next.10), then loc lexical.
 *   - Condition semantics: null = fall-through; false skips to the next
 *     candidate; view fields resolve at message.data.*.
 *   - Unevaluable condition → EdgeConditionEvalError (run fails loud).
 *   - No firing edge → null (the flow's normal end).
 *   - Unnamed edges route via the derived-loc name segment.
 *   - Deleted edges/targets are invisible.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { deriveEdgeLoc } from '../../../core/lib/edgeLoc.js';
import {
  selectNextEdge,
  EdgeConditionEvalError,
  isRoutingName,
  type FlowSourceNode,
} from './selectNextEdge.js';

let orgId: string;
let memoryId: string;
let source: FlowSourceNode;

async function makeNode(loc: string): Promise<string> {
  const node = await db.node.create({
    data: { id: generateId(), memoryId, loc, name: loc, tags: [] },
  });
  return node.id;
}

async function makeEdge(args: {
  targetId: string;
  name?: string | null;
  condition?: unknown;
  priority?: number;
  loc?: string;
  /** #721: the `type` column (left to its `relation` default when omitted). */
  type?: string;
}) {
  return db.edge.create({
    data: {
      id: generateId(),
      memoryId,
      sourceId: source.id,
      targetId: args.targetId,
      name: args.name === null ? null : (args.name ?? 'next'),
      loc:
        args.loc ??
        deriveEdgeLoc('flow:classify', args.name ?? 'next', `t-${args.targetId.slice(0, 8)}`),
      condition: (args.condition ?? undefined) as never,
      priority: args.priority ?? 0,
      ...(args.type !== undefined ? { type: args.type } : {}),
    },
  });
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({
    data: { id: generateId(), name: 'walk-org', urn: 'walk-org' },
  });
  orgId = org.id;
  const memory = await db.memory.create({
    data: {
      id: generateId(), organizationId: orgId, name: 'flowmem',
      urn: 'walk-org:flowmem', class: 'knowledge',
    },
  });
  memoryId = memory.id;
  const sourceId = await makeNode('flow:classify');
  source = {
    id: sourceId,
    memoryId,
    loc: 'flow:classify',
    urn: 'walk-org::flowmem::flow:classify',
  };
});

describe('isRoutingName (D-MN-4 grammar)', () => {
  it('accepts next / next.<index> / next.<index>.<name> / next.<name>', () => {
    for (const n of ['next', 'next.1', 'next.1.high', 'next.high']) {
      expect(isRoutingName(n)).toBe(true);
    }
  });
  it('rejects everything else — including lookalikes', () => {
    for (const n of ['documents', 'depends-on', 'nexus', 'nextish', 'pre-next', '']) {
      expect(isRoutingName(n)).toBe(false);
    }
  });
});

describe('selectNextEdge', () => {
  it('follows an unconditional next edge and composes a walkable target URN', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({ targetId: act });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel).not.toBeNull();
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:act');
  });

  it('a documents edge with no condition NEVER routes (D-MN-4)', async () => {
    const dep = await makeNode('reference:manual');
    await makeEdge({ targetId: dep, name: 'documents' });
    expect(await selectNextEdge(db, { sourceNode: source, view: {} })).toBeNull();
  });

  it('branches on a message.data.* condition against the view', async () => {
    const act = await makeNode('flow:act');
    const defer = await makeNode('flow:defer');
    await makeEdge({
      targetId: act,
      name: 'next.1.high',
      condition: { '>': [{ var: 'message.data.confidence' }, 0.8] },
    });
    await makeEdge({ targetId: defer, name: 'next.2.low' }); // fall-through

    const high = await selectNextEdge(db, { sourceNode: source, view: { confidence: 0.92 } });
    expect(high!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:act');

    const low = await selectNextEdge(db, { sourceNode: source, view: { confidence: 0.4 } });
    expect(low!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:defer');
  });

  it('a bare `missing` condition with every field present does NOT route (#4056, V85); a missing field still does', async () => {
    // `missing` returns [] when nothing is missing, and JSONLogic's empty array is falsy: that edge must not fire.
    const act = await makeNode('flow:act');
    const defer = await makeNode('flow:defer');
    await makeEdge({ targetId: act, name: 'next.1.gap', condition: { missing: ['message.data.confidence'] } });
    await makeEdge({ targetId: defer, name: 'next.2.rest' }); // fall-through

    const present = await selectNextEdge(db, { sourceNode: source, view: { confidence: 0.9 } });
    expect(present!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:defer');

    const absent = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(absent!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:act');

    // no fall-through: a satisfied-nothing-missing bare condition ends the flow (null), it does not route
    await db.edge.deleteMany({ where: { name: 'next.2.rest' } });
    expect(await selectNextEdge(db, { sourceNode: source, view: { confidence: 0.9 } })).toBeNull();
  });

  it('orders by numeric index, not lexical (next.2 before next.10)', async () => {
    const second = await makeNode('flow:second');
    const tenth = await makeNode('flow:tenth');
    await makeEdge({ targetId: tenth, name: 'next.10' });
    await makeEdge({ targetId: second, name: 'next.2' });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:second');
  });

  it('priority beats index (lower fires first — schema convention)', async () => {
    const a = await makeNode('flow:a');
    const b = await makeNode('flow:b');
    await makeEdge({ targetId: a, name: 'next.1', priority: 5 });
    await makeEdge({ targetId: b, name: 'next.9', priority: 1 });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:b');
  });

  it('an indexless routing name sorts after indexed ones', async () => {
    const indexed = await makeNode('flow:indexed');
    const bare = await makeNode('flow:bare');
    await makeEdge({ targetId: bare, name: 'next' });
    await makeEdge({ targetId: indexed, name: 'next.3' });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:indexed');
  });

  it('an unnamed edge routes via the derived-loc name segment', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({
      targetId: act,
      name: null,
      loc: deriveEdgeLoc('flow:classify', 'next', 'flow:act'),
    });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:act');
  });

  it('returns null when every condition is false (normal flow end, D7)', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({
      targetId: act,
      condition: { '==': [{ var: 'message.data.go' }, true] },
    });
    expect(await selectNextEdge(db, { sourceNode: source, view: { go: false } })).toBeNull();
  });

  it('an unevaluable condition throws EdgeConditionEvalError (fail loud, D15-sub)', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({
      targetId: act,
      condition: { frobnicate: [{ var: 'message.data.x' }, 1] }, // unknown operator
    });
    await expect(selectNextEdge(db, { sourceNode: source, view: {} })).rejects.toBeInstanceOf(
      EdgeConditionEvalError,
    );
  });

  it('soft-deleted edges and dead targets are invisible to routing', async () => {
    const act = await makeNode('flow:act');
    const gone = await makeNode('flow:gone');
    const e = await makeEdge({ targetId: gone, name: 'next.1' });
    await db.edge.update({ where: { id: e.id }, data: { deletedAt: new Date() } });
    const e2 = await makeEdge({ targetId: act, name: 'next.2' });
    void e2;
    const deadTarget = await makeNode('flow:dead');
    await makeEdge({ targetId: deadTarget, name: 'next.0' }); // would win by index…
    await db.node.update({ where: { id: deadTarget }, data: { deletedAt: new Date() } });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:flowmem:flow:act');
  });

  it('cross-memory edges compose the target URN from the TARGET memory', async () => {
    const other = await db.memory.create({
      data: {
        id: generateId(), organizationId: orgId, name: 'othermem',
        urn: 'walk-org:othermem', class: 'knowledge',
      },
    });
    const target = await db.node.create({
      data: { id: generateId(), memoryId: other.id, loc: 'flow:elsewhere', name: 'x', tags: [] },
    });
    await makeEdge({ targetId: target.id });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe('ama:node:walk-org:othermem:flow:elsewhere');
  });
});

describe('#721 slice 3: the runner dual-reads (type = next OR a routing name)', () => {
  const urnOf = (loc: string) => `ama:node:walk-org:flowmem:${loc}`;

  it('a type = next edge routes whatever its name says (a label that is not a routing name)', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({ targetId: act, name: 'a-plain-label', type: 'next' });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe(urnOf('flow:act'));
  });

  it('a type = next edge with no name routes, whatever segment its derived loc carries', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({ targetId: act, name: null, type: 'next', loc: deriveEdgeLoc('flow:classify', null, 'flow:act') });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe(urnOf('flow:act'));
  });

  it('an edge the backfill did not reach (type = relation, routing name) still routes: the name is read as today', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({ targetId: act, name: 'next.1', type: 'relation' });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe(urnOf('flow:act'));
  });

  it('an unnamed type = relation edge whose loc carries `next` still routes (the loc-derived fallback)', async () => {
    const act = await makeNode('flow:act');
    await makeEdge({ targetId: act, name: null, type: 'relation', loc: deriveEdgeLoc('flow:classify', 'next', 'flow:act') });
    const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(sel!.targetUrn).toBe(urnOf('flow:act'));
  });

  it('other types with a non-routing name never route, though they have no condition and so would always fire', async () => {
    for (const [i, type] of ['relation', 'depends_on', 'documents', 'Next', 'next.1'].entries()) {
      const t = await makeNode(`flow:other${i}`);
      await makeEdge({ targetId: t, name: `label-${i}`, type });
    }
    expect(await selectNextEdge(db, { sourceNode: source, view: {} })).toBeNull();
  });

  it('pin 1: the firing order is the same whether the edges are typed next (backfilled) or still relation (not reached)', async () => {
    // next.2 and next.10.x (indexed), next and next.a (no numeric index, sort last by loc), and one with priority 3 (last).
    const spec: Array<[string, number, string]> = [
      ['next', 0, 'flow:classify:next:t-bare'],
      ['next.a', 0, 'flow:classify:next.a:t-alpha'],
      ['next.10.x', 0, 'flow:classify:next.10.x:t-ten'],
      ['next.2', 0, 'flow:classify:next.2:t-two'],
      ['next.1', 3, 'flow:classify:next.1:t-prio'],
    ];
    async function firingOrder(type: string): Promise<string[]> {
      await db.edge.deleteMany({});
      for (const [name, priority, loc] of spec) {
        await makeEdge({ targetId: await makeNode(`flow:${loc.split(':t-')[1]}-${type}`), name, priority, loc, type });
      }
      const order: string[] = [];
      for (let i = 0; i < spec.length; i++) {
        const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
        order.push(sel!.edgeName);
        await db.edge.update({ where: { id: sel!.edgeId }, data: { deletedAt: new Date() } });
      }
      expect(await selectNextEdge(db, { sourceNode: source, view: {} })).toBeNull();
      return order;
    }
    const legacy = await firingOrder('relation');
    const typed = await firingOrder('next');
    expect(typed).toEqual(legacy);
    expect(typed).toEqual(['next.2', 'next.10.x', 'next', 'next.a', 'next.1']); // today's order (loc breaks the tie of the two index-less names)
  });

  it('a mix of typed and name-only edges keeps one order: priority, then name index, then loc', async () => {
    const a = await makeNode('flow:a');
    const b = await makeNode('flow:b');
    const c = await makeNode('flow:c');
    await makeEdge({ targetId: c, name: 'next.3', type: 'relation' }); // name only
    await makeEdge({ targetId: b, name: 'next.2', type: 'next' }); // typed
    await makeEdge({ targetId: a, name: 'a-label', type: 'next', priority: -1 }); // typed, lower priority value fires first
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sel = await selectNextEdge(db, { sourceNode: source, view: {} });
      order.push(sel!.targetUrn);
      await db.edge.update({ where: { id: sel!.edgeId }, data: { deletedAt: new Date() } });
    }
    expect(order).toEqual([urnOf('flow:a'), urnOf('flow:b'), urnOf('flow:c')]);
  });

  it('same priority: a typed edge with a label (no name index) fires after a name-only indexed edge, and ties go by loc', async () => {
    const labelled = await makeNode('flow:labelled');
    const indexed = await makeNode('flow:indexed');
    await makeEdge({ targetId: labelled, name: 'a-label', type: 'next', loc: 'flow:classify:a-label:t-1' });
    await makeEdge({ targetId: indexed, name: 'next.3', type: 'relation', loc: 'flow:classify:next.3:t-2' });
    const first = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(first!.targetUrn).toBe(urnOf('flow:indexed'));
    await db.edge.update({ where: { id: first!.edgeId }, data: { deletedAt: new Date() } });

    // two index-less edges at one priority (a typed label and a bare `next`) are ordered by loc, as before
    const bare = await makeNode('flow:bare');
    await makeEdge({ targetId: bare, name: 'next', type: 'relation', loc: 'flow:classify:zz-after:t-3' });
    const second = await selectNextEdge(db, { sourceNode: source, view: {} });
    expect(second!.targetUrn).toBe(urnOf('flow:labelled')); // 'flow:classify:a-label…' sorts before 'flow:classify:zz-after…'
  });
});
