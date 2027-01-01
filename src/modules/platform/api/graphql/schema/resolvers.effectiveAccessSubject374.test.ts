/**
 * #374 — `effectiveAccess` not-found answers carry `extensions.subject`
 * ('user' | 'resource') so a client can tell which input missed without
 * parsing the message. Holger's ruling QJG = A: the code stays `NOT_FOUND`,
 * the message is unchanged, and the marker must NOT separate an absent
 * resource from one the caller may not open (cor:acl:060:01, cor:api:140:03).
 *
 * Answers are read off the GraphQL wire (`formatGraphQLError`).
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, createDbNode } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

type Err = { message: string; extensions: Record<string, unknown> };

const QUERY = `query($user: ID!, $resource: ID!) { effectiveAccess(user: $user, resource: $resource) { resourceKind } }`;

/** The first error of an `effectiveAccess` call, minus per-request noise. */
async function ask(c: Context, user: string, resource: string): Promise<Err | null> {
  const res = await graphql.executeOperation({ query: QUERY, variables: { user, resource } }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const e = res.body.singleResult.errors?.[0];
  if (!e) return null;
  const { stacktrace: _s, requestId: _r, ...extensions } = (e.extensions ?? {}) as Record<string, unknown>;
  return { message: e.message, extensions };
}

let org: { id: string; urn: string };
let graph: { id: string; urn: string };
let member: { id: string };
let stranger: { id: string };
let admin: { id: string };

const asStranger = (): Context => ({ workerCredential: null, db, userId: stranger.id, roles: ['READER'] });
const asAdmin = (): Context => ({ workerCredential: null, db, userId: admin.id, roles: ['OWNER'] });

beforeEach(async () => {
  await cleanDb(db);
  const a = await createDbOrgAndGraph(db, { orgName: 'acme', graphName: 'kb', visibility: 'ORGANIZATION' });
  org = a.org as any;
  graph = a.graph as any;
  admin = await db.user.create({ data: { githubId: 1, githubUsername: 'op', roles: ['OWNER'] } });
  member = await db.user.create({ data: { githubId: 3, githubUsername: 'mem', roles: ['READER'] } });
  stranger = await db.user.create({ data: { githubId: 4, githubUsername: 'str', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: member.id, role: 'READER' } });
});

describe('#374 subject marker', () => {
  it('an unknown user answers NOT_FOUND with subject "user"', async () => {
    const e = await ask(asAdmin(), generateId(), `hrn:memory:${graph.urn}`);
    expect(e).toEqual({ message: 'User not found', extensions: { code: 'NOT_FOUND', subject: 'user' } });
  });

  it('a soft-deleted user answers subject "user"', async () => {
    const gone = await db.user.create({ data: { githubId: 9, githubUsername: 'gone', roles: ['READER'], deletedAt: new Date() } });
    const e = await ask(asAdmin(), gone.id, `hrn:memory:${graph.urn}`);
    expect(e?.extensions).toEqual({ code: 'NOT_FOUND', subject: 'user' });
  });

  it('an unresolvable resource answers NOT_FOUND with subject "resource"', async () => {
    const e = await ask(asAdmin(), member.id, 'hrn:memory:acme::does-not-exist');
    expect(e).toEqual({ message: 'Resource not found', extensions: { code: 'NOT_FOUND', subject: 'resource' } });
  });

  it('a garbage bare id answers subject "resource"', async () => {
    const e = await ask(asAdmin(), member.id, generateId());
    expect(e?.extensions).toEqual({ code: 'NOT_FOUND', subject: 'resource' });
  });

  it('both unknown: the user resolves first, so subject is "user"', async () => {
    const e = await ask(asAdmin(), generateId(), 'hrn:memory:acme::does-not-exist');
    expect(e?.extensions).toEqual({ code: 'NOT_FOUND', subject: 'user' });
  });
});

describe('#374 concealment pin: unopenable reads exactly as absent', () => {
  it('a memory the caller cannot open answers byte-identically to an absent one', async () => {
    const absent = await ask(asStranger(), member.id, 'hrn:memory:acme::does-not-exist');
    const concealed = await ask(asStranger(), member.id, `hrn:memory:${graph.urn}`);
    expect(absent).toEqual({ message: 'Resource not found', extensions: { code: 'NOT_FOUND', subject: 'resource' } });
    expect(concealed).toEqual(absent);
  });

  it('a node the caller cannot open answers byte-identically to an absent one', async () => {
    await createDbNode(db, { loc: 'note1', memoryId: graph.id });
    const absent = await ask(asStranger(), member.id, 'hrn:memory:acme::does-not-exist');
    const concealed = await ask(asStranger(), member.id, `hrn:node:${graph.urn}:note1`);
    expect(absent?.extensions).toEqual({ code: 'NOT_FOUND', subject: 'resource' });
    expect(concealed).toEqual(absent);
  });

  it('an Agent the caller cannot open (cross-subject audit) answers byte-identically to an absent one', async () => {
    const sys = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'x system', urn: `${org.urn}:x-system` } });
    const agent = await db.agent.create({
      data: { organizationId: org.id, name: 'x', urn: `${org.urn}:x`, visibility: 'ORGANIZATION', systemMemoryId: sys.id },
    });
    const absent = await ask(asStranger(), member.id, `hrn:agent:${org.urn}:nobody`);
    const concealed = await ask(asStranger(), member.id, `hrn:agent:${agent.urn}`);
    expect(absent?.extensions).toEqual({ code: 'NOT_FOUND', subject: 'resource' });
    expect(concealed).toEqual(absent);
  });

  it('a self-audit of a resource the caller cannot open carries subject "resource"', async () => {
    const e = await ask(asStranger(), stranger.id, `hrn:memory:${graph.urn}`);
    expect(e).toEqual({ message: 'Resource not found', extensions: { code: 'NOT_FOUND', subject: 'resource' } });
  });
});

describe('#374 unchanged answers carry no subject', () => {
  it('a malformed user URN still answers URN_NOT_QUALIFIED', async () => {
    const e = await ask(asAdmin(), 'hrn:user:', `hrn:memory:${graph.urn}`);
    expect(e?.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(e?.extensions).not.toHaveProperty('subject');
  });

  it('the cross-subject gate still answers FORBIDDEN', async () => {
    const pub = await db.memory.create({
      data: { id: generateId(), organizationId: org.id, urn: `${graph.urn}-public`, name: 'pub', class: 'knowledge', visibility: 'PUBLIC' },
    });
    const e = await ask(asStranger(), member.id, `hrn:memory:${pub.urn}`);
    expect(e?.message).toBe('Forbidden');
    expect(e?.extensions).toEqual({ code: 'FORBIDDEN' });
  });
});
