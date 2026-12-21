/** amalit-server#7324 — the refusal of a GraphQL mount at the root, pinned at server creation and not only at the matcher. */
import { describe, expect, it, vi } from 'vitest';
import { createServerOnCleanDb } from './startServerFixture.js';

// No module manifest can yield a root mount (moduleManifest.ts validates both segments), so the list is replaced.
vi.mock('../../shared/lib/moduleManifest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/lib/moduleManifest.js')>()),
  moduleGraphqlPaths: () => ['/'],
}));

describe('#7324 createServer with a GraphQL mount at the root', () => {
  it('refuses to create the server', async () => {
    await expect(createServerOnCleanDb()).rejects.toThrow(/A GraphQL mount cannot be the root/);
  });
});
