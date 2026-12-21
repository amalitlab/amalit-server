/**
 * hadron-server#7497, tie B (QSR, answer A): `platform`'s slot `taskRefs`, filled by `proj` with its own
 * `resolveTaskRef`. Red on `main`: the slot does not exist there.
 *
 * Pins: the composition (`hooks.ts`) and the test setup (`registerHooks.ts`) fill it under `proj`'s name with
 * `proj`'s function itself; `platform`'s call hands its arguments on as the same objects and returns the slot's answer;
 * the slot is read in one file of `platform`; and `platform` imports nothing of `proj` for it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as projTask from '../../modules/proj/api/graphql/schema/resolvers.agentTask.js';
import * as calls from '../../modules/platform/lib/projNeedsCalls.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { providePlatformNeeds } from '../hooks.js';

describe("the slot taskRefs", () => {
  it("is filled by proj in the test setup, with proj's own function", async () => {
    expect(platformNeeds.providers().taskRefs).toEqual(['proj']);
    expect(platformNeeds.unfilled()).toEqual([]);
    const rec = await platformNeeds.use('taskRefs')();
    expect(Object.keys(rec)).toEqual(['resolveTaskRef']);
    expect(rec.resolveTaskRef).toBe(projTask.resolveTaskRef);
  });

  it('is filled by proj in the composition too, and is required', async () => {
    const restore = platformNeeds.clearForTests();
    try {
      providePlatformNeeds();
      expect(platformNeeds.providers().taskRefs).toEqual(['proj']);
      expect((await platformNeeds.use('taskRefs')()).resolveTaskRef).toBe(projTask.resolveTaskRef);
    } finally {
      restore();
    }
    const again = platformNeeds.clearForTests();
    try {
      expect(platformNeeds.unfilled()).toContain('platform.taskRefs');
    } finally {
      again();
    }
  });
});

describe("platform's call through the slot (platform/lib/projNeedsCalls.ts)", () => {
  it('hands its arguments on as the same objects and returns what the slot answered', async () => {
    const seen: unknown[][] = [];
    const restore = platformNeeds.clearForTests();
    try {
      platformNeeds.provide('taskRefs', 'proj', async () => ({ resolveTaskRef: async (...args: unknown[]) => { seen.push(args); return 'task-id'; } }));
      const ctx = { ctx: 'the caller' };
      await expect(calls.resolveTaskRef(ctx as never, 'AT0.1', 'app-1')).resolves.toBe('task-id');
      expect(seen).toHaveLength(1);
      expect(seen[0]![0]).toBe(ctx);
      expect(seen[0]!.slice(1)).toEqual(['AT0.1', 'app-1']);
    } finally {
      restore();
    }
  });
});

describe('where the slot is asked and who imports resolveTaskRef', () => {
  const src = join(import.meta.dirname, '..', '..');
  const SELF = 'composition/test/platformTaskRefsSlot7497.test.ts';
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'generated' ? [] : files(join(dir, e.name))) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));

  it('is read in platform/lib/projNeedsCalls.ts only; no file of platform imports proj\'s resolveTaskRef', () => {
    const readers: string[] = [];
    const upward: string[] = [];
    for (const file of files(join(src, 'modules', 'platform'))) {
      const body = readFileSync(file, 'utf8');
      const name = relative(src, file).split(sep).join('/');
      if (name !== SELF && /use\(['"]taskRefs['"]\)/.test(body)) readers.push(name);
      if (/import[^;]*resolveTaskRef[^;]*from ['"][^'"]*\/proj\/[^'"]*['"]/s.test(body)) upward.push(name);
    }
    expect(readers).toEqual(['modules/platform/lib/projNeedsCalls.ts']);
    expect(upward).toEqual([]);
  });
});
