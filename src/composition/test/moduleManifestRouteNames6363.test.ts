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

/**
 * What a module name may be: the same pattern as `SEGMENT` in `src/shared/lib/moduleManifest.ts` (checked equal, #7623; that
 * constant is not exported, so it is repeated here). A route root outside it (`.well-known`, `my-route`, `2fa`) cannot be a
 * module's name, because defineModule refuses it, so the exact-route guard below does not judge it.
 */
const MODULE_SEGMENT = /^[a-z][a-z0-9]*$/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : [];
  });
}

/** Upper-case names passed first to `.get|use(` that are not paths (middleware, maps). */
const NOT_A_PATH = new Set<string>(['LIMITER']);

interface ScannedRoute { file: string; path: string; root: string; exact: boolean }

/**
 * Every route registration whose path has a parameter, or whose path starts with something the scan cannot resolve (reported,
 * never skipped: a path that starts with an UPPER_CASE constant, one with a visible parameter, or a bare UPPER_CASE first
 * argument followed by a comma that is not in NOT_A_PATH), in these files. Forms read: `.get|post|put|delete|patch|all|use(` with a quoted path, a template path, or a
 * bare UPPER_CASE constant as the first argument. Constants: `const X = '/…'`, `const X = Y;` and `import { Y as X }` (also in
 * a multi-name import), resolved per file; a name declared with two different values is left unresolved. Not read:
 * a bare constant cast to a type whose `<…>` groups nest deeper than four levels or are not closed (a cast with generics, with commas or a `)` inside them, an array or `as unknown as T` is read; a comma inside `<…>` does not end the argument, #7691), a path built from a lower-case variable, `.route({ url })`, array paths, `register(…, { prefix })` and mounted sub-routers (none with a parameter exist today).
 */
export function scanParameterRoutes(input: ReadonlyArray<{ file: string; text: string }>): ScannedRoute[] {
  return scanRoutes(input).filter((r) => !r.exact);
}

/** {@link scanParameterRoutes} plus the exact routes (a resolved path with no parameter, `exact: true`): the same reading, nothing dropped. */
export function scanRoutes(input: ReadonlyArray<{ file: string; text: string }>): ScannedRoute[] {
  // Comment-only lines are not registrations (`// Mounted with app.use(PATH, …)`). A leading `/* … */` is stripped first, so
  // `/* why */ app.get('/zzz/:id', h)` is still read; a line is dropped only when a comment is what remains.
  const files = input.map(({ file, text }) => ({
    file,
    text: text.split('\n').filter((line) => !/^\s*(\/\/|\/?\*)/.test(line.replace(/^(\s*\/\*.*?\*\/)+/, ''))).map((line) => line.replace(/^(\s*\/\*.*?\*\/)+/, '')).join('\n'),
  }));
  const constants = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const { text } of files) {
    for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*)(?:: string)? = (['"])(\/[^'"?]*)\2/g)) {
      if (constants.has(m[1]) && constants.get(m[1]) !== m[3]) ambiguous.add(m[1]);
      constants.set(m[1], m[3]);
    }
  }
  // A cast's type may hold commas inside `<…>` (`as Foo<A, B>`), which are not the comma that ends the argument (#7691): the type is
  // any run of characters but `,` `)` `<`, or a `<…>` group (nested to four levels). Without that, `cache.get(P as Foo<A, B>)` reads as a route.
  let generic = '<[^<>]*>';
  for (let i = 0; i < 3; i++) generic = `<(?:[^<>]|${generic})*>`;
  const castType = `(?:[^,)<]|${generic})*`;
  const route = new RegExp(String.raw`\.(?:get|post|put|delete|patch|all|use)\(\s*(?:(['"\`])((?:\/|\$\{)[^'"\`]*)\1|([A-Z][A-Z0-9_]*)(?=(?:\s+as\s+${castType})?\s*,))`, 'g');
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
      const exact = !unresolved && !/:\w/.test(path);
      // An unresolved path is reported when it starts with an UPPER_CASE constant or shows a parameter; a lower-case variable or a
      // `Map.get(`${a}:${b}`)` key is not (`server.ts` builds `${path}/schema` from a module's own path).
      if (unresolved && !/^\$\{[A-Z][A-Z0-9_]*\}/.test(path) && !/\/:\w/.test(path)) continue;
      // A bare constant that is not a path (a variable, a limiter) is not a route: only an identifier that resolves, or a
      // quoted/template path, is judged. An unresolved bare identifier is reported unless it is in NOT_A_PATH; so is an
      // unresolved template path.
      if (unresolved && m[2] === undefined && NOT_A_PATH.has(m[3])) continue;
      found.push({ file: file.slice(SRC.length), path, root: unresolved ? path : path.split('/')[1], exact });
    }
  }
  return found;
}

