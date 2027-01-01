/**
 * #9922, step 0 (reach): a body with a bare CR can be STORED through the API with the CR intact, and the document and the spec lint then run
 * the body-end pass over it. Before the fix the pass threw on some of these bodies, so one such body took down the Feature's whole document
 * and the lint of the node; after it both answer.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { lintSpec } from '../../../lib/specLint.js';

let admin: { id: string };
let draft: { id: string };
const as = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<unknown>>;
const Q = resolvers.Query as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<{ markdown: string }>>;

// Clark's row 1 and Bradley's body, each inside a spec-shaped body (the part the pass judges stands above the closing rule).
const BODIES = ['- i\r ```\n  ~~~\n```', '- i\r```\n  ```\n```'];

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Cr Org', urn: 'cr9922.example' } });
  admin = await db.user.create({ data: { githubId: 992201, githubUsername: 'cr-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs', draftCorpus: true }, as());
});

describe.each(BODIES)('#9922 reach: a stored body %j', (shape) => {
  const content = `# Feature: Bare CR [fx:992]\n\n- **Status:** Proposed\n- **Built:** Not built\n\n${shape}\n\n---\n\n## Where This Came From\n\n- tail\n`;

  it('is stored with its bare CR intact by the API writer', async () => {
    await M.createNode(null, { input: { memoryRef: draft.id, loc: 'fx:992', name: 'Feature: Bare CR', content } }, as());
    const stored = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'fx:992' } });
    expect(stored.content).toBe(content);
    expect(/\r(?!\n)/.test(stored.content ?? '')).toBe(true);
  });

  it('the document renders it and the spec lint answers', async () => {
    await M.createNode(null, { input: { memoryRef: draft.id, loc: 'fx:992', name: 'Feature: Bare CR', content } }, as());
    await db.node.updateMany({ where: { memoryId: draft.id, loc: 'fx:992' }, data: { role: 'spec', nodeType: 'info' } });
    const doc = await Q.specDocument(null, { memoryRef: draft.id, loc: 'fx:992' }, as());
    expect(doc.markdown).toContain('Bare CR');
    expect(() => lintSpec({ loc: 'fx:992', name: 'Feature: Bare CR', role: 'spec', content })).not.toThrow();
  });
});
