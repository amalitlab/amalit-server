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

/** Upper-case names passed first to `.get|use(` that are not paths (middleware, maps). */
const NOT_A_PATH = new Set<string>(['LIMITER']);

interface ScannedRoute { file: string; path: string; root: string }

/**
 * Every route registration whose path has a parameter, or whose path starts with something the scan cannot resolve (reported,
 * never skipped: a path that starts with an UPPER_CASE constant, one with a visible parameter, or a bare UPPER_CASE first
 * argument followed by a comma that is not in NOT_A_PATH), in these files. Forms read: `.get|post|put|delete|patch|all|use(` with a quoted path, a template path, or a
 * bare UPPER_CASE constant as the first argument. Constants: `const X = '/…'`, `const X = Y;` and `import { Y as X }` (also in
 * a multi-name import), resolved per file; a name declared with two different values is left unresolved. Not read:
 * a path built from a lower-case variable, `.route({ url })`, array paths, `register(…, { prefix })` and mounted sub-routers (none with a parameter exist today).
 */
export function scanParameterRoutes(input: ReadonlyArray<{ file: string; text: string }>): ScannedRoute[] {
  // Comment-only lines are not registrations (`// Mounted with app.use(PATH, …)`).
  const files = input.map(({ file, text }) => ({ file, text: text.split('\n').filter((line) => !/^\s*(\/\/|\/?\*)/.test(line)).join('\n') }));
  const constants = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*)(?:: string)? = (['"])(\/[^'"?]*)\2/g)) {
      if (constants.has(m[1]) && constants.get(m[1]) !== m[3]) ambiguous.add(m[1]);
      constants.set(m[1], m[3]);
    }
  }
  const route = /\.(?:get|post|put|delete|patch|all|use)\(\s*(?:(['"`])((?:\/|\$\{)[^'"`]*)\1|([A-Z][A-Z0-9_]*)(?=\s*,))/g;
  const found: ScannedRoute[] = [];
  for (const { file, text } of files) {
    const local = new Map([...constants].filter(([name]) => !ambiguous.has(name)));
    for (const a of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = ([A-Z][A-Z0-9_]*);/g)) {
      if (local.has(a[2])) local.set(a[1], local.get(a[2]) as string);
    }
    for (const imp of text.matchAll(/import \{([^}]*)\}/g)) {
      for (const item of imp[1].split(',')) {
        const alias = /^\s*([A-Z][A-Z0-9_]*) as ([A-Z][A-Z0-9_]*)\s*$/.exec(item);
        if (alias && local.has(alias[1])) local.set(alias[2], local.get(alias[1]) as string);
      }
    }
    for (const m of text.matchAll(route)) {
      const raw = m[2] ?? `\${${m[3]}}`;
      const path = raw.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, name: string) => local.get(name) ?? all);
      const unresolved = !path.startsWith('/');
      if (!unresolved && !/:\w/.test(path)) continue;
      // An unresolved path is reported when it starts with an UPPER_CASE constant or shows a parameter; a lower-case variable or a
      // `Map.get(`${a}:${b}`)` key is not (`server.ts` builds `${path}/schema` from a module's own path).
      if (unresolved && !/^\$\{[A-Z][A-Z0-9_]*\}/.test(path) && !/\/:\w/.test(path)) continue;
      // A bare constant that is not a path (a variable, a limiter) is not a route: only an identifier that resolves, or a
      // quoted/template path, is judged. An unresolved bare identifier is skipped; an unresolved template path is reported.
      if (unresolved && m[2] === undefined && NOT_A_PATH.has(m[3])) continue;
      found.push({ file: file.slice(SRC.length), path, root: unresolved ? path : path.split('/')[1] });
    }
  }
  return found;
}

const parameterRoutes = (): ScannedRoute[] => scanParameterRoutes(sourceFiles(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') })));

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

  describe('the scanner, on synthetic files', () => {
    const scan = (...texts: string[]) => scanParameterRoutes(texts.map((text, i) => ({ file: `/f${i}.ts`, text })));
    const roots = (...texts: string[]) => scan(...texts).map((r) => r.root);

    it('reads single, double and back-quoted paths and a bare constant as the first argument', () => {
      expect(roots(`app.get('/a/:id', h); app.post("/b/:id", h); app.all(\`/c/:id\`, h);`)).toEqual(['a', 'b', 'c']);
      expect(roots(`const NEW_PATH = '/newroot/:id'; app.get(NEW_PATH, h);`)).toEqual(['newroot']);
    });

    it('follows a constant, an alias and a multi-name aliased import, per file', () => {
      expect(roots(`const P = '/x';`, `const PATH = P; app.get(\`\${PATH}/:id\`, h);`)).toEqual(['x']);
      expect(roots(`const P = '/x';`, `import { A, P as PATH, B } from './y.js'; app.get(\`\${PATH}/:id\`, h);`)).toEqual(['x']);
    });

    it('reports a path it cannot resolve instead of skipping it', () => {
      expect(roots('app.get(`${UNKNOWN}/list`, h);')).toEqual(['${UNKNOWN}/list']);
      expect(roots(`const P = '/x';`, `const P = '/y'; app.get(\`\${P}/:id\`, h);`)).toEqual(['${P}/:id']);
    });

    it('reports a lower-case-prefix route with a parameter and a bare unresolved constant, skips a comment line', () => {
      expect(roots('app.get(`${base}/:id`, h);')).toEqual(['${base}/:id']);
      expect(roots('app.get(SOME_PATH, h);', 'const SOME_PATH = `/x`;')).toEqual(['${SOME_PATH}']);
      expect(roots('// Mounted with app.use(PATH, …)\n * app.get(`/z/:id`, h)')).toEqual([]);
    });

    it('skips a route with no parameter, and a bare identifier that is not a path, and a map key', () => {
      expect(roots(`app.get('/health', h); app.get(limiter, h); app.get(LIMITER, h); m.get(\`\${a}:\${b}\`); app.get(\`\${path}/schema\`, h);`)).toEqual([]);
    });
  });
});
