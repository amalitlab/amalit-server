/**
 * #6363: defineModule refuses a module name that reads like an existing route. The rule is "no route with a parameter under a
 * module's name"; RESERVED_ROUTE_ROOTS is today's inventory of it. What enforces it: the scan below fails when a route with a
 * parameter, found in the literal registrations (`app.get('/x/:id')`, `app.get(`${PATH}/:id`)`, single, double or back
 * quotes, path constants followed), sits under a root that is not listed. The exact routes in the list (`/mcp`, `/health`, …)
 * are kept clear by the list alone: no test finds a new exact route, so one added later is a hand edit of the list.
 * `auth` is not in the list: it is a module, and no route with a parameter sits under `/auth/` (the scan holds that too).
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
  const ambiguous = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = (['"])(\/[^'"?]*)\2/g)) {
      if (constants.has(m[1]) && constants.get(m[1]) !== m[3]) ambiguous.add(m[1]);
      constants.set(m[1], m[3]);
    }
  }
  const route = /\.(?:get|post|put|delete|patch|all|use)\(\s*(['"`])((?:\/|\$\{)[^'"`]*)\1/g;
  const found: Array<{ file: string; path: string; root: string }> = [];
  for (const { file, text } of files) {
    for (const m of text.matchAll(route)) {
      // A file may alias an imported constant (`const PATH = GRANT_SIGNING_CEREMONY_PATH;`): resolved per file.
      // Two files that declare the same constant name with different values make the by-name lookup unsafe: such a path is
      // left unresolved, so the scan reports it instead of guessing which file's value it meant.
      const local = new Map([...constants].filter(([name]) => !ambiguous.has(name)));
      for (const a of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = ([A-Z][A-Z0-9_]*);/g)) {
        if (local.has(a[2])) local.set(a[1], local.get(a[2]) as string);
      }
      for (const a of text.matchAll(/import \{ ([A-Z][A-Z0-9_]*) as ([A-Z][A-Z0-9_]*) \}/g)) {
        if (local.has(a[1])) local.set(a[2], local.get(a[1]) as string);
      }
      const path = m[2].replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, name: string) => local.get(name) ?? all);
      if (!/:\w/.test(path)) continue;
      // A path that still starts with a template part after resolving is a root the scan cannot name: reported, never skipped.
      found.push({ file: file.slice(SRC.length), path, root: path.startsWith('/') ? path.split('/')[1] : path });
    }
  }
  return found;
}

describe('defineModule and route-like names (#6363)', () => {
  it.each(RESERVED_ROUTE_ROOTS.filter((name) => /^[a-z][a-z0-9]*$/.test(name)))('refuses %s', (name) => {
    expect(() => defineModule({ name })).toThrow(/must not read like an existing route/);
  });

  it.each(RESERVED_ROUTE_ROOTS.filter((name) => !/^[a-z][a-z0-9]*$/.test(name)))('%s is not a path segment a module may have anyway', (name) => {
    expect(() => defineModule({ name })).toThrow(/one lower-case path segment/);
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
      .filter(({ root }) => !RESERVED_ROUTE_ROOTS.includes(root))
      .map(({ file, path }) => `${file}: ${path}`);
    expect(bad).toEqual([]);
  });

  it('the scan finds routes with a parameter under the roots it guards, through the same function', () => {
    const roots = new Set(parameterRoutes().map((r) => r.root));
    for (const root of ['hooks', 'assets', 'sessions', 'schemas', 'passkeys', 'signing']) expect(roots, root).toContain(root);
  });
});
