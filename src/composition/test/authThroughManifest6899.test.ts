/**
 * hadron-server#6899 (slice 35 of #6864; decision D7): the composition reaches `auth`'s background jobs and HTTP routes
 * only through `auth`'s manifest (`src/modules/auth/module.ts`, read from the list in `modules.ts`), mounts every one
 * of its routes, and keeps the order they had when the handlers stood in `server.ts`.
 *
 * The order is read from the app `createServer` builds, not from the source: Express answers with the first route that
 * matches and runs middleware in the order it was added, and the ceremony pages of `core` and `platform` stand between
 * `auth`'s mounts.
 */
import type { Express } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moduleManifests } from '../modules.js';
import { createServerOnCleanDb } from './startServerFixture.js';

vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const COMPOSITION = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(COMPOSITION, '../..');

/** The names `auth` now mounts or starts itself. */
const AUTHS_OWN = new Set([
  'mountProviderSignInRoutes', 'mountOAuthRoutes', 'mountEmailSignInRoutes', 'mountDevLoginRoutes', 'mountPasskeyCeremonyRoutes',
  'mountActConfirmationRoutes', 'mountPasskeySignInRoutes', 'mountFreshSignInRoutes', 'mountSessionRoutes',
  'buildAuthRateAdmission', 'buildEmailSendPerIpRateLimit', 'buildEmailRecipientRateLimit', 'emailSendLimitsOf',
  'startRateBucketCleanupLoop', 'startMergeConsentSweepLoop', 'startPasskeyCeremonySweepLoop', 'startOauthClientGcLoop',
  'startUserDeletionNoticeLoop', 'startPasskeyRegistrationNoticeLoop',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__golden__' || e.name === 'test' ? [] : sourceFiles(path);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [path] : [];
  });
}

/** Each relative import or re-export of a file: its target, from the repository root, and the names it binds. */
function imports(file: string): Array<{ target: string; names: string[] }> {
  return importsOf(readFileSync(file, 'utf8'), file);
}

