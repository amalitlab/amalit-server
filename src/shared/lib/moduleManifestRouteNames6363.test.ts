/**
 * #6363: defineModule refuses a module name that reads like an existing route. The rule is "no route with a parameter under a
 * module's name"; RESERVED_ROUTE_ROOTS is today's inventory of it, and the scan below keeps the inventory from drifting.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as manifest from './moduleManifest.js';

const { defineModule } = manifest;
const RESERVED_ROUTE_ROOTS: readonly string[] = (manifest as { RESERVED_ROUTE_ROOTS?: readonly string[] }).RESERVED_ROUTE_ROOTS ?? [];

/** The roots with a route that takes a parameter, or a prefix mount, today. */
const WITH_PARAMETERS = ['assets', 'github', 'graphql', 'hooks', 'passkeys', 'schemas', 'sessions'];

const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

describe('defineModule and route-like names (#6363)', () => {
  it.each([...WITH_PARAMETERS, 'internal', 'ready', 'register', 'reload', 'capabilities'])('refuses %s', (name) => {
    expect(() => defineModule({ name })).toThrow(/must not read like an existing route/);
  });

  it('lists every root the refusal tests name', () => {
    for (const name of WITH_PARAMETERS) expect(RESERVED_ROUTE_ROOTS).toContain(name);
  });

  it.each(['graphql', 'mcp', 'oauth', 'modules', 'health'])('refuses %s, the names the issue lists', (name) => {
    expect(() => defineModule({ name })).toThrow(/existing route/);
  });

  it('still accepts auth (its routes are literal) and an unused name', () => {
    expect(defineModule({ name: 'auth' }).name).toBe('auth');
    expect(defineModule({ name: 'billing' }).name).toBe('billing');
  });

  it('every literal route with a parameter sits under a reserved root', () => {
    const route = /\.(?:get|post|put|delete|patch|all|use)\(\s*(['`])\/([^/'`]*)([^'`]*)\1/g;
    const bad: string[] = [];
    for (const file of sourceFiles(SRC)) {
      for (const m of readFileSync(file, 'utf8').matchAll(route)) {
        const [, , root, rest] = m;
        if (!/:\w/.test(`/${root}${rest}`)) continue;
        if (root === 'auth' || RESERVED_ROUTE_ROOTS.includes(root)) continue;
        bad.push(`${file.slice(SRC.length)}: /${root}${rest}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('the scan sees the routes the list was drawn from', () => {
    const text = sourceFiles(SRC).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const root of ['hooks', 'assets', 'sessions', 'schemas', 'passkeys']) expect(text).toContain(`'/${root}/`);
  });
});
