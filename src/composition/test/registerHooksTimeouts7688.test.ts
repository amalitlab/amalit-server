/**
 * #7688: every `beforeAll` of the shared setup file cold-imports a module graph, which on a loaded host takes longer than
 * vitest's 10 s default and fails the whole test file in setup. Each one carries the file's own limit.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./registerHooks.ts', import.meta.url), 'utf8');

describe('#7688 the setup hooks of registerHooks.ts', () => {
  it('each beforeAll passes the cold-import timeout', () => {
    const hooks = source.match(/^beforeAll\(/gm) ?? [];
    const bounded = source.match(/^\}, COLD_IMPORT_HOOK_TIMEOUT_MS\);$/gm) ?? [];
    expect(hooks.length).toBeGreaterThan(0);
    expect(bounded.length).toBe(hooks.length);
  });
});
