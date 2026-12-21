/**
 * hadron-server#7667 (cor:api:260:01): publishing an import on a user-owned parent is refused with a typed code, not an
 * INTERNAL_SERVER_ERROR. `AgentImport` and `AgentOrgGrant` model an organization-to-organization licence, so a parent that
 * has no organization cannot import (built as, not ruled: cor:dmo:050:06 says nothing about it).
 *
 * Pinned here, through both GraphQL doors: the code and its message (not FORBIDDEN, no advice to subscribe), no `AgentImport`
 * or `AgentOrgGrant` row written, and the gate order: a caller who may not edit the parent's definition is refused by that
 * gate first, as before. An organization-owned parent is unchanged.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { formatGraphQLError } from '../../../../core/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const graphql = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
type Answer = { data: unknown; error: { message: string; extensions: Record<string, unknown> } | null };
async function ask(c: Context, query: string, variables: Record<string, unknown>): Promise<Answer> {
  const res = await graphql.executeOperation({ query, variables }, { contextValue: c });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental response');
  const { data, errors } = res.body.singleResult;
  const e = errors?.[0];
  const { stacktrace: _drop, ...extensions } = (e?.extensions ?? {}) as Record<string, unknown>;
  return { data: data ? Object.values(data)[0] ?? null : null, error: e ? { message: e.message, extensions } : null };
}
const PUBLISH = 'mutation($p: ID!, $r: ID!) { publishAgentImport(parentAgentRef: $p, importedAgentRef: $r, position: 1) { parentAgentId importedAgentId } }';
const PUBLISH_REPORT = 'mutation($p: ID!, $r: ID!) { publishAgentImportWithGrantReport(parentAgentRef: $p, importedAgentRef: $r, position: 1) { agentImport { parentAgentId } } }';
const CODE = 'AGENT_IMPORT_USER_PARENT_UNSUPPORTED';

let owner: string;
let stranger: string;
let orgId: string;
let userParent: string;
let userChild: string;
let orgParent: string;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });

async function userAgent(ownerUserId: string, slug: string): Promise<string> {
  return (await db.agent.create({ data: { id: generateId(), ownerUserId, name: slug, urn: `hrn:agent:imp7667:${slug}-${generateId().slice(-6)}`, visibility: 'PERSONAL' } })).id;
}
const rows = async () => ({ imports: await db.agentImport.count(), grants: await db.agentOrgGrant.count() });

beforeEach(async () => {
  await cleanDb(db);
  const n = generateId().slice(-8);
  owner = (await db.user.create({ data: { id: generateId(), name: 'owner', handle: `own7667-${n}`, roles: ['READER'] } })).id;
  stranger = (await db.user.create({ data: { id: generateId(), name: 'stranger', handle: `str7667-${n}`, roles: ['READER'] } })).id;
  orgId = (await db.organization.create({ data: { name: 'O', urn: `imp7667-${n}.example` } })).id;
  userParent = await userAgent(owner, 'parent');
  userChild = await userAgent(owner, 'child');
  orgParent = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'op', urn: `imp7667-${n}.example:op`, visibility: 'ORGANIZATION' } })).id;
});

describe('#7667 a user-owned parent gets a typed refusal', () => {
  it('publishAgentImport: the code, a message that says it cannot import, and nothing written', async () => {
    const { data, error } = await ask(ctx(owner), PUBLISH, { p: userParent, r: userChild });
    expect(data).toBeNull();
    expect(error?.extensions.code).toBe(CODE);
    expect(error?.message).toMatch(/user-owned/i);
    expect(error?.message).not.toMatch(/subscri|licen[cs]e/i);
    expect(error?.extensions.code).not.toBe('FORBIDDEN');
    expect(await rows()).toEqual({ imports: 0, grants: 0 });
  });

  it('publishAgentImportWithGrantReport answers the same refusal', async () => {
    const { data, error } = await ask(ctx(owner), PUBLISH_REPORT, { p: userParent, r: userChild });
    expect(data).toBeNull();
    expect(error?.extensions.code).toBe(CODE);
    expect(await rows()).toEqual({ imports: 0, grants: 0 });
  });

  it('the refusal is never an internal error', async () => {
    for (const q of [PUBLISH, PUBLISH_REPORT]) {
      const { error } = await ask(ctx(owner), q, { p: userParent, r: userChild });
      expect(error?.extensions.code).not.toBe('INTERNAL_SERVER_ERROR');
    }
  });
});

describe('#7667 the gates before it are unchanged', () => {
  it('a caller who may not edit the parent is refused by the read gate first, not by the new code', async () => {
    const { error } = await ask(ctx(stranger), PUBLISH, { p: userParent, r: userChild });
    expect(error).not.toBeNull();
    expect(error?.extensions.code).not.toBe(CODE);
    expect(error?.extensions.code).not.toBe('INTERNAL_SERVER_ERROR');
    expect(await rows()).toEqual({ imports: 0, grants: 0 });
  });

  it('an organization-owned parent never answers the new code', async () => {
    const orgChild = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'oc', urn: `imp7667-${generateId().slice(-6)}.example:oc`, visibility: 'ORGANIZATION' } })).id;
    const admin = (await db.user.create({ data: { id: generateId(), name: 'adm', handle: `adm7667-${generateId().slice(-6)}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId: admin, role: 'ADMIN' } });
    const { error } = await ask(ctx(admin), PUBLISH, { p: orgParent, r: orgChild });
    expect(error?.extensions.code).not.toBe(CODE);
  });
});