function importsOf(text: string, file: string): Array<{ target: string; names: string[] }> {
  const out: Array<{ target: string; names: string[] }> = [];
  for (const m of text.matchAll(/(?:import|export)\s+(?:type\s+)?([^'";]*?)\s*from\s*['"](\.[^'"]+)['"]/g)) {
    // `export * from` and `import * as ns from` bind a whole module, so no name can be checked: marked like a dynamic import.
    const names = /\*/.test(m[1]) ? ['<star>'] : [...m[1].matchAll(/([A-Za-z_$][\w$]*)(?:\s+as\s+[\w$]+)?/g)].map((n) => n[1]).filter((n) => n !== 'type' && n !== 'as');
    out.push({ target: relative(REPO, resolve(dirname(file), m[2])), names });
  }
  for (const m of text.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    out.push({ target: relative(REPO, resolve(dirname(file), m[1])), names: ['<dynamic>'] });
  }
  // A side-effect import binds no name: `import './x.js';`.
  for (const m of text.matchAll(/^\s*import\s*['"](\.[^'"]+)['"]/gm)) {
    out.push({ target: relative(REPO, resolve(dirname(file), m[1])), names: ['<side-effect>'] });
  }
  return out;
}

interface Layer {
  name: string;
  route?: { path: string; methods: Record<string, boolean>; stack: unknown[] };
  handle: { stack?: Layer[] };
}

/** Every route (`METHOD path xHandlers`) and middleware (its name) of the app, in the order Express tries them. */
function layersOf(app: Express): string[] {
  const flat = (stack: Layer[]): string[] => stack.flatMap((l) => {
    if (l.route) return [`${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path} x${l.route.stack.length}`];
    return l.handle.stack ? flat(l.handle.stack) : [`use ${l.name}`];
  });
  return flat((app as unknown as { _router: { stack: Layer[] } })._router.stack);
}

/**
 * What the server served when the handlers stood in `server.ts` (main `cd09f290f9`): each route with its number of
 * handlers, so a rate limit or a body parser that goes missing shows too. A route added on purpose is added here.
 */
const ORDER = `
use cookieParser
GET /auth/github x2
GET /auth/github/callback x2
GET /auth/google x2
GET /auth/google/callback x2
GET /auth/apple x2
POST /auth/apple/callback x3
GET /.well-known/oauth-protected-resource x1
GET /.well-known/oauth-authorization-server x1
POST /oauth/register x3
GET /oauth/authorize x2
POST /oauth/authorize x5
POST /oauth/authorize/switch x5
POST /oauth/authorize/email x7
POST /oauth/authorize/email/code x4
POST /oauth/token x3
POST /auth/email x6
GET /auth/email/code x2
POST /auth/email/code x4
GET /auth/email/verify x2
GET /auth/dev/login x1
GET /passkeys/register x1
GET /passkeys/window/end x1
GET /passkeys/revoke x1
GET /passkeys/assets/ceremony.js x1
POST /passkeys/register/challenge x2
POST /passkeys/register/start x3
POST /passkeys/register/finish x3
POST /passkeys/window/end x2
POST /passkeys/window/preview x2
POST /passkeys/register/stop x2
GET /passkeys/cancel x1
POST /passkeys/cancel x3
POST /passkeys/revoke/challenge x2
POST /passkeys/revoke/start x4
POST /passkeys/revoke/finish x3
GET /signing/ceremony.js x2
GET /signing/:id x2
POST /signing/:id/proof/challenge x2
POST /signing/:id/proof x4
POST /signing/:id/challenge x3
POST /signing/:id/complete x4
POST /signing/:id/decline x4
_ALL /core/v1/graph/memories/:memoryId x1
GET /grant-signing/ceremony.js x2
GET /grant-signing/:id x2
POST /grant-signing/:id/proof/challenge x3
POST /grant-signing/:id/proof x5
POST /grant-signing/:id/challenge x4
POST /grant-signing/:id/complete x4
POST /grant-signing/:id/decline x4
GET /grant-selection-signing/ceremony.js x2
GET /grant-selection-signing/:id x2
POST /grant-selection-signing/:id/proof/challenge x2
POST /grant-selection-signing/:id/proof x4
POST /grant-selection-signing/:id/challenge x4
POST /grant-selection-signing/:id/complete x4
POST /grant-selection-signing/:id/decline x4
GET /secret-changes/ceremony.js x2
GET /secret-changes/:id x2
POST /secret-changes/:id/proof/challenge x4
POST /secret-changes/:id/proof x4
POST /secret-changes/:id/complete x4
POST /secret-changes/:id/decline x4
GET /confirmations/ceremony.js x2
GET /confirmations/:id x2
POST /confirmations/:id/proof/challenge x4
POST /confirmations/:id/proof x4
POST /confirmations/:id/complete x4
GET /secret-reveal/ceremony.js x2
GET /secret-reveal/:id x2
POST /secret-reveal/:id/challenge x2
POST /secret-reveal/:id/reveal x4
GET /auth/passkey/sign-in x2
GET /auth/passkey/sign-in.js x2
POST /auth/passkey/sign-in/options x3
POST /auth/passkey/sign-in/complete x4
POST /passkeys/sign-in/:provider/start x3
POST /passkeys/sign-in/email x5
GET /passkeys/sign-in/confirm x1
GET /passkeys/sign-in/email/verify x1
POST /passkeys/sign-in/confirm x3
GET /passkeys/sign-ins/connect/:provider x2
GET /passkeys/sign-ins/disconnect/:provider x2
POST /passkeys/sign-ins/disconnect/:provider x3
POST /passkeys/sign-ins/connect/:provider x3
POST /passkeys/sign-ins/connect/:provider/confirm x3
POST /auth/session x2
GET /auth/me x2
`.trim().split('\n');

/**
 * The ceremony pages of `core` (`/signing`), its graph route (`/core/…`, #8912) and `platform` (`/grant-signing`, `/grant-selection-signing`, `/secret-changes`,
 * `/secret-reveal`) stand between `auth`'s mounts in the list below; they are not `auth`'s routes (#7697).
 */
const OTHER_MODULES_ROUTE = /^(GET|POST) \/(signing|grant-signing|grant-selection-signing|secret-changes|secret-reveal|core)\//;

afterEach(() => { vi.unstubAllEnvs(); });

describe('#6899 the composition reaches auth\'s jobs and routes only through auth\'s manifest', () => {
  const all = sourceFiles(COMPOSITION).map((file) => ({ file: relative(REPO, file), imports: imports(file) }));

  it('imports none of the names auth mounts or starts itself', () => {
    const hits = all.flatMap(({ file, imports: list }) =>
      list.filter((i) => i.target.startsWith('src/modules/auth/'))
        .flatMap((i) => i.names.filter((n) => AUTHS_OWN.has(n)).map((n) => `${file}: ${n} from ${i.target}`)));
    expect(hits).toEqual([]);
  });

  it('reaches no file of auth through a dynamic, a side-effect or a star import or re-export, which bind no name to check', () => {
    const hits = all.flatMap(({ file, imports: list }) =>
      list.filter((i) => i.target.startsWith('src/modules/auth/') && i.names.some((n) => n === '<dynamic>' || n === '<side-effect>' || n === '<star>'))
        .map((i) => `${file}: ${i.target}`));
    expect(hits).toEqual([]);
  });

  it('the import scan sees every form: import, type import, export from, export * from, export * as, import * as, dynamic, side-effect', () => {
    const forms = [
      `import { mountOAuthRoutes } from './a.js';`,
      `import type { T } from './b.js';`,
      `export { startOauthClientGcLoop } from './c.js';`,
      `export * from './d.js';`,
      `export * as ns from './e.js';`,
      `import * as all from './i.js';`,
      `const m = await import('./f.js');`,
      `import './g.js';`,
      `import {\n  a,\n  b,\n} from './h.js';`,
    ].join('\n');
    const found = importsOf(forms, join(REPO, 'x.ts')).map((i) => `${i.target}:${i.names.join(',')}`).sort();
    expect(found).toEqual([
      'a.js:mountOAuthRoutes', 'b.js:T', 'c.js:startOauthClientGcLoop', 'd.js:<star>', 'e.js:<star>', 'f.js:<dynamic>', 'g.js:<side-effect>', 'h.js:a,b', 'i.js:<star>',
    ]);
  });

  // #6899 PR 4: and in the memory-only server's own list (`memoryOnly/server.ts`), which may not import `modules.ts`.
  it('imports auth\'s manifest only in the lists of modules', () => {
    expect(all.filter((f) => f.imports.some((i) => i.target === 'src/modules/auth/module.js')).map((f) => f.file).sort())
      .toEqual(['src/composition/memoryOnly/server.ts', 'src/composition/modules.ts']);
  });

  it('the memory-only server mounts every route group of the manifest once, in the manifest\'s order, and starts its jobs in one loop', () => {
    const server = readFileSync(join(COMPOSITION, 'memoryOnly/server.ts'), 'utf8');
    const mounted = [...server.matchAll(/^ {2}authModule\.routes\.(\w+)\(app\);$/gm)].map((m) => m[1]);
    expect(mounted).toEqual(Object.keys(moduleManifests.auth.routes));
    expect(server.match(/startModuleJobs\('auth', authModule\.jobs\)/g)).toHaveLength(1);
  });

  it('server.ts mounts every route group of the manifest once, and starts its jobs in one loop', () => {
    const server = readFileSync(join(COMPOSITION, 'server.ts'), 'utf8');
    const mounted = [...server.matchAll(/^ {2}moduleManifests\.auth\.routes\.(\w+)\(app\);$/gm)].map((m) => m[1]);
    expect(mounted).toEqual(Object.keys(moduleManifests.auth.routes));
    expect(server.match(/startModuleJobs\('auth', moduleManifests\.auth\.jobs\)/g)).toHaveLength(1);
  });
});

describe('#6899 the routes keep their order', () => {
  it('from the cookie parser to /auth/me, with every sign-in switch on', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    const layers = layersOf(await createServerOnCleanDb());
    const from = layers.indexOf('use cookieParser');
    const to = layers.findIndex((l) => l.startsWith('GET /auth/me '));
    expect(from).toBeGreaterThan(-1);
    expect(layers.slice(from, to + 1)).toEqual(ORDER);
  });

  // Diagnostic, not a second pin: when the test above is red, this one says whether auth's own routes moved or only the
  // ceremony pages of the other modules between them. It cannot fail alone.
  it('auth\'s own routes, with the other modules\' ceremony pages left out, are the same in the same order', async () => {
    vi.stubEnv('PASSKEY_SIGNING_ENABLED', 'true');
    vi.stubEnv('PASSKEY_REGISTRATION_ENABLED', 'true');
    const layers = layersOf(await createServerOnCleanDb());
    const from = layers.indexOf('use cookieParser');
    const to = layers.findIndex((l) => l.startsWith('GET /auth/me '));
    const ownOnly = (list: string[]) => list.filter((l) => !OTHER_MODULES_ROUTE.test(l));
    expect(ownOnly(layers.slice(from, to + 1))).toEqual(ownOnly(ORDER));
    expect(ORDER.filter((l) => OTHER_MODULES_ROUTE.test(l)).length).toBeGreaterThan(0);
  });
});
