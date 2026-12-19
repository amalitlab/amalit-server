/**
 * #6630: every Prisma foreign key to `Agent` has a declared disposition for the Agent purge (#5839), and the table holds
 * nothing the schema no longer has. What this proves, and no more:
 * - each foreign key to `Agent` in the generated schema has an entry, no entry is stale, and each entry's `onDelete`
 *   is the schema's;
 * - each entry's disposition is one its `onDelete` can carry out, and a conditional one also says what refuses;
 * - a `blocks` kind is emitted by `blockersOf` and a `removes` kind by `removesOf` in `purge.ts`, each on a count over
 *   that entry's model and field.
 * It does not prove the purge behaves as the entry says (the `when` text and `retained` are documentation). A new
 * foreign key needs a table entry AND a purge change AND a behavioural test in `resolvers.purgeDeletedAgents5839.test.ts`;
 * those per-kind behavioural pins stay the proof of what the purge does.
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import {
  AGENT_FK_DISPOSITIONS,
  agentFkDispositionGaps,
  agentFkDispositionProblems,
  agentFkFieldsOf,
  type AgentFkDisposition,
} from './agentFkDisposition.js';

const purgeSource = readFileSync(new URL('./purge.ts', import.meta.url), 'utf8');

/**
 * The report counts each purge function emits: every `{ kind: '<K>', count: <expr> }` object literal in its body, with
 * the count expression's source text. Read with the TypeScript parser, so comments and type declarations do not count.
 */
function reportCountsIn(source: string, fnName: 'blockersOf' | 'removesOf'): Array<{ kind: string; count: string }> {
  const sf = ts.createSourceFile('purge.ts', source, ts.ScriptTarget.Latest, true);
  const out: Array<{ kind: string; count: string }> = [];
  let found = false;
  const visitBody = (n: ts.Node): void => {
    if (ts.isObjectLiteralExpression(n)) {
      const prop = (name: string) => n.properties.find((p): p is ts.PropertyAssignment =>
        ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name);
      const kind = prop('kind');
      const count = prop('count');
      if (kind && count && ts.isStringLiteral(kind.initializer)) out.push({ kind: kind.initializer.text, count: count.initializer.getText(sf) });
    }
    ts.forEachChild(n, visitBody);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === fnName && n.body) {
      found = true;
      visitBody(n.body);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!found) throw new Error(`purge.ts has no function ${fnName}`);
  return out;
}

/**
 * Where an entry's kind is not tied to its foreign key: the kind must be emitted by the right function (`blocks` by
 * `blockersOf`, `removes` by `removesOf`) on a count over the entry's model (`tx.<model>.count(`) whose argument names
 * the entry's field.
 */
function kindTieProblems(table: Readonly<Record<string, AgentFkDisposition>>, source: string): string[] {
  const counts = { blocks: reportCountsIn(source, 'blockersOf'), removes: reportCountsIn(source, 'removesOf') };
  const problems: string[] = [];
  for (const [key, d] of Object.entries(table)) {
    const [model, field] = key.split('.');
    const client = model[0].toLowerCase() + model.slice(1);
    for (const side of ['blocks', 'removes'] as const) {
      const kind = d[side]?.kind;
      if (!kind) continue;
      const tied = counts[side].some((c) => c.kind === kind
        && c.count.includes(`tx.${client}.count(`)
        && new RegExp(`\\b${field}\\b`).test(c.count));
      if (!tied) problems.push(`${key}: ${side} kind ${kind} is not a ${side === 'blocks' ? 'blockersOf' : 'removesOf'} count over ${client}.${field}`);
    }
  }
  return problems;
}

