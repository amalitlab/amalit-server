/**
 * #589 — what `matchPaths` / `amalit_match_paths` reach: a `branch` grant does not open this door (#5412),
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
import { formatGraphQLError } from '../../core/api/graphql/formatError.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.setConfig({ testTimeout: 30_000 });

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
const QUERY = `query($m: ID!, $r: String) {
  matchPaths(memoryRef: $m, paths: ["a.dart"], parentRel: $r) { matches { loc urn inheritedFrom { agentId } } skipped { loc } }
}`;
async function run(ctx: Record<string, unknown>, m: string, r?: string) {
  const res = await server.executeOperation({ query: QUERY, variables: { m, r } }, { contextValue: { db, ...ctx } as unknown as Context });
  if (res.body.kind !== 'single') throw new Error('incremental');
  return res.body.singleResult as unknown as {
    errors?: Array<{ extensions?: { code?: string } }>;
    data: { matchPaths: { matches: Array<{ loc: string; urn: string; inheritedFrom: { agentId: string } | null }>; skipped: Array<{ loc: string }> } } | null;
  };
}

const PROPS = { appliesWhen: { changedPathGlobs: ['**/*.dart'] } };
const gate = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `n-${loc}`, properties: PROPS, ...extra } as never });

describe('a `branch` grant (#5412: a branch opens point read, listing and search only)', () => {
  beforeEach(() => seedBranchRig('mp589'));

  it('gives a branch-only caller the answer of a missing memory, on both surfaces', async () => {
    const m = await alicesMemory();
    await gate(m.id, 'docs');
    await gate(m.id, 'docs:bad', { properties: { appliesWhen: { changedPathGlobs: 1 } } });
    await activeGrant({ memory: m.id, branch: 'docs' });

    for (const parentRel of [undefined, 'docs']) {
      const res = await run(keyAuth() as never, m.id, parentRel);
      expect(res.data).toBeNull();
      expect(res.errors?.[0]?.extensions?.code).toBe('MEMORY_NOT_FOUND');
    }
    const { urn } = await db.memory.findUniqueOrThrow({ where: { id: m.id } });
    const call = (memoryUrn: string) => createTestableMcpServer(keyAuth()).callToolText('amalit_match_paths', { memoryUrn, paths: ['a.dart'] });
    expect(await call(`hrn:mem:${urn}`)).toBe(await call(`hrn:mem:${urn}-gone`));
  });

  it('control: a whole-memory grant reaches the same memory', async () => {
    const m = await alicesMemory();
    await gate(m.id, 'docs');
    await activeGrant({ memory: m.id });
    expect((await run(keyAuth() as never, m.id)).data!.matchPaths.matches.map((x) => x.loc)).toEqual(['docs']);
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

  it('takes a parentRel that exists only in the base as an anchor, but not one the base does not pass down', async () => {
    const [baseMem, childMem] = [await sys('base-sys'), await sys('child-sys')];
    const base = await db.agent.create({ data: { id: generateId(), name: 'Base', urn: 'mp-org:base', organizationId: orgId, systemMemoryId: baseMem.id } });
    await db.agent.create({
      data: { id: generateId(), name: 'Child', urn: 'mp-org:child', organizationId: orgId, systemMemoryId: childMem.id, extendsAgentId: base.id },
    });
    await gate(baseMem.id, 'only-base');
    await gate(baseMem.id, 'boot', { role: 'boot-prompt' });

    expect((await run({ userId, roles: [] }, childMem.id, 'only-base')).data!.matchPaths.matches.map((x) => x.loc)).toEqual(['only-base']);
    // A boot prompt is not passed down: naming it answers as naming nothing, so it cannot be told from a missing loc.
    const none = await run({ userId, roles: [] }, childMem.id, 'no-such-loc');
    const boot = await run({ userId, roles: [] }, childMem.id, 'boot');
    expect(boot.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(boot).toEqual(none);
    // The inherited node's own URN names the base memory, not the one searched: refused, as the description says.
    const byUrn = await run({ userId, roles: [] }, childMem.id, 'hrn:node:mp-org:base-sys:only-base');
    expect(byUrn.errors?.[0]?.extensions?.code).toMatch(/^(BAD_USER_INPUT|MEMORY_NOT_FOUND)$/);
  });
});
