/**
 * amalit-server#8859 A3: `myChats` reads each home's `isEncrypted` in the one read of the page's home memories, not once
 * more per chat. No behaviour change: the answers (which chats list and what title each gets) are pinned for a plaintext
 * home, an encrypted home whose key is cached, and an encrypted home with no key cached. The cost is pinned by counting the
 * per-memory encryption reads (`memory.findUniqueOrThrow`, what `getMemoryEncryptionInfo` issues) through a counting client.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { encryptNodeFieldsWithKey } from '../../../../core/lib/nodeCrypto.js';
import { makeKeyVerifier } from '../../../../core/lib/memoryUnlock.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as any;
let member: { id: string }, agent: { id: string };
const keyOf: Record<string, ReturnType<typeof generateDataKey>> = {};

/** A shared chat of an App team space with one message; the message is encrypted when the home is. */
async function home(orgId: string, orgUrn: string, tag: string, encrypted: boolean) {
  // One team space per (App, Agent): each home has its own App, installed with the Agent, the member in each.
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: tag, urn: `${orgUrn}:${tag}` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member.id, role: 'member' } });
  const appId = app.id;
  const key = generateDataKey();
  const memory = await db.memory.create({ data: {
    id: generateId(), organizationId: orgId, urn: `m8859-${tag}-${generateId().slice(-8).toLowerCase()}`, name: tag, class: 'app', appId,
    sharedMemoryOfAgentId: agent.id, ...(encrypted ? { isEncrypted: true, keyVerifier: makeKeyVerifier(key), vectorIndexEnabled: false } : {}),
  } });
  keyOf[tag] = key;
  const loc = `chats:${tag}`;
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, nodeType: 'record', data: { scope: 'shared' } } });
  const msg = { content: `first message of ${tag}`, abstract: null, data: null };
  const stored = encrypted ? encryptNodeFieldsWithKey(msg, key) : msg;
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: `${loc}:messages:001-u`, name: 'm', nodeType: 'record', content: stored.content } });
  return memory;
}

/** The caller's client with every `memory.findUniqueOrThrow` counted. */
function counting(counter: { reads: number }): Context['db'] {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'memory') {
        return new Proxy(target.memory, {
          get(m, method) {
            const v = Reflect.get(m, method, m);
            if (method === 'findUniqueOrThrow') return (...a: unknown[]) => { counter.reads++; return (v as any).apply(m, a); };
            return typeof v === 'function' ? v.bind(m) : v;
          },
        });
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as Context['db'];
}

describe('#8859 A3: myChats reads each home\'s encryption flag with the page\'s home read', () => {
  beforeEach(async () => {
    await cleanDb(db);
    member = await db.user.create({ data: { id: generateId(), githubId: 8859_001, githubUsername: 'u8859', handle: 'u8859' } });
    const org = await db.organization.create({ data: { id: generateId(), name: 'o8859', urn: `o8859-${generateId().slice(-8).toLowerCase()}` } });
    agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'bot', urn: `${org.urn}:bot`, visibility: 'PUBLIC' } });
    await home(org.id, org.urn, 'plain', false);
    const unlocked = await home(org.id, org.urn, 'unlocked', true);
    await home(org.id, org.urn, 'locked', true);
    sessionKeyCache.set(generateId(), unlocked.id, keyOf.unlocked, { memoryClass: 'private' });
  });

  it('lists the three homes\' chats with the same titles, and reads no per-chat encryption flag', async () => {
    const counter = { reads: 0 };
    const rows = await Q.myChats(null, { agentRef: agent.id }, { db: counting(counter), userId: member.id, roles: ['READER'] } as Context);
    const titles = Object.fromEntries(rows.map((r: { loc: string; title: string }) => [r.loc, r.title]));
    expect(Object.keys(titles).sort()).toEqual(['chats:locked', 'chats:plain', 'chats:unlocked']);
    expect(titles['chats:plain']).toBe('first message of plain');
    expect(titles['chats:unlocked']).toBe('first message of unlocked');
    expect(titles['chats:locked']).not.toContain('first message of locked');
    expect(titles['chats:locked']).not.toMatch(/^enc:/);
    expect(counter.reads).toBe(0);
  });
});