describe('#6630 Agent foreign-key disposition inventory', () => {
  it('reads the Agent foreign keys from the generated schema', () => {
    expect(agentFkFieldsOf(Prisma.dmmf.datamodel).map((f) => f.key)).toContain('Worker.agentId');
  });

  it('gives every current Agent foreign key a disposition, and keeps no stale entry', () => {
    expect(agentFkDispositionGaps(Prisma.dmmf.datamodel, AGENT_FK_DISPOSITIONS)).toEqual({ missing: [], stale: [], onDeleteChanged: [] });
  });

  it('flags a new Agent foreign key with no disposition, a stale entry and a changed or undeclared onDelete', () => {
    const real = Prisma.dmmf.datamodel;
    const agentFkWith = (onDelete: string | undefined) => (f: (typeof real.models)[number]['fields'][number]) =>
      f.kind === 'object' && f.type === 'Agent' ? { ...f, relationOnDelete: onDelete } : f;
    const fake = {
      models: [
        ...real.models.filter((m) => m.name !== 'Worker' && m.name !== 'Scope'),
        { name: 'FakeThing', fields: [{ name: 'agent', kind: 'object', type: 'Agent', relationFromFields: ['ownerAgentId'], relationOnDelete: 'Cascade' }] },
        { name: 'Worker', fields: real.models.find((m) => m.name === 'Worker')!.fields.map(agentFkWith('Cascade')) },
        { name: 'Scope', fields: real.models.find((m) => m.name === 'Scope')!.fields.map(agentFkWith(undefined)) },
      ],
    };
    const withoutModelGroup = Object.fromEntries(Object.entries(AGENT_FK_DISPOSITIONS).filter(([k]) => k !== 'ModelGroup.agentId'));
    const stale = { ...withoutModelGroup, 'Gone.agentId': AGENT_FK_DISPOSITIONS['ModelGroup.agentId'] };
    const gaps = agentFkDispositionGaps(fake, stale);
    expect(gaps.missing).toEqual(['FakeThing.ownerAgentId', 'ModelGroup.agentId']);
    expect(gaps.stale).toEqual(['Gone.agentId']);
    expect(gaps.onDeleteChanged).toEqual([
      'Scope.agentId: Cascade in the table, not declared in the schema (declare onDelete explicitly)',
      'Worker.agentId: Restrict in the table, Cascade in the schema',
    ]);
  });

  it('states a disposition that the foreign key action can carry out', () => {
    expect(agentFkDispositionProblems(AGENT_FK_DISPOSITIONS)).toEqual([]);
  });

  it('refuses a disposition the action cannot carry out, or a conditional one that says nothing of the other rows', () => {
    const problems = agentFkDispositionProblems({
      'A.none': { onDelete: 'Cascade' },
      'A.removesOnSetNull': { onDelete: 'SetNull', removes: { kind: 'K', when: 'any row' } },
      'A.retainedOnCascade': { onDelete: 'Cascade', retained: { when: 'any row' }, removes: { kind: 'K', when: 'any row' } },
      'A.restrictRemoves': { onDelete: 'Restrict', blocks: { kind: 'K', when: 'any row' }, removes: { kind: 'K', when: 'any row' } },
      'A.noActionRetains': { onDelete: 'NoAction', blocks: { kind: 'K', when: 'any row' }, retained: { when: 'any row' } },
      'A.cascadeBlocksSome': { onDelete: 'Cascade', blocks: { kind: 'K', when: 'not ended' } },
      'A.setNullBlocksSome': { onDelete: 'SetNull', blocks: { kind: 'K', when: 'not ended' } },
      'A.cascadeRemovesSome': { onDelete: 'Cascade', removes: { kind: 'K', when: 'revoked' } },
      'A.setNullRetainsSome': { onDelete: 'SetNull', retained: { when: 'ended' } },
    });
    expect(problems).toEqual([
      'A.none: no disposition',
      'A.removesOnSetNull: removes rows, but onDelete is SetNull, not Cascade',
      'A.removesOnSetNull: SetNull with nothing retained must refuse every row',
      'A.retainedOnCascade: leaves its rows, but onDelete is Cascade, not SetNull',
      'A.restrictRemoves: onDelete Restrict can only refuse',
      'A.noActionRetains: onDelete NoAction can only refuse',
      'A.cascadeBlocksSome: Cascade with no removal must refuse every row',
      'A.setNullBlocksSome: SetNull with nothing retained must refuse every row',
      'A.cascadeRemovesSome: removes only some rows (revoked) and refuses none of the others',
      'A.setNullRetainsSome: retains only some rows (ended) and refuses none of the others',
    ]);
  });

  it('ties each blocks kind to a blockersOf count, and each removes kind to a removesOf count, over its model and field', () => {
    expect(kindTieProblems(AGENT_FK_DISPOSITIONS, purgeSource)).toEqual([]);
  });

  it('refuses a kind emitted for another foreign key, by the other function, or only in a comment', () => {
    const t = AGENT_FK_DISPOSITIONS;
    const commentOnly = `${purgeSource}\n// { kind: 'FAKE_ONLY_IN_A_COMMENT', count: await tx.fakeThing.count({ where: { ownerAgentId: id } }) }\n`;
    expect(kindTieProblems({
      // QA's surviving mutant (#6986): a real kind, but another key's.
      'ChannelReadState.agentId': { ...t['ChannelReadState.agentId'], removes: { kind: 'SCOPE', when: 'any row' } },
      // LOCAL F1: a removal kind named as a blocker.
      'Worker.agentId': { ...t['Worker.agentId'], blocks: { kind: 'SCOPE', when: 'any row' } },
      // BLIND F1: a new key that borrows a counted kind.
      'FakeThing.ownerAgentId': { onDelete: 'Cascade', removes: { kind: 'SCOPE', when: 'any row' } },
      // A blocker kind named as a removal.
      'AppRun.agentId': { onDelete: 'Cascade', removes: { kind: 'APP_RUN', when: 'any row' } },
    }, commentOnly)).toEqual([
      'ChannelReadState.agentId: removes kind SCOPE is not a removesOf count over channelReadState.agentId',
      'Worker.agentId: blocks kind SCOPE is not a blockersOf count over worker.agentId',
      'FakeThing.ownerAgentId: removes kind SCOPE is not a removesOf count over fakeThing.ownerAgentId',
      'AppRun.agentId: removes kind APP_RUN is not a removesOf count over appRun.agentId',
    ]);
    expect(kindTieProblems({ 'FakeThing.ownerAgentId': { onDelete: 'Cascade', removes: { kind: 'FAKE_ONLY_IN_A_COMMENT', when: 'any row' } } }, commentOnly))
      .toEqual(['FakeThing.ownerAgentId: removes kind FAKE_ONLY_IN_A_COMMENT is not a removesOf count over fakeThing.ownerAgentId']);
  });
});
