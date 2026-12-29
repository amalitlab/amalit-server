/**
 * #6909 (cor:sec:040:02): `startAgentSession` finds an existing user memory by (agent, user). If its owner encrypted a
 * `personal` one, its key is the owner's alone: an App session neither opens it nor holds its key, under any class. The
 * call is refused before the verifier is consulted, and leaves no session row and no held key. A key supplied for a
 * plaintext memory is not held either (a key is held only after the verifier of an encrypted memory passed).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { withTestOperationKey } from '../../../../../shared/test/operationKey.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { generateDataKey } from '../../../../../shared/lib/crypto.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

let orgId: string;
let agentId: string;
let secretAppId: string;

const ctx = (): Context => ({ workerCredential: null, db, appId: secretAppId, roles: [], organizationId: orgId });
const start = (key: string) =>
  withTestOperationKey(key, secretAppId, () =>
    resolvers.Mutation.startAgentSession({}, { agentRef: agentId, externalUserId: 'u6909' }, ctx()));

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'org-6909', urn: 'org-6909' } });
  orgId = org.id;
  agentId = (await db.agent.create({
    data: { id: generateId(), organizationId: orgId, urn: 'org-6909:juno', name: 'juno', type: 'CHATBOT', surfaces: ['api'] },
  })).id;
  secretAppId = (await db.app.create({
    data: { id: generateId(), organizationId: orgId, name: 'secret', urn: 'org-6909:secret', createUserPermission: 'IMPLICIT', identifyUserMethod: 'SECRET' },
  })).id;
  await db.appAgent.create({ data: { appId: secretAppId, agentId } });
});

describe('#6909: session start on a user memory its owner made an encrypted personal memory', () => {
  it('is refused with PERSONAL_MEMORY_ENCRYPTED, even with the right key: no session row, no held key', async () => {
    const key = generateDataKey().raw.toString('base64');
    const first = await start(key);
    const memoryId = first.memoryId!;
    await resolvers.Mutation.endAgentSession({}, { sessionId: first.id }, ctx());
    sessionKeyCache.clear();
    // The owner's encryption of a personal memory, reached here by reclassing the SECRET-born encrypted `private` one.
    await db.memory.update({ where: { id: memoryId }, data: { class: 'personal' } });
    const sessionsBefore = await db.session.count({ where: { memoryId } });

    await expect(start(key)).rejects.toMatchObject({ extensions: { code: 'PERSONAL_MEMORY_ENCRYPTED', memoryId } });

    expect(await db.session.count({ where: { memoryId } })).toBe(sessionsBefore);
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    expect(sessionKeyCache.getByMemoryId(memoryId)).toBeNull();
  });

  it('a wrong key gets the same refusal, so it says nothing about the key', async () => {
    const first = await start(generateDataKey().raw.toString('base64'));
    await db.memory.update({ where: { id: first.memoryId! }, data: { class: 'personal' } });
    await expect(start(generateDataKey().raw.toString('base64')))
      .rejects.toMatchObject({ extensions: { code: 'PERSONAL_MEMORY_ENCRYPTED' } });
  });

  it('a key supplied for a plaintext user memory is not held', async () => {
    const first = await start(generateDataKey().raw.toString('base64'));
    const memoryId = first.memoryId!;
    await resolvers.Mutation.endAgentSession({}, { sessionId: first.id }, ctx());
    sessionKeyCache.clear();
    await db.memory.update({ where: { id: memoryId }, data: { class: 'personal', isEncrypted: false, keyVerifier: null } });

    // Since main's member holding (findOrCreateAppMemberHolding), a SECRET start with a key on a plaintext holding is
    // refused outright; either way no key is held for the plaintext memory, which is what this pins.
    await expect(start(generateDataKey().raw.toString('base64')))
      .rejects.toMatchObject({ extensions: { code: 'APP_MEMBER_HOLDING_ENCRYPTION_CONFLICT' } });
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    expect(sessionKeyCache.getByMemoryId(memoryId)).toBeNull();
  });
  it('an anonymous start with a key (no externalUserId) gets a plaintext scratch memory and holds no key', async () => {
    // The guard "a key is held only for an encrypted memory" (startAgentSession's `parsedKey && memoryIsEncrypted`):
    // since main's member holding refuses a key on a plaintext holding first, this is the start that still reaches it.
    const anon = await withTestOperationKey(generateDataKey().raw.toString('base64'), secretAppId, () =>
      resolvers.Mutation.startAgentSession({}, { agentRef: agentId }, ctx()));
    const memoryId = anon.memoryId!;
    expect((await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).isEncrypted).toBe(false);
    expect(sessionKeyCache.refCount(memoryId)).toBe(0);
    expect(sessionKeyCache.getByMemoryId(memoryId)).toBeNull();
  });
});
