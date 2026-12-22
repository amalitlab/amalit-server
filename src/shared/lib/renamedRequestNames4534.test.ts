/**
 * #4534 step 3: one lookup for the renamed request headers and cookies. The current name decides whenever it is sent; the
 * former one is read only in its absence; writing a cookie always expires its former name.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { describe, expect, it } from 'vitest';
import {
  clearRenamedCookie, readRenamedCookie, readRenamedHeader, readRenamedParsedCookie, setRenamedCookie,
  type RenamedHeader,
} from './renamedRequestNames.js';

const HEADERS: RenamedHeader[] = ['session', 'client-id', 'memory-keys', 'operation-key'];
const withHeaders = (headers: Record<string, string | string[]>) => ({ headers });
const withCookie = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } });

describe('readRenamedHeader (#4534)', () => {
  it.each(HEADERS)('x-*-%s: either name alone is read, and the current one decides when both are sent', (name) => {
    expect(readRenamedHeader(withHeaders({ [`x-amalit-${name}`]: 'new' }), name)).toBe('new');
    expect(readRenamedHeader(withHeaders({ [`x-hadron-${name}`]: 'old' }), name)).toBe('old');
    expect(readRenamedHeader(withHeaders({ [`x-amalit-${name}`]: 'new', [`x-hadron-${name}`]: 'old' }), name)).toBe('new');
    expect(readRenamedHeader(withHeaders({}), name)).toBeUndefined();
  });

  it('an empty current header is sent, so it is not replaced by the former one', () => {
    expect(readRenamedHeader(withHeaders({ 'x-amalit-operation-key': '', 'x-hadron-operation-key': 'old' }), 'operation-key')).toBe('');
  });
});

describe('the renamed cookies (#4534)', () => {
  it('raw header: either name alone is read, the current one decides, and an empty current one is not replaced', () => {
    expect(readRenamedCookie(withCookie('a=1; amalit_signing=new=='), 'amalit_signing')).toBe('new==');
    expect(readRenamedCookie(withCookie('a=1; hadron_signing=old'), 'amalit_signing')).toBe('old');
    expect(readRenamedCookie(withCookie('hadron_signing=old; amalit_signing=new'), 'amalit_signing')).toBe('new');
    expect(readRenamedCookie(withCookie('hadron_signing=old; amalit_signing='), 'amalit_signing')).toBeNull();
    expect(readRenamedCookie(withCookie('hadron_signing_x=1; xamalit_signing=2'), 'amalit_signing')).toBeNull();
    expect(readRenamedCookie(withCookie(), 'amalit_signing')).toBeNull();
  });

  it('parsed cookies: the same rule', () => {
    const read = (cookies: Record<string, string> | undefined) => readRenamedParsedCookie({ cookies: cookies as Record<string, string> }, 'amalit_token');
    expect(read({ amalit_token: 'new', hadron_token: 'old' })).toBe('new');
    expect(read({ hadron_token: 'old' })).toBe('old');
    expect(read({ amalit_token: '', hadron_token: 'old' })).toBe('');
    expect(read(undefined)).toBeUndefined();
    expect(readRenamedParsedCookie({ cookies: { _hadron_csrf: 'old' } }, '_amalit_csrf')).toBe('old');
  });

  it('setting writes the current name and expires the former; clearing expires both; the flags are the same', async () => {
    const app = express();
    const options = { httpOnly: true, secure: true, sameSite: 'strict' as const, path: '/p', maxAge: 60_000 };
    app.get('/set', (_req, res) => { setRenamedCookie(res, 'amalit_signing', 'v', options); res.end(); });
    app.get('/clear', (_req, res) => { clearRenamedCookie(res, 'amalit_signing', options); res.end(); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const gone = '=; Path=/p; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict';
      const set = (await fetch(`${base}/set`)).headers.getSetCookie();
      expect(set).toHaveLength(2);
      expect(set[0]).toMatch(/^amalit_signing=v; Max-Age=60; Path=\/p; .*HttpOnly; Secure; SameSite=Strict$/);
      expect(set[1]).toBe(`hadron_signing${gone}`);
      const cleared = (await fetch(`${base}/clear`)).headers.getSetCookie();
      expect(cleared.map((c) => c.split('=')[0])).toEqual(['amalit_signing', 'hadron_signing']);
      expect(cleared[1]).toBe(`hadron_signing${gone}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('every read and write goes through the one lookup (#4534)', () => {
  /** Files outside the rule, each with its reason: none of them reads or writes one of the server's renamed names. */
  const EXEMPT_SCRIPTS = new Map([
    ['scripts/passkey-spike/preview.mjs', 'a stand-alone spike with its own `spike_sid` cookie'],
    ['scripts/rename/rename-to-amalit.mjs', 'the rename tool; it names the former spellings to replace them'],
  ]);
  const walk = (root: string, keep: (f: string) => boolean) =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((f) => join(root, f).split('\\').join('/'))
      .filter((f) => !f.includes('node_modules/') && keep(f))
      .map((f) => ({ f, text: readFileSync(f, 'utf8') }));
  const sources = [
    ...walk('src', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/\/(test|generated)\//.test(f) && !f.endsWith('lib/renamedRequestNames.ts')),
    // The scripts are walked as `src` is: tests and their fixtures are source text for a check, not server code (#7745 F3).
    ...walk('scripts', (f) => /\.(ts|mjs|cjs|js)$/.test(f) && !/\.test\.[a-z]+$/.test(f) && !/\/(test|testdata|fixtures|__fixtures__)\//.test(f) && !EXEMPT_SCRIPTS.has(f)),
  ];
  const matching = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ f }) => f);

  it('walks the server source and the scripts, and the exempt scripts still exist', () => {
    const found = sources.map(({ f }) => f);
    // A walk that found nothing would pass every rule below, so name files it must reach instead of counting them.
    expect(found).toContain('src/composition/server.ts');
    expect(found).toContain('src/modules/auth/auth/oauth.ts');
    expect(found.some((f) => f.startsWith('scripts/'))).toBe(true);
    for (const f of EXEMPT_SCRIPTS.keys()) expect(() => readFileSync(f, 'utf8'), f).not.toThrow();
    // What the walk leaves out, left out: no dependency tree, no test or fixture of the scripts.
    expect(found.filter((f) => f.includes('node_modules/') || /\.test\.[a-z]+$/.test(f))).toEqual([]);
    expect(found).not.toContain('scripts/check-own-hosts.test.ts');
  });

  it('no source reads a renamed header, under either name, without it', () => {
    expect(matching(/headers\s*(\?\.)?\[\s*['"`]x-(amalit|hadron)-|\.(get|header)\(\s*['"`]x-(amalit|hadron)-/i)).toEqual([]);
  });

  it('no source spells a former cookie name, or sets or clears a renamed cookie, without it', () => {
    expect(matching(/['"`]_?hadron_(token|csrf|ceremony|ceremony_browser|ceremony_leg|ceremony_next|act_confirmation|pending_signin|connect_bind|signing|grant_signing|grant_selection_signing|secret_reveal|secret_change)['"`]/)).toEqual([]);
    expect(matching(/\.(cookie|clearCookie)\(/)).toEqual([]);
    expect(matching(/req\.cookies(\?\.)?\[(?!CSRF_COOKIE\])/)).toEqual([]);
    expect(matching(/headers\.cookie\b/)).toEqual([]);
  });
});
