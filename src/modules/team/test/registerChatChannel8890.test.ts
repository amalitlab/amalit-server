/**
 * #8890 (plan 5.1): a register entry names a team Channel only. A chatbot chat's Channel (`AGENT_CHAT`) is the same
 * "no match" as a Channel that does not exist, for the chat's own person too: the register never discloses a Channel.
 */
import { afterAll, beforeEach, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import type { Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { resolveChannelForOwner } from '../lib/register.js';
import { ensureChannelWithRoot } from '../../platform/lib/channels.js';

let ann: string, appId: string, chatChannelId: string, teamChannelId: string;
const ctx = (): Context => ({ db, userId: ann, roles: ['READER'] }) as Context;
const message = async (ref: string) => {
  try { await resolveChannelForOwner(ctx(), ref, { appId, organizationId: null } as never); return 'OK'; } catch (e) { return (e as Error).message; }
};

beforeEach(async () => {
  await cleanDb(db);
  ann = (await db.user.create({ data: { handle: `reg8890-${generateId()}` } })).id;
  const org = await db.organization.create({ data: { name: 'Register 8890', urn: `reg8890-${generateId().toLowerCase()}.test` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: ann, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Reg', urn: `${org.urn}:reg`, organizationId: org.id } })).id;
  const memory = await db.memory.create({ data: { name: 'home', urn: `${org.urn}:home`, organizationId: org.id, class: 'app', appId, createdBy: ann } });
  teamChannelId = (await ensureChannelWithRoot(db, { memoryId: memory.id, loc: 'chats:team', name: 'team', createdBy: ann })).channel.id;
  const root = await db.node.create({ data: { memoryId: memory.id, loc: 'chats:20261228-a', name: '20261228-a', nodeType: 'record', createdBy: ann, data: {} } });
  chatChannelId = (await db.channel.create({ data: {
    memoryId: memory.id, loc: root.loc, name: root.name, kind: 'AGENT_CHAT', chatRootNodeId: root.id, createdBy: ann,
    members: { create: [{ userId: ann }] },
  } })).id;
});
afterAll(async () => { await cleanDb(db); });

it('the team Channel resolves; the chat\'s Channel, even to its person, reads as a Channel that does not exist', async () => {
  expect(await message(teamChannelId)).toBe('OK');
  const missing = await message(generateId());
  expect(missing).not.toBe('OK');
  expect(await message(chatChannelId)).toBe(missing);
});
