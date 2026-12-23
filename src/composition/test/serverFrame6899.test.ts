/**
 * hadron-server#6899, pull request 2 ("one server frame"; slice 35 of #6864, decision D-2026-12-05-004): the request
 * middleware, the GraphQL endpoint and the fault tail are parts that take the modules, the plugins and the session step as
 * input, and the full server is built from them.
 *
 * Pinned:
 * 1. the parts in `src/composition/frame/` load nothing of a module above `core`, nor `hooks.ts`, `server.ts` or
 *    `modules.ts`, so a server of `auth` and `core` alone (pull request 4) can use them;
 * 2. `server.ts` mounts the middleware, every GraphQL endpoint and the fault tail through them, and nowhere by hand;
 * 3. the full server's routes and middleware, in order, are the ones it had before (main `2bddb8e47b`);
 * 4. the plugins and the session step given are the ones that run: a plugin sees each request, a session the step marks
 *    refused reaches the resolvers as refused, a refusal the step throws is answered 409 with its own code, and a fault
 *    responder given is asked before the generic envelope.
 */
import express, { type Express } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { GraphQLError } from 'graphql';
import type { ApolloServerPlugin } from '@apollo/server';
import type { Context } from '../../modules/core/api/graphql/schema/resolvers.helpers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readGraphqlAdmissionConfig } from '../api/graphql/admission.js';
import { mountRequestFrame } from '../frame/requestFrame.js';
import { mountGraphqlEndpoint, type SessionStep } from '../frame/graphqlEndpoint.js';
import { mountFaultTail } from '../frame/faultTail.js';
import { createServerOnCleanDb } from './startServerFixture.js';
import { redirectLogOutput } from '../../shared/lib/log/index.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const COMPOSITION = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(COMPOSITION, '../..');
const FRAME = join(COMPOSITION, 'frame');

