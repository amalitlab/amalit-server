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
const WITH_PARAMETERS = ['signing', 'assets', 'github', 'graphql', 'hooks', 'passkeys', 'schemas', 'sessions'];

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

  it('every route with a parameter sits under a reserved root (path constants followed)', () => {
    const files = sourceFiles(SRC).map((f) => ({ f, text: readFileSync(f, 'utf8') }));
    const constants = new Map<string, string>();
    for (const { text } of files) {
      for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = '(\/[^'?]*)'/g)) constants.set(m[1], m[2]);
    }
    const route = /\.(?:get|post|put|delete|patch|all|use)\(\s*(['`])((?:\/|\$\{)[^'`]*)\1/g;
    const bad: string[] = [];
    for (const { f, text } of files) {
      for (const m of text.matchAll(route)) {
        const path = m[2].replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, name: string) => constants.get(name) ?? all);
        if (!path.startsWith('/')) continue;
        const root = path.split('/')[1];
        if (!/:\w/.test(path) || root.startsWith('$') || root === 'auth' || RESERVED_ROUTE_ROOTS.includes(root)) continue;
        bad.push(`${f.slice(SRC.length)}: ${path}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('the scan follows a path constant to its root', () => {
    // signingCeremonyRoutes registers `${SIGNING_CEREMONY_PATH}/:id`; its root is only visible through the constant.
    const text = readFileSync(join(SRC, 'modules', 'core', 'api', 'signingCeremonyRoutes.ts'), 'utf8');
    expect(text).toContain('`${SIGNING_CEREMONY_PATH}/:id`');
  });

  it('the scan sees the routes the list was drawn from', () => {
    const text = sourceFiles(SRC).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const root of ['hooks', 'assets', 'sessions', 'schemas', 'passkeys']) expect(text).toContain(`'/${root}/`);
  });
});
