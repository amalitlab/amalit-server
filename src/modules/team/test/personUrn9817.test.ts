/**
 * #9817 (#9745, #9785, #9791): one rule for "a person's URN": null for an erased person (deletedAt) and a merged-away one (mergedInto),
 * both of whom keep a tombstone handle that WOULD form a URN; otherwise the URN of the handle. One pin per site, each for a normal, a
 * merged and an erased person: the normal person's output is what it was; the tombstone gets no URN (and, on the ticker, no name).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { personUrn, userUrn } from '../../auth/lib/userHandle.js';
import { loadCommentActor } from '../../core/api/graphql/schema/resolvers.comments.js';
import { resolveRevisionEditor } from '../../core/api/graphql/schema/resolvers.typeFields.js';
import { batchHumanNames, renderNodeReadProjection, renderSignatureLine, type ReadProjectionNode } from '../../core/mcp/readProjection.js';
import { tickerFieldResolvers } from '../api/graphql/schema/resolvers.ticker.js';

const T = tickerFieldResolvers as any;
let n = 0;
let normal: { id: string; handle: string };
let merged: { id: string; handle: string };
let erased: { id: string; handle: string };
let viewer: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  n = Math.floor(Math.random() * 1_000_000);
  let seq = 0;
  const user = (tag: string, extra: Record<string, unknown>) =>
    db.user.create({ data: { githubId: 917_000_000 + n * 100 + ++seq, githubUsername: `p9817-${tag}-${n}`, roles: ['READER'], name: `Name ${tag}`, ...extra } }) as Promise<{ id: string; handle: string }>;
  normal = await user('normal', { handle: `normal-${n}` });
  merged = await user('merged', { handle: `merged-${(1e15 + n).toString(16).slice(0, 16)}` });
  erased = await user('erased', { handle: `deleted-${(1e11 + n).toString(16).slice(0, 12)}`, deletedAt: new Date() });
  viewer = await user('viewer', { handle: `viewer-${n}`, roles: ['ADMIN'] });
  await db.userMerge.create({ data: { sourceUserId: merged.id, targetUserId: normal.id, mergedBy: normal.id } });
});

const ctx = (): Context => ({ workerCredential: null, db, userId: viewer.id, roles: ['ADMIN'] });

describe('#9817 personUrn: the one rule', () => {
  const row = (extra: object) => ({ handle: 'some-handle', deletedAt: null, mergedInto: null, ...extra });
  it('a normal person has the URN of the handle; an erased or merged-away one has none', () => {
    expect(personUrn(row({}))).toBe(userUrn('some-handle'));
    expect(personUrn(row({ deletedAt: new Date() }))).toBeNull();
    expect(personUrn(row({ mergedInto: { sourceUserId: 'x' } }))).toBeNull();
    expect(personUrn(row({ handle: null }))).toBeNull();
  });
  it('a row read without deletedAt or mergedInto cannot apply the rule: it throws, it does not read "not erased"', () => {
    expect(() => personUrn({ handle: 'some-handle' } as never)).toThrow(/deletedAt and mergedInto/);
    expect(() => personUrn({ handle: 'some-handle', deletedAt: null } as never)).toThrow(/deletedAt and mergedInto/);
  });
});

describe('#9817 the sites', () => {
  it('loadCommentActor (the comment, question and task refs)', async () => {
    expect((await loadCommentActor(ctx(), 'user', normal.id))?.urn).toBe(userUrn(normal.handle));
    for (const t of [merged, erased]) expect(await loadCommentActor(ctx(), 'user', t.id)).toMatchObject({ handle: t.handle, urn: null });
  });

  it('a revision editor candidate (resolveRevisionEditor)', async () => {
    expect(await resolveRevisionEditor(ctx(), [normal.id])).toEqual({ handle: normal.handle, urn: userUrn(normal.handle) });
    expect(await resolveRevisionEditor(ctx(), [merged.id])).toEqual({ handle: merged.handle, urn: null });
    expect(await resolveRevisionEditor(ctx(), [erased.id])).toBeNull(); // erased: never a hit (deletedAt: null in the lookup)
  });

  it('the ticker owner: no URN and no name, never the tombstone handle in the name\'s place', async () => {
    const owner = (u: { id: string }) => T.Ticker.owner({ ownerWorkerId: null, ownerUserId: u.id }, {}, ctx());
    expect(await owner(normal)).toMatchObject({ id: normal.id, name: 'Name normal', handle: normal.handle, urn: userUrn(normal.handle) });
    for (const t of [merged, erased]) {
      const o = await owner(t);
      expect(o).toMatchObject({ id: t.id, urn: null, name: null });
      expect(JSON.stringify(o)).not.toContain('ama:user:');
    }
  });

  it('the MCP read: signers and the approver by URN; an erased or merged-away person is a former user', async () => {
    const names = await batchHumanNames([], [normal.id, merged.id, erased.id]);
    expect([...names.keys()]).toEqual([normal.id]);
    expect(names.get(normal.id)).toBe(userUrn(normal.handle));
    const status = (id: string) => ({
      signatures: [{ signerId: id, state: 'CURRENT', revision: 1, passkeyLabel: 'k' }], integrityProblems: 0,
    }) as never;
    const line = async (id: string, withNames: boolean) => renderSignatureLine(status(id), withNames ? await batchHumanNames([], [id]) : undefined);
    for (const withNames of [true, false]) {
      expect(await line(normal.id, withNames)).toContain(userUrn(normal.handle)!);
      for (const t of [merged, erased]) {
        const l = await line(t.id, withNames);
        expect(l).toContain('a former user');
        expect(l).not.toContain(t.handle);
      }
    }
  });

  it('the MCP read: "Authored by human" and the approval line, in a batch and out of one', async () => {
    const node = (who: string) => ({
      id: 'n1', revSeq: 3, createdByWorkerId: null, createdByAgentId: null, updatedByWorkerId: null, updatedByAgentId: null,
      authorshipKind: 'HUMAN', authoredByTask: null, authoredByRevision: null, authoredByHuman: who, authoredAt: new Date(),
      approvedRevNo: 3, contentRevSeq: 3, approvedBy: who, approvedByInfo: null, approvedAt: new Date(), approvalHash: 'h',
      name: 'N', loc: 'a:b', memoryId: 'm1', description: null, nodeType: 'doc', role: null, isRunnable: null, tags: [], seq: null,
      properties: {}, data: {}, content: 'x', abstract: null, abstractOriginHash: null, memory: { isEncrypted: false }, outgoingEdges: [], incomingEdges: [],
    }) as unknown as ReadProjectionNode;
    const render = async (id: string, batch: boolean) => renderNodeReadProjection(node(id), 'content', {
      memoryUrnOf: async () => 'hrn:mem:x:y',
      ...(batch ? { batch: { reports: new Map(), taskRefs: new Map(), humanNames: await batchHumanNames([node(id)]), feedback: new Map() } } : {}),
    } as never);
    for (const batch of [true, false]) {
      const normalText = await render(normal.id, batch);
      expect(normalText).toContain(`Authored by human: ${userUrn(normal.handle)}`);
      expect(normalText).toContain(`by ${userUrn(normal.handle)} at`);
      for (const t of [merged, erased]) {
        const text = await render(t.id, batch);
        expect(text).not.toContain(t.handle);
        expect(text).not.toContain('ama:user:');
        expect(text).toContain('Authored by human');
        expect(text).toContain('by a former user at');
      }
    }
  });
});