/** The files a file loads when it runs: static imports and re-exports that are not type-only, and `import('…')`. */
function runtimeImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const add = (spec: string) => {
    if (!spec.startsWith('.')) return;
    const base = resolve(dirname(file), spec).replace(/\.js$/, '');
    const hit = [`${base}.ts`, `${base}/index.ts`].find((candidate) => existsSync(candidate));
    if (hit) out.push(hit);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : undefined;
      const typeOnly = !!clause && (clause.isTypeOnly || (!clause.name && !!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
      if (!typeOnly) add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) add(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [arg] = node.arguments;
      if (arg && ts.isStringLiteral(arg)) add(arg.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** Every file reached from `roots`, with the path that first reached it. */
function reach(roots: string[]): Map<string, string[]> {
  const paths = new Map<string, string[]>(roots.map((root) => [root, [root]]));
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const next of runtimeImports(file)) {
      if (paths.has(next)) continue;
      paths.set(next, [...paths.get(file)!, next]);
      queue.push(next);
    }
  }
  return paths;
}

/** A file a part of the frame may load: `shared`, `auth`, `core`, the generated client, or the composition's own helpers. */
function allowedForFrame(file: string): boolean {
  const path = relative(REPO, file);
  if (['src/composition/hooks.ts', 'src/composition/server.ts', 'src/composition/modules.ts'].includes(path)) return false;
  return ['src/shared/', 'src/modules/auth/', 'src/modules/core/', 'src/generated/', 'src/composition/'].some((p) => path.startsWith(p));
}

describe('#6899 PR 2: the frame loads nothing of a module above core', () => {
  it('reaches only shared, auth, core and the composition\'s own helpers from every part', () => {
    const parts = existsSync(FRAME) ? readdirSync(FRAME).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).sort() : [];
    expect(parts).toEqual(['faultTail.ts', 'graphqlEndpoint.ts', 'requestFrame.ts']);
    const reached = reach(parts.map((f) => join(FRAME, f)));
    const outside = [...reached].filter(([file]) => !allowedForFrame(file)).map(([, path]) => path.map((f) => relative(REPO, f)).join(' -> '));
    expect(outside).toEqual([]);
    // The walk is real: it reaches into auth and core.
    expect([...reached.keys()].some((f) => relative(REPO, f).startsWith('src/modules/core/'))).toBe(true);
  });

  it('a planted import of a module above core is found (the walk sees what it pins)', () => {
    const planted = reach([join(COMPOSITION, 'lib/internalFaultErrorHandler.ts')]);
    expect([...planted.keys()].map((f) => relative(REPO, f))).toContain('src/modules/platform/lib/sessionSuperseded.ts');
  });
});

describe('#6899 PR 2: server.ts is built from the frame', () => {
  const server = readFileSync(join(COMPOSITION, 'server.ts'), 'utf8');

  it('mounts no GraphQL endpoint, body parser, CORS or error handler by hand', () => {
    for (const byHand of ['new ApolloServer(', 'expressMiddleware(', 'cookieParser(', 'cors(', 'express.json(', 'setupExpressErrorHandler(', 'app.use(internalFaultErrorHandler']) {
      expect(server, byHand).not.toContain(byHand);
    }
  });

  it('mounts the middleware and the tail once, and every GraphQL endpoint with the same frame', () => {
    expect(server.match(/\bmountRequestFrame\(app, /g)).toHaveLength(1);
    expect(server.match(/\bmountFaultTail\(app, /g)).toHaveLength(1);
    expect(server.match(/\bmountGraphqlEndpoint\(app, [^\n]*, graphqlFrame\);/g)).toHaveLength(2);
  });

  it('gives the frame a list it builds anew on each call, so no plugin instance is shared between endpoints', () => {
    // The frame calls `plugins` once per endpoint (pinned below); here the full server's function builds the list in
    // its own body, as main built it per endpoint: complexityAdmissionPlugin(admission) and memoryPressurePlugin().
    // The list is main 2bddb8e47b's, word for word and in the same order (LOCAL P3 F2 on #7992: the order was unpinned).
    expect(server).toContain('plugins: () => [sentryApolloPlugin, impersonationReadOnlyPlugin, staleSessionHeaderPlugin, signedOutRefDoorsPlugin, billingOnlyPlugin, workerCredentialSurfacePlugin, taskWarningsPlugin, deliveryPendingPlugin, hostKeyUsePlugin, requestReadCachesPlugin, complexityAdmissionPlugin(admission), memoryPressurePlugin(), requestTelemetryPlugin],');
  });
});

type Layer = { name: string; regexp?: RegExp; route?: { path: string; methods: Record<string, boolean>; stack: unknown[] }; handle: { stack?: Layer[] } };

function layersOf(app: Express): string[] {
  const flat = (stack: Layer[]): string[] => stack.flatMap((l) => {
    if (l.route) return [`${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path} x${l.route.stack.length}`];
    return l.handle.stack ? flat(l.handle.stack) : [`use ${l.name} ${String(l.regexp)}`];
  });
  return flat((app as unknown as { _router: { stack: Layer[] } })._router.stack);
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('#6899 PR 2: the full server keeps its routes and middleware', () => {
  it('in the order main 2bddb8e47b had them, with every sign-in switch on', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    const expected = readFileSync(join(COMPOSITION, 'test/serverFrame6899.layers.txt'), 'utf8').trimEnd().split('\n');
    expect(layersOf(await createServerOnCleanDb())).toEqual(expected);
  }, 60_000);
});

/** A bare server made of the frame alone, over one query, with the session step and plugins given. */
async function frameServer(sessionStep: SessionStep, plugins: () => ApolloServerPlugin<Context>[]): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express();
  mountRequestFrame(app, { modules: [] });
  await mountGraphqlEndpoint(app, '/graphql', {
    typeDefs: 'type Query { refused: Boolean }',
    resolvers: { Query: { refused: (_: unknown, __: unknown, ctx: { sessionBindingRefused?: boolean }) => ctx.sessionBindingRefused === true } },
  }, { admission: readGraphqlAdmissionConfig({}), plugins, sessionStep });
  app.get('/fails', () => { throw new Error('teapot'); });
  mountFaultTail(app, { responders: [(res, error) => (error as Error).message === 'teapot' && (res.status(418).json({ code: 'TEAPOT' }), true)] });
  const server: Server = await new Promise((done) => { const s = app.listen(0, () => done(s)); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}

const ask = (url: string, headers: Record<string, string> = {}) => fetch(`${url}/graphql`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ query: '{ refused }' }),
});

describe('#6899 PR 2: the frame runs the plugins and the session step it is given', () => {
  it('builds the plugins afresh for each endpoint, so each Apollo instance starts its own (LOCAL P2 on #7992)', async () => {
    const started: object[] = [];
    const plugins = () => {
      const plugin: ApolloServerPlugin<Context> = {
        async serverWillStart() { started.push(plugin); },
      };
      return [plugin];
    };
    const step: SessionStep = { bind: async () => {}, isRefusal: (_error): _error is GraphQLError => false };
    const frame = { admission: readGraphqlAdmissionConfig({}), plugins, sessionStep: step };
    const schema = { typeDefs: 'type Query { ok: Boolean }', resolvers: { Query: { ok: () => true } } };
    const app = express();
    mountRequestFrame(app, { modules: [] });
    await mountGraphqlEndpoint(app, '/graphql', schema, frame);
    await mountGraphqlEndpoint(app, '/second/v1/graphql', schema, frame);
    expect(started).toHaveLength(2);
    expect(started[0]).not.toBe(started[1]);
  });

  it('runs each plugin given, and a session the step marks refused reaches the resolvers as refused', async () => {
    const seen: string[] = [];
    const bound: Array<string | undefined> = [];
    const step: SessionStep = {
      bind: async (req, _db, auth) => { bound.push(req.header('x-test-session')); if (req.header('x-test-session')) auth.sessionBindingRefused = true; },
      isRefusal: (_error): _error is GraphQLError => false,
    };
    const plugin: ApolloServerPlugin<Context> = { async requestDidStart() { seen.push('plugin'); } };
    const s = await frameServer(step, () => [plugin]);
    try {
      expect(await (await ask(s.url)).json()).toEqual({ data: { refused: false } });
      expect(await (await ask(s.url, { 'x-test-session': 'someone-else' })).json()).toEqual({ data: { refused: true } });
      expect(bound).toEqual([undefined, 'someone-else']);
      expect(seen).toEqual(['plugin', 'plugin']);
    } finally { await s.close(); }
  });

  it('answers a refusal the step throws with 409 and its own code, and a fault responder given before the envelope', async () => {
    const refusal = new GraphQLError('That session is not yours.', { extensions: { code: 'TEST_SESSION_REFUSED' } });
    const step: SessionStep = {
      bind: async () => { throw refusal; },
      isRefusal: (error): error is GraphQLError => error === refusal,
    };
    const lines: string[] = [];
    const restoreLog = redirectLogOutput((line) => { lines.push(line); }, 'info');
    const s = await frameServer(step, () => []);
    try {
      const answer = await ask(s.url);
      expect(answer.status).toBe(409);
      const body = await answer.json() as { errors?: Array<{ extensions?: { code?: string } }> };
      expect(body.errors?.[0]?.extensions?.code).toBe('TEST_SESSION_REFUSED');
      // The request line notes the session as refused, though this step knows its refusal only by identity and the
      // context builder rethrows a 409 wrap of it (BLIND P2 on #7992).
      const requestId = answer.headers.get('x-request-id');
      expect(requestId).toBeTruthy();
      const ours = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === 'request' && l.requestId === requestId);
      await vi.waitFor(() => expect(ours()).toHaveLength(1));
      expect(ours()[0]).toMatchObject({ session: 'refused', outcome: 'TEST_SESSION_REFUSED', status: 409 });
      const fault = await fetch(`${s.url}/fails`);
      expect(fault.status).toBe(418);
      expect(await fault.json()).toEqual({ code: 'TEAPOT' });
    } finally { restoreLog(); await s.close(); }
  });
});
