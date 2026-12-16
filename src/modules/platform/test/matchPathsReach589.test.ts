/**
 * #589 — what `matchPaths` / `hadron_match_paths` reach: a `branch` grant admits its branch and nothing else (#5412),
 * and an Agent's system memory reads with what it inherits (hrn:node:hadronmemory.com:specs:cor:dmo:050:14). In
 * `platform` because it fills both: the grants and the inheritance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant } from '../lib/grants/branchReadFixtures5982.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.setConfig({ testTimeout: 30_000 });

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const QUERY = `query($m: ID!, $r: String) {
  matchPaths(memoryRef: $m, paths: ["a.dart"], parentRel: $r) { matches { loc urn inheritedFrom { agentId } } skipped { loc } }
}`;
async function run(ctx: Record<string, unknown>, m: string, r?: string) {
  const res = await server.executeOperation({ query: QUERY, variables: { m, r } }, { contextValue: { db, ...ctx } as unknown as Context });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as unknown as {
    data: { matchPaths: { matches: Array<{ loc: string; urn: string; inheritedFrom: { agentId: string } | null }>; skipped: Array<{ loc: string }> } } | null;
  };
}

const PROPS = { appliesWhen: { changedPathGlobs: ['**/*.dart'] } };
const gate = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `n-${loc}`, properties: PROPS, ...extra } as never });

describe('a branch-only reader (#5412)', () => {
  beforeEach(() => seedBranchRig('mp589'));

  it('gets the matches inside its branch and nothing beside it, on both surfaces', async () => {
    const m = await alicesMemory();
    await gate(m.id, 'docs');
    await gate(m.id, 'docs:api');
    await gate(m.id, 'docsx');
    await gate(m.id, 'other');
    await gate(m.id, 'docs:bad', { properties: { appliesWhen: { changedPathGlobs: 1 } } });
    await gate(m.id, 'other:bad', { properties: { appliesWhen: { changedPathGlobs: 1 } } });
    await activeGrant({ memory: m.id, branch: 'docs' });

    const r = (await run(keyAuth() as never, m.id)).data!.matchPaths;
    expect(r.matches.map((x) => x.loc)).toEqual(['docs', 'docs:api']);
    expect(r.skipped.map((x) => x.loc)).toEqual(['docs:bad']);
    expect((await run(keyAuth() as never, m.id, 'other')).data!.matchPaths).toEqual({ matches: [], skipped: [] });

    const text = await createTestableMcpServer(keyAuth()).callToolText('hadron_match_paths', {
      memoryUrn: `hrn:mem:${(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).urn}`, paths: ['a.dart'],
    });
    expect(text).toContain('Found 2 node(s)');
    expect(text).not.toContain('docsx');
    expect(text).not.toContain(':other');
  });
});

describe('an Agent system memory with a base (cor:dmo:050:14)', () => {
  let userId: string;
  let orgId: string;
  beforeEach(async () => {
    await cleanDb(db);
    orgId = (await db.organization.create({ data: { id: generateId(), name: 'mp-org', urn: 'mp-org' } })).id;
    userId = (await db.user.create({ data: { githubId: 589100, githubUsername: 'mp-owner', handle: 'mp-owner', roles: [] } })).id;
    await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  });
  const sys = (name: string) =>
    db.memory.create({ data: { id: generateId(), class: 'system', name, urn: `mp-org:${name}`, organizationId: orgId } });

  it('lists inherited matches under the base address, the child\'s node winning at a shared loc, boot prompts left out', async () => {
    const [baseMem, childMem] = [await sys('base-sys'), await sys('child-sys')];
    const base = await db.agent.create({ data: { id: generateId(), name: 'Base', urn: 'mp-org:base', organizationId: orgId, systemMemoryId: baseMem.id } });
    await db.agent.create({
      data: { id: generateId(), name: 'Child', urn: 'mp-org:child', organizationId: orgId, systemMemoryId: childMem.id, extendsAgentId: base.id },
    });
    await gate(baseMem.id, 'only-base');
    await gate(baseMem.id, 'shared');
    await gate(baseMem.id, 'boot', { role: 'boot-prompt' });
    await gate(childMem.id, 'shared');

    const r = (await run({ userId, roles: [] }, childMem.id)).data!.matchPaths;
    expect(r.matches.map((x) => [x.loc, x.urn, x.inheritedFrom?.agentId ?? null])).toEqual([
      ['only-base', 'hrn:node:mp-org:base-sys:only-base', base.id],
      ['shared', 'hrn:node:mp-org:child-sys:shared', null],
    ]);
  });
});
