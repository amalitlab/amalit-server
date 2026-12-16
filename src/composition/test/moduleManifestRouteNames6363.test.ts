/**
 * #6363: defineModule refuses a module name that reads like an existing route. The rule is "no route with a parameter under a
 * module's name"; RESERVED_ROUTE_ROOTS is today's inventory of it. What enforces it: the scan below fails when a route with a
 * parameter, found in the literal registrations (`app.get('/x/:id')`, `app.get(`${PATH}/:id`)`, single, double or back
 * quotes, path constants followed), sits under a root that is not listed. The exact routes in the list (`/mcp`, `/health`, …)
 * are kept clear by the list alone: no test finds a new exact route, so one added later is a hand edit of the list.
 * `auth` is not in the list: it is a module, and the routes under `/auth/` are literal (the provider names).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defineModule, RESERVED_ROUTE_ROOTS } from '../../shared/lib/moduleManifest.js';
import { modules } from '../modules.js';

const SRC = join(__dirname, '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

/** Every route registration with a parameter in the source: its file, its path (constants resolved) and its first segment. */
function parameterRoutes(): Array<{ file: string; path: string; root: string }> {
  const files = sourceFiles(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  const constants = new Map<string, string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = (['"])(\/[^'"?]*)\2/g)) constants.set(m[1], m[3]);
  }
  const route = /\.(?:get|post|put|delete|patch|all|use)\(\s*(['"`])((?:\/|\$\{)[^'"`]*)\1/g;
  const found: Array<{ file: string; path: string; root: string }> = [];
  for (const { file, text } of files) {
    for (const m of text.matchAll(route)) {
      const path = m[2].replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, name: string) => constants.get(name) ?? all);
      if (!path.startsWith('/') || !/:\w/.test(path)) continue;
      found.push({ file: file.slice(SRC.length), path, root: path.split('/')[1] });
    }
  }
  return found;
}

describe('defineModule and route-like names (#6363)', () => {
  it.each(RESERVED_ROUTE_ROOTS)('refuses %s', (name) => {
    expect(() => defineModule({ name })).toThrow(/must not read like an existing route/);
  });

  it('names the roots the issue lists and the ones with parameters today', () => {
    for (const name of ['graphql', 'mcp', 'oauth', 'modules', 'health', 'signing', 'assets', 'hooks', 'passkeys', 'schemas', 'sessions', 'github']) {
      expect(RESERVED_ROUTE_ROOTS).toContain(name);
    }
  });

  it('still accepts auth (its routes are literal) and an unused name', () => {
    expect(defineModule({ name: 'auth' }).name).toBe('auth');
    expect(defineModule({ name: 'billing' }).name).toBe('billing');
  });

  it('no module in the composition has a reserved name', () => {
    for (const m of modules) expect(RESERVED_ROUTE_ROOTS, m.name).not.toContain(m.name);
  });

  it('every route with a parameter sits under a reserved root (path constants followed)', () => {
    const bad = parameterRoutes()
      .filter(({ root }) => !root.startsWith('$') && root !== 'auth' && !RESERVED_ROUTE_ROOTS.includes(root))
      .map(({ file, path }) => `${file}: ${path}`);
    expect(bad).toEqual([]);
  });

  it('the scan finds routes with a parameter under the roots it guards, through the same function', () => {
    const roots = new Set(parameterRoutes().map((r) => r.root));
    for (const root of ['hooks', 'assets', 'sessions', 'schemas', 'passkeys', 'signing']) expect(roots, root).toContain(root);
  });
});