/**
 * amalit-server#8912: a module may serve under `/<its name>/…`, as its GraphQL part does (`/core/v1/graphql`). No other module can
 * take that root (module names are unique), so only the module whose folder declares the route may use it.
 */
const ownModuleRoot = ({ file, root }: ScannedRoute): boolean => file.startsWith(`/modules/${root}/`) && modules.some((m) => m.name === root);

const parameterRoutes = (): ScannedRoute[] => scanParameterRoutes(sourceFiles(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') })));

describe('defineModule and route-like names (#6363)', () => {
  it.each(RESERVED_ROUTE_ROOTS.filter((name) => MODULE_SEGMENT.test(name)))('refuses %s', (name) => {
    expect(() => defineModule({ name })).toThrow(/must not read like an existing route/);
  });

  it.each(RESERVED_ROUTE_ROOTS.filter((name) => !MODULE_SEGMENT.test(name)))('%s is not a path segment a module may have anyway', (name) => {
    expect(() => defineModule({ name })).toThrow(/one lower-case path segment/);
  });

  it.each(['my-route', '2fa', '.well-known', 'Abc', 'a_b', 'abc1', 'a'])('MODULE_SEGMENT and defineModule agree on %s (#7623)', (name) => {
    // defineModule's SEGMENT is not exported: this keeps the copy above honest. A reserved name is refused for another reason.
    const accepted = (() => { try { defineModule({ name }); return true; } catch { return false; } })();
    expect(accepted, name).toBe(MODULE_SEGMENT.test(name) && !RESERVED_ROUTE_ROOTS.includes(name));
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

  it("every route with a parameter sits under a reserved root, or under its own module's name (path constants followed)", () => {
    const bad = parameterRoutes()
      .filter((route) => !RESERVED_ROUTE_ROOTS.includes(route.root) && !ownModuleRoot(route))
      .map(({ file, path }) => `${file}: ${path}`);
    expect(bad).toEqual([]);
  });

  it("a module's own root is allowed only for routes its own folder declares (#8912)", () => {
    const scanned = scanParameterRoutes([
      { file: `${SRC}/modules/core/api/own.ts`, text: "app.get('/core/v1/x/:id', h);" },
      { file: `${SRC}/modules/core/api/foreign.ts`, text: "app.get('/platform/v1/x/:id', h);" },
    ]);
    expect(scanned.map((r) => [r.path, ownModuleRoot(r)])).toEqual([['/core/v1/x/:id', true], ['/platform/v1/x/:id', false]]);
  });

  it('every literal route root a module could take is reserved, except auth (the exact routes are no longer a hand edit alone)', () => {
    const scanned = scanRoutes(sourceFiles(SRC).map((file) => ({ file, text: readFileSync(file, 'utf8') })));
    // Positive control: the scan does see the exact routes it guards.
    const exactRoots = new Set(scanned.filter((r) => r.exact).map((r) => r.root));
    for (const root of ['health', 'mcp', 'capabilities']) expect(exactRoots, root).toContain(root);
    const missing = scanned
      .filter((route) => route.exact && MODULE_SEGMENT.test(route.root) && route.root !== 'auth' && !RESERVED_ROUTE_ROOTS.includes(route.root)
        // A module's own literal route, declared by its own folder under its own name (amalit-server#8929: fed's `/fed/push`), reads like no one else's.
        && !ownModuleRoot(route))
      .map(({ file, path }) => `${file}: ${path}`);
    expect(missing).toEqual([]);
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

    it('reads a registration after a leading block comment, and still drops a line that is only a comment', () => {
      expect(roots(`/* why */ app.get('/zzz/:id', h);`)).toEqual(['zzz']);
      expect(roots(`/* a */ /* b */ app.get('/yyy/:id', h);`)).toEqual(['yyy']);
      expect(roots(`/* why */ // app.get('/zzz/:id', h);`)).toEqual([]);
      expect(roots(`/* app.get('/zzz/:id', h); */`)).toEqual([]);
    });

    it('reads a bare constant followed by a cast, and still skips one in NOT_A_PATH', () => {
      expect(roots(`const NEW_PATH = '/newroot/:id'; app.get(NEW_PATH as string, h);`)).toEqual(['newroot']);
      expect(roots('app.get(OTHER as string, h);')).toEqual(['${OTHER}']);
      expect(roots('app.get(LIMITER as RequestHandler, h);')).toEqual([]);
    });

    it('reads a bare constant followed by any cast: a generic, an array, a chain of casts (#7623)', () => {
      const p = "const NEW_PATH = '/newroot/:id'; ";
      expect(roots(`${p}app.get(NEW_PATH as Handler<X>, h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as Foo<A, B>, h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as string[], h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as unknown as string, h);`)).toEqual(['newroot']);
      expect(roots('app.get(OTHER as unknown as string, h);')).toEqual(['${OTHER}']);
    });

    it('a comma inside a cast type is not the comma that ends the argument (#7691)', () => {
      const p = "const NEW_PATH = '/newroot/:id'; ";
      expect(roots(`${p}const v = cache.get(NEW_PATH as Foo<A, B>)\nfoo(a, b);`)).toEqual([]);
      expect(roots(`${p}const v = cache.get(NEW_PATH as Map<string, Array<A, B>>)\nfoo(a, b);`)).toEqual([]);
      expect(roots(`${p}app.get(NEW_PATH as Map<string, Array<A, B>>, h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as Foo<A, B> as unknown as string, h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as Fn<() => void>, h);`)).toEqual(['newroot']);
    });

    it('does not read the two limits the scanner documents: a cast nested deeper than four levels, and one with an unclosed `<` (#7795)', () => {
      const p = "const NEW_PATH = '/newroot/:id'; ";
      // Control: four levels is read, so the two cases below are the limit and not a broken input.
      expect(roots(`${p}app.get(NEW_PATH as A<B<C<D<E, F>>>>, h);`)).toEqual(['newroot']);
      expect(roots(`${p}app.get(NEW_PATH as A<B<C<D<E<F, G>>>>>, h);`)).toEqual([]);
      expect(roots(`${p}app.get(NEW_PATH as A<B, h);`)).toEqual([]);
    });

    it('a cast with no comma after it is not a route: the read stops at the closing parenthesis and does not run on into the next line (#7623)', () => {
      expect(roots(`const NEW_PATH = '/newroot/:id';\nconst v = cache.get(NEW_PATH as string)\nfoo(a, b);`)).toEqual([]);
    });

    it('scanRoutes also returns the exact routes, scanParameterRoutes does not', () => {
      const text = `app.get('/metrics', h); app.get('/new/:id', h); const P = '/ping'; app.use(P, h);`;
      expect(scanRoutes([{ file: '/f.ts', text }]).map((r) => [r.root, r.exact])).toEqual([['metrics', true], ['new', false], ['ping', true]]);
      expect(roots(text)).toEqual(['new']);
    });

    it('skips a route with no parameter, and a bare identifier that is not a path, and a map key', () => {
      expect(roots(`app.get('/health', h); app.get(limiter, h); app.get(LIMITER, h); m.get(\`\${a}:\${b}\`); app.get(\`\${path}/schema\`, h);`)).toEqual([]);
    });
  });
});
