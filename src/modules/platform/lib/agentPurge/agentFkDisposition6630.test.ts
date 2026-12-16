/**
 * #6630: every Prisma foreign key to `Agent` has an explicit disposition for the Agent purge (#5839), and the table
 * holds nothing the schema no longer has. A new referencing field fails here until someone decides whether it blocks
 * a purge, goes with the Agent, or is left in place, and the purge's report says so. The per-kind behavioral pins
 * stay in `resolvers.purgeDeletedAgents5839.test.ts`; this file proves only that the inventory is complete.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { AGENT_FK_DISPOSITIONS, agentFkFieldsOf, agentFkDispositionGaps } from './agentFkDisposition.js';

const purgeSource = readFileSync(new URL('./purge.ts', import.meta.url), 'utf8');
/** The report kinds `purge.ts` emits (`{ kind: 'X', count: … }`). */
const purgeKinds = new Set([...purgeSource.matchAll(/kind: '([A-Z_]+)'/g)].map((m) => m[1]));

describe('#6630 Agent foreign-key disposition inventory', () => {
  it('reads the Agent foreign keys from the generated schema', () => {
    const fields = agentFkFieldsOf(Prisma.dmmf.datamodel);
    // 21 at de10853ef9 (the issue's census); a change here is a schema change that needs a disposition.
    expect(fields.map((f) => f.key)).toContain('Worker.agentId');
    expect(fields.length).toBeGreaterThanOrEqual(21);
  });

  it('gives every current Agent foreign key a disposition, and keeps no stale entry', () => {
    expect(agentFkDispositionGaps(Prisma.dmmf.datamodel, AGENT_FK_DISPOSITIONS)).toEqual({ missing: [], stale: [], onDeleteChanged: [] });
  });

  it('flags a new Agent foreign key with no disposition, a stale entry and a changed onDelete', () => {
    const real = Prisma.dmmf.datamodel;
    const fake = {
      models: [
        ...real.models.filter((m) => m.name !== 'Worker'),
        { name: 'FakeThing', fields: [{ name: 'agent', kind: 'object', type: 'Agent', relationFromFields: ['ownerAgentId'], relationOnDelete: 'Cascade' }] },
        { name: 'Worker', fields: real.models.find((m) => m.name === 'Worker')!.fields.map((f) =>
          f.kind === 'object' && f.type === 'Agent' ? { ...f, relationOnDelete: 'Cascade' } : f) },
      ],
    };
    const withoutScope = Object.fromEntries(Object.entries(AGENT_FK_DISPOSITIONS).filter(([k]) => k !== 'Scope.agentId'));
    const stale = { ...withoutScope, 'Gone.agentId': AGENT_FK_DISPOSITIONS['Scope.agentId'] };
    const gaps = agentFkDispositionGaps(fake, stale);
    expect(gaps.missing).toEqual(['FakeThing.ownerAgentId', 'Scope.agentId']);
    expect(gaps.stale).toEqual(['Gone.agentId']);
    expect(gaps.onDeleteChanged).toEqual(['Worker.agentId: Restrict in the table, Cascade in the schema']);
  });

  it('states a disposition that the foreign key action can carry out', () => {
    for (const [key, d] of Object.entries(AGENT_FK_DISPOSITIONS)) {
      expect(d.blocks || d.removes || d.retained, `${key} has no disposition`).toBeTruthy();
      // Only a cascading key removes rows with the Agent; only a SetNull key leaves its row in place; a Restrict key can
      // only refuse (its row must be gone first).
      if (d.removes) expect(d.onDelete, `${key} removes rows`).toBe('Cascade');
      if (d.retained) expect(d.onDelete, `${key} leaves its row`).toBe('SetNull');
      if (d.onDelete === 'Restrict') expect(d.blocks && !d.removes && !d.retained, `${key} is Restrict`).toBeTruthy();
      // A cascading key with no removal would delete rows the report does not count; it must refuse instead.
      if (d.onDelete === 'Cascade' && !d.removes) expect(d.blocks?.when, `${key} cascades unreported`).toBe('any row');
      // A SetNull key that neither refuses every row nor states what is left would clear the Agent silently.
      if (d.onDelete === 'SetNull' && !d.retained) expect(d.blocks?.when, `${key} is cleared unreported`).toBe('any row');
    }
  });

  it('names report kinds that the purge emits', () => {
    for (const [key, d] of Object.entries(AGENT_FK_DISPOSITIONS)) {
      if (d.blocks) expect(purgeKinds, `${key} blocks as ${d.blocks.kind}`).toContain(d.blocks.kind);
      if (d.removes) expect(purgeKinds, `${key} removes as ${d.removes.kind}`).toContain(d.removes.kind);
    }
  });
});
