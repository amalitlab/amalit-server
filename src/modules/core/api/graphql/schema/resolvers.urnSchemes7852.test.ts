/**
 * hadron-server#7852: the server writes `ama:`; `hrn:` and `urn:` stay read. The same URN in all three spellings
 * resolves to the same entity at the resolver, for each kind `resolveUrn` knows, and for the entity-ref queries
 * (`node(ref)`, `memory(ref)`), which the portal and the clients call with whatever a stored link holds.
 * (Parser-level equality is in `src/shared/test/urnEmitsAma7852.test.ts`.)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const ORG_URN = 'schemes7852-org';
const MEM_URN = `${ORG_URN}:mem`;
const AGENT_URN = `${ORG_URN}:the-agent`;
const APP_URN = `${ORG_URN}:the-app`;
const SCHEMES = ['ama', 'hrn', 'urn'] as const;

let org: { id: string };
let memory: { id: string };
let node: { id: string };
let member: { id: string };

const ctx = (): Context => ({ workerCredential: null, db, userId: member.id, roles: ['READER'] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: ORG_URN, urn: ORG_URN } });
  memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: MEM_URN, name: 'mem', class: 'knowledge', visibility: 'ORGANIZATION' } });
  node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'topic', name: 'Topic' } });
  await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: AGENT_URN, name: 'the-agent' } });
  await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: APP_URN, name: 'the-app' } });
  member = await db.user.create({ data: { id: generateId(), githubId: 7852, githubUsername: 'schemes7852-member', handle: 'schemes7852-h', roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: member.id, role: 'ADMIN' } });
});

describe('#7852 resolveUrn: one answer for ama:, hrn: and urn:', () => {
  const KINDS: Array<[string, string]> = [
    ['memory', `memory:${MEM_URN}`], ['node', `node:${MEM_URN}:topic`], ['org', `org:${ORG_URN}`],
    ['agent', `agent:${AGENT_URN}`], ['app', `app:${APP_URN}`], ['user', 'user:schemes7852-h'],
  ];
  it.each(KINDS)('%s', async (_kind, rest) => {
    const answers = await Promise.all(SCHEMES.map((s) => resolvers.Query.resolveUrn({}, { urn: `${s}:${rest}` }, ctx())));
    expect(answers[0]).not.toBeNull();
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it('a name that is none of them resolves to nothing, in every scheme', async () => {
    for (const s of SCHEMES) expect(await resolvers.Query.resolveUrn({}, { urn: `${s}:node:${MEM_URN}:no-such-loc` }, ctx())).toBeNull();
  });
});

describe('#7852 the entity-ref queries take the three spellings of one URN', () => {
  it('node(ref) and memory(ref)', async () => {
    for (const s of SCHEMES) {
      const n = await resolvers.Query.node({}, { ref: `${s}:node:${MEM_URN}:topic` }, ctx());
      expect(n?.id, s).toBe(node.id);
      const m = await resolvers.Query.memory({}, { ref: `${s}:memory:${MEM_URN}` }, ctx());
      expect(m?.id, s).toBe(memory.id);
    }
  });
});
