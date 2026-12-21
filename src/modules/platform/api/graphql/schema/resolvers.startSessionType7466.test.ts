/**
 * amalit-server#7466: `SessionInput.type` is a `String` on the wire and a `SessionType` in the database. A value that is
 * not one of the four reached Prisma and came back as INTERNAL_SERVER_ERROR. A client's bad value is its typed
 * refusal (cor:api:140:01): BAD_USER_INPUT naming the four allowed values, judged before any write, and never
 * repeating the value sent (#5225). Omitted or null still means DEVELOPER; the SDL type stays `String`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let org: { id: string; urn: string };
let user: { id: string };
let app: { id: string; urn: string };
let worker: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const s = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'st-org', urn: `st-${s}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 74661, githubUsername: `st-${s}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  const agent = await db.agent.create({
    data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:be`, name: 'BE', visibility: 'ORGANIZATION', personaRole: 'backend-engineer' },
  });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  worker = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name: 'Dara', slug: 'dara' } });
  await serveEveryAgent(db);
});

const ctx = () => ({ db, userId: user.id, roles: ['READER'], clientId: `user:${user.id}` }) as unknown as Context;
const workerUrn = () => `hrn:worker:${org.urn}:team:dara`;
const start = (input: Record<string, unknown>) =>
  resolvers.Mutation.startSession({}, { input: { id: generateId(), workerRef: workerUrn(), ...input } }, ctx());

describe('#7466 startSession: a type that is not a SessionType', () => {
  it.each(['NOPE_TYPE', 'developer', 'Chatbot', ''])('%j is BAD_USER_INPUT naming the four values, without the value sent', async (bad) => {
    const error = await start({ type: bad }).then(() => null, (e: unknown) => e as GraphQLError);
    expect(error?.extensions?.code).toBe('BAD_USER_INPUT');
    for (const allowed of ['DEVELOPER', 'CHATBOT', 'AUTOMATION', 'EDGE']) expect(error?.message).toContain(allowed);
    if (bad) expect(error?.message).not.toContain(bad);
  });

  it('a refused type writes nothing: no session, and no working memory made for the worker', async () => {
    expect((await db.worker.findUniqueOrThrow({ where: { id: worker.id }, select: { memoryId: true } })).memoryId).toBeNull();
    await expect(start({ type: 'NOPE_TYPE' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(await db.session.count()).toBe(0);
    expect((await db.worker.findUniqueOrThrow({ where: { id: worker.id }, select: { memoryId: true } })).memoryId).toBeNull();
  });

  it.each([[undefined, 'DEVELOPER'], [null, 'DEVELOPER'], ['CHATBOT', 'CHATBOT']] as const)('type %j starts a %s session', async (type, expected) => {
    const started = await start({ type }) as { id: string };
    expect((await db.session.findUniqueOrThrow({ where: { id: started.id }, select: { type: true } })).type).toBe(expected);
  });
});
