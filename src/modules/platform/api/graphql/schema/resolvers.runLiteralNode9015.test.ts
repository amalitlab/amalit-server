/**
 * amalit-server#9015 (QAIS = A; Victor's addition on the issue, issuecomment-8125670462): running a node and
 * its `renderRunNode` preview compile the run node's own body as a template (`assembleRunNodePrompt`). A literal
 * node (`record`, `chat-message`, run-written `data.appRunId`) is text there too: its include tags and its
 * `{{variables}}` reach the prompt exactly as stored, and the caller's arguments fill nothing in it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let ownerId: string;
let home: { id: string; urn: string };

const node = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId: home.id, loc, name: loc, nodeType: 'info', content, tags: [], ...extra } as never });

beforeEach(async () => {
  await cleanDb(db);
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'rl-org', urn: 'rl-org' } })).id;
  ownerId = (await db.user.create({ data: { githubId: 469015, githubUsername: `rl-${generateId()}`, roles: [] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
  home = await db.memory.create({ data: { id: generateId(), name: 'rl', urn: `rl-org:home-${generateId().slice(-6)}`, class: 'group', visibility: 'GROUP', organizationId: orgId } as never });
  await db.memoryMember.create({ data: { memoryId: home.id, userId: ownerId, role: 'writer' } });
  await node('snip', 'SNIP');
});

const ctx = () => ({ db, userId: ownerId, roles: [], clientId: `user:${ownerId}` }) as unknown as Context;
const run = (loc: string) =>
  resolvers.Mutation.runTask({}, { nodeRef: `hrn:node:${home.urn}:${loc}`, args: { who: 'ARG' } }, ctx()) as Promise<string>;
const preview = (loc: string) =>
  (resolvers.Query as any).renderRunNode({}, { nodeRef: `hrn:node:${home.urn}:${loc}`, args: { who: 'ARG' } }, ctx()) as Promise<string>;

const BODY = 'A [{{> snip}}] {{who}} B';

describe('#9015: a runnable literal node is run as written', () => {
  for (const [kind, extra] of [
    ['a record', { nodeType: 'record' }],
    ['a chat-message', { nodeType: 'chat-message' }],
    ['a run-written info node', { data: { appRunId: 'run-1' } }],
  ] as const) {
    it(`${kind}: runTask and the renderRunNode preview keep its tags and variables as text`, async () => {
      await node('tasks:lit', BODY, { isRunnable: true, ...extra });
      expect(await run('tasks:lit')).toContain(BODY);
      expect(await preview('tasks:lit')).toContain(BODY);
    });
  }

  it('control: an ordinary runnable info node is compiled', async () => {
    await node('tasks:tpl', BODY, { isRunnable: true });
    expect(await run('tasks:tpl')).toContain('A [SNIP] ARG B');
    expect(await preview('tasks:tpl')).toContain('A [SNIP] ARG B');
  });
});
