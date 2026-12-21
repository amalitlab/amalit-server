import { describe, expect, it, vi } from 'vitest';

/** #6166: exercise production's resolver-map entry in a fresh module registry, not Vitest's hook setup. */
describe('production owner-root hook registration', () => {
  it('registers the core and platform handlers, core first by importing the resolver map', async () => {
    vi.resetModules();
    const hooks = await import('../../modules/auth/lib/hooks/ownerRoot.js');
    expect(hooks.ownerRootHandlerNames()).toEqual({ ownerRootRenamed: [], usersMerged: [] });
    await import('../api/graphql/schema/resolvers.js');
    expect(hooks.ownerRootHandlerNames()).toEqual({ ownerRootRenamed: ['core', 'platform'], usersMerged: ['core', 'platform'] });
  }, 30000);
});
