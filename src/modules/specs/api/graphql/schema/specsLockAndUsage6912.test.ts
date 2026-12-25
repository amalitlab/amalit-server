/**
 * #6912: pins for the two specs doors #6821 left unpinned.
 * - `retireSpec` asks `writeAuthorityLocks.first` for the spec's memory inside its transaction, BEFORE any advisory lock
 *   (the loc lock included): dropping the call, or moving it after the loc lock, turns the first case red.
 * - `searchReplaceInSpecNodes` announces each node it wrote through `core`'s slot `nodesUsed`, once, after the commit,
 *   and announces nothing for a preview or a refused apply (cor:dmo:080:02: one usage event is one operation on one node).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { coreNeeds, type NodeUse } from '../../../../core/needs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let admin: { id: string };
let mem: { id: string };
const ctx = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['ADMIN'], clientId: 'pin-6912' });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const node = (loc: string) =>
  db.node.create({ data: { id: generateId(), memoryId: mem.id, loc, name: loc, content: 'cat', role: 'spec' } });

let seen: Array<{ use: NodeUse; ids: string[]; client: string | undefined }>;
let putBack: () => void;
let restoreRules: (() => void) | null = null;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Pin 6912', urn: 'pin6912.example' } });
  admin = await db.user.create({ data: { githubId: 691201, githubUsername: 'pin6912-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  mem = await M.createMemory!(null, { orgRef: org.id, name: 'specs-draft', draftCorpus: true }, ctx());
  putBack = coreNeeds.clearForTests();
  putBack();
  seen = [];
  coreNeeds.provide('nodesUsed', 'pin-6912', (_db, use, nodes, user) => {
    seen.push({ use, ids: nodes.map((n) => n.id), client: user.clientId ?? undefined });
  });
});

afterEach(() => {
  restoreRules?.();
  restoreRules = null;
  putBack();
});

describe('#6912 retireSpec asks the write-authority fence first', () => {
  it('asks `first` for the spec memory on its transaction, holding no advisory lock yet', async () => {
    const spec = await M.createSpecNode!(null, { input: {
      memoryRef: mem.id, loc: 't:010:01', name: 'Spec', role: 'spec', content: '# Title\n\nBody.', abstract: 'About.', tags: ['spec'],
    } }, ctx());
    const { revSeq } = await db.node.findUniqueOrThrow({ where: { id: spec.id } });

    const asks: Array<{ memoryId: string; inTx: boolean; advisoryHeld: number }> = [];
    const was = coreNeeds.use('memoryAccessRules');
    const rules = was();
    const fence = rules.writeAuthorityLocks;
    coreNeeds.provide('memoryAccessRules', 'platform', () => ({
      ...rules,
      writeAuthorityLocks: {
        ...fence,
        first: async (ask) => {
          const [row] = await ask.tx.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted`;
          const inTx = typeof (ask.tx as { $transaction?: unknown }).$transaction !== 'function';
          asks.push({ memoryId: ask.memoryId, inTx, advisoryHeld: row!.n });
          return fence.first(ask);
        },
      },
    }));
    restoreRules = () => coreNeeds.provide('memoryAccessRules', 'platform', was);

    await M.retireSpec!(null, { input: { ref: spec.id, form: 'RESCIND', expectedRevision: revSeq, reason: 'r', summary: 's' } }, ctx());

    expect(asks[0]).toEqual({ memoryId: mem.id, inTx: true, advisoryHeld: 0 });
  });
});

describe('#6912 searchReplaceInSpecNodes announces the nodes it wrote', () => {
  const request = (ids: string[], rest: Record<string, unknown>) =>
    ({ input: { memoryRef: mem.id, nodeRefs: ids, oldText: 'cat', newText: 'dog', fields: ['content'], ...rest } });
  const writes = () => seen.filter((s) => s.use === 'write');

  it('once, naming each changed node once, with the client; nothing for the preview or a refused apply', async () => {
    const [a, b] = [await node('pas:010:01'), await node('pas:010:02')];
    const ids = [a.id, b.id];
    const preview = await M.searchReplaceInSpecNodes!(null, request(ids, { dryRun: true }), ctx());
    expect(writes()).toEqual([]);

    await expect(M.searchReplaceInSpecNodes!(null, request(ids, { dryRun: false, expectedPlan: '0'.repeat(64) }), ctx())).rejects.toThrow();
    expect(writes()).toEqual([]);

    await M.searchReplaceInSpecNodes!(null, request(ids, { dryRun: false, expectedPlan: preview.plan }), ctx());
    expect(writes().map((w) => ({ ...w, ids: [...w.ids].sort() }))).toEqual([{ use: 'write', ids: [...ids].sort(), client: 'pin-6912' }]);
  });
});
