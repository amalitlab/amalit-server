/**
 * hadron-server#7679 — the count of reads that fell back to a former `X-Hadron-*` header or former `hadron_` cookie name, and the
 * `former_name.use` line that reports it. The rules (the gate on #7679, conditions 1 to 5): a fall back counts once under exactly its
 * name; the current name, and a request with both, count nothing; a name outside the closed lists is no label; the line carries
 * the name and the count and no value; which name wins and what comes back is unchanged; a failing counter or logger loses the count.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { redirectLogOutput } from '../log/index.js';
import {
  RENAMED_COOKIES, RENAMED_HEADERS, readRenamedCookie, readRenamedHeader, readRenamedParsedCookie, takeFormerNameUse,
  type RenamedCookie,
} from '../renamedRequestNames.js';
import { formerNameFields, startFormerNameLine, stopFormerNameLine } from './formerNameLine.js';

const undo: Array<() => void> = [];
beforeEach(() => { takeFormerNameUse(); });
afterEach(() => { stopFormerNameLine(); while (undo.length) undo.pop()!(); });
const capture = () => {
  const lines: Array<Record<string, unknown>> = [];
  undo.push(redirectLogOutput((line) => { lines.push(JSON.parse(line)); }, 'info'));
  return lines;
};
const counts = () => Object.fromEntries(takeFormerNameUse().map((u) => [`${u.surface}:${u.name}`, u.count]));
const SECRET = 'planted-secret-value-7679';

describe('#7679 what counts', () => {
  it.each(RENAMED_HEADERS)('header %s: the former name alone counts once under its own name; the current name and both count nothing', (name) => {
    expect(readRenamedHeader({ headers: { [`x-hadron-${name}`]: SECRET } }, name)).toBe(SECRET);
    expect(counts()).toEqual({ [`header:x-hadron-${name}`]: 1 });
    expect(readRenamedHeader({ headers: { [`x-amalit-${name}`]: 'new' } }, name)).toBe('new');
    expect(readRenamedHeader({ headers: { [`x-amalit-${name}`]: 'new', [`x-hadron-${name}`]: SECRET } }, name)).toBe('new');
    expect(readRenamedHeader({ headers: { [`x-amalit-${name}`]: '', [`x-hadron-${name}`]: SECRET } }, name)).toBe('');
    expect(readRenamedHeader({ headers: {} }, name)).toBeUndefined();
    expect(counts()).toEqual({});
  });

  it.each(RENAMED_COOKIES)('cookie %s, raw header and parsed: the former name alone counts under its own name; the current name and both count nothing', (cookie) => {
    const former = cookie.replace('amalit', 'hadron');
    expect(readRenamedCookie({ headers: { cookie: `${former}=${SECRET}` } }, cookie)).toBe(SECRET);
    expect(readRenamedParsedCookie({ cookies: { [former]: SECRET } }, cookie)).toBe(SECRET);
    expect(counts()).toEqual({ [`cookie:${former}`]: 2 });
    readRenamedCookie({ headers: { cookie: `${cookie}=new` } }, cookie);
    readRenamedCookie({ headers: { cookie: `${former}=${SECRET}; ${cookie}=new` } }, cookie);
    readRenamedCookie({ headers: { cookie: `${former}=${SECRET}; ${cookie}=` } }, cookie);
    readRenamedParsedCookie({ cookies: { [cookie]: 'new' } }, cookie);
    readRenamedParsedCookie({ cookies: { [former]: SECRET, [cookie]: 'new' } }, cookie);
    readRenamedCookie({ headers: {} }, cookie);
    readRenamedParsedCookie({ cookies: undefined as never }, cookie);
    expect(counts()).toEqual({});
  });

  it('a failing counter never fails a read: the value still comes back', () => {
    const spy = vi.spyOn(Map.prototype, 'get').mockImplementation(() => { throw new Error('tally broke'); });
    let header: unknown; let raw: unknown; let parsed: unknown;
    try {
      header = readRenamedHeader({ headers: { 'x-hadron-session': 'a' } }, 'session');
      raw = readRenamedCookie({ headers: { cookie: 'hadron_token=b' } }, 'amalit_token');
      parsed = readRenamedParsedCookie({ cookies: { hadron_token: 'c' } }, 'amalit_token');
    } finally { spy.mockRestore(); }
    expect([header, raw, parsed]).toEqual(['a', 'b', 'c']);
  });

  it('reads of the same name add up, and the take starts a new tally', () => {
    for (let i = 0; i < 3; i++) readRenamedHeader({ headers: { 'x-hadron-session': 'a' } }, 'session');
    readRenamedHeader({ headers: { 'x-hadron-client-id': 'a' } }, 'client-id');
    expect(counts()).toEqual({ 'header:x-hadron-session': 3, 'header:x-hadron-client-id': 1 });
    expect(counts()).toEqual({});
  });

  it('a name outside the closed lists adds no label, however it is spelled in the request', () => {
    readRenamedCookie({ headers: { cookie: 'hadron_not_a_cookie=1; hadron_x=2' } }, 'amalit_not_a_cookie' as RenamedCookie);
    readRenamedParsedCookie({ cookies: { hadron_not_a_cookie: '1' } }, 'amalit_made_up' as RenamedCookie);
    readRenamedHeader({ headers: { 'x-hadron-made-up': '1', 'x-hadron-anything': '2' } }, 'made-up' as never);
    expect(counts()).toEqual({});
  });

  it('the tally is bounded by the closed lists: reads of every former name make one entry each', () => {
    for (const h of RENAMED_HEADERS) readRenamedHeader({ headers: { [`x-hadron-${h}`]: '1' } }, h);
    for (const c of RENAMED_COOKIES) readRenamedParsedCookie({ cookies: { [c.replace('amalit', 'hadron')]: '1' } }, c);
    expect(takeFormerNameUse()).toHaveLength(RENAMED_HEADERS.length + RENAMED_COOKIES.length);
  });
});

describe('#7679 the line', () => {
  it('one line per name, with the surface, name and count, and none of the value; none for a quiet interval; the first line says so', () => {
    const lines = capture();
    const line = startFormerNameLine({ intervalMs: 3_600_000 });
    for (let i = 0; i < 2; i++) readRenamedHeader({ headers: { 'x-hadron-session': SECRET } }, 'session');
    readRenamedCookie({ headers: { cookie: `hadron_token=${SECRET}` } }, 'amalit_token');
    line.flush();
    expect(lines.map((l) => ({ event: l.event, surface: l.surface, name: l.name, count: l.count, first: l.first_interval })).sort((a, b) => String(a.name).localeCompare(String(b.name)))).toEqual([
      { event: 'former_name.use', surface: 'cookie', name: 'hadron_token', count: 1, first: true },
      { event: 'former_name.use', surface: 'header', name: 'x-hadron-session', count: 2, first: true },
    ]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    lines.length = 0;
    line.flush();
    expect(lines).toEqual([]);
    readRenamedHeader({ headers: { 'x-hadron-session': SECRET } }, 'session');
    line.flush();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1, first_interval: false });
  });

  it('the fields are a closed list: the event, surface, name, count, interval and first_interval', () => {
    expect(Object.keys(formerNameFields({ surface: 'header', name: 'x-hadron-session', count: 1 }, 60_000.4, false)).sort())
      .toEqual(['count', 'event', 'first_interval', 'interval_ms', 'name', 'surface']);
  });

  it('a logger that throws loses the lines only, and the next interval counts again', () => {
    const sink = { threw: 0 };
    undo.push(redirectLogOutput(() => { sink.threw++; throw new Error('stdout gone'); }, 'info'));
    const line = startFormerNameLine({ intervalMs: 3_600_000 });
    readRenamedHeader({ headers: { 'x-hadron-session': '1' } }, 'session');
    expect(() => line.flush()).not.toThrow();
    expect(sink.threw).toBeGreaterThan(0);
    readRenamedHeader({ headers: { 'x-hadron-session': '1' } }, 'session');
    expect(counts()).toEqual({ 'header:x-hadron-session': 1 });
  });

  it('a quiet first interval does not spend first_interval: the first line written carries it', () => {
    const lines = capture();
    const line = startFormerNameLine({ intervalMs: 3_600_000 });
    line.flush();
    expect(lines).toEqual([]);
    readRenamedHeader({ headers: { 'x-hadron-session': '1' } }, 'session');
    line.flush();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ first_interval: true });
  });

  it('a logger that throws on one entry loses that line only: the others are still written', () => {
    const written: string[] = [];
    let n = 0;
    undo.push(redirectLogOutput((l) => { n++; if (n === 1) throw new Error('stdout gone'); written.push(String(JSON.parse(l).name)); }, 'info'));
    const line = startFormerNameLine({ intervalMs: 3_600_000 });
    readRenamedHeader({ headers: { 'x-hadron-session': '1' } }, 'session');
    readRenamedHeader({ headers: { 'x-hadron-client-id': '1' } }, 'client-id');
    readRenamedCookie({ headers: { cookie: 'hadron_token=1' } }, 'amalit_token');
    line.flush();
    expect(n).toBe(3);
    expect(written).toHaveLength(2);
  });

  it('stopping writes the pending count first, ends the timer, and the timer does not keep the process alive', () => {
    const lines = capture();
    const timers: Array<{ hasRef(): boolean }> = [];
    const real = globalThis.setInterval;
    globalThis.setInterval = ((...a: Parameters<typeof setInterval>) => { const t = real(...a); timers.push(t as never); return t; }) as typeof setInterval;
    try { startFormerNameLine({ intervalMs: 3_600_000 }); } finally { globalThis.setInterval = real; }
    expect(timers).toHaveLength(1);
    expect(timers[0].hasRef()).toBe(false);
    readRenamedHeader({ headers: { 'x-hadron-session': '1' } }, 'session');
    stopFormerNameLine();
    expect(lines.map((l) => l.count)).toEqual([1]);
  });

  it('the server stops the line at the end of the shutdown, after the drain window', () => {
    const serve = readFileSync('src/composition/lib/serve.ts', 'utf8');
    // After the requests drained (its reads are in the last line), before the spans are exported.
    // indexOf is -1 for an anchor that moved, which would make both comparisons below hold or fail by accident: each anchor must be found, and the stop exactly once (amalit-server#10082).
    const stop = serve.indexOf('stopFormerNameLine();');
    const drained = serve.lastIndexOf('requestsDrained');
    const sink = serve.indexOf('await shutdownSpanSink()');
    expect(stop, 'the stop call is in serve.ts').toBeGreaterThanOrEqual(0);
    expect(drained, 'requestsDrained is in serve.ts').toBeGreaterThanOrEqual(0);
    expect(sink, 'the span sink shutdown is in serve.ts').toBeGreaterThanOrEqual(0);
    expect(serve.indexOf('stopFormerNameLine();', stop + 1), 'the stop call occurs once').toBe(-1);
    expect(stop).toBeGreaterThan(drained);
    expect(stop).toBeLessThan(sink);
  });

  it('a second start hands back the running line', () => {
    const a = startFormerNameLine({ intervalMs: 3_600_000 });
    expect(startFormerNameLine({ intervalMs: 5 })).toBe(a);
  });
});

describe('#7679 the closed cookie list is the server\'s own', () => {
  it('every cookie constant the server declares is in the list, so none is silently uncounted', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
      .map((f) => join('src', f).split('\\').join('/')).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/\/(test|generated)\//.test(f));
    const declared = new Set<string>();
    for (const f of files) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\b[A-Z_]*COOKIE[A-Z_]*(?:: RenamedCookie)? ?= ?'((?:amalit_[a-z_]+)|_amalit_csrf)'/g)) declared.add(m[1]);
    }
    expect(declared.size).toBeGreaterThan(10);
    expect([...declared].filter((c) => !(RENAMED_COOKIES as readonly string[]).includes(c))).toEqual([]);
    expect((RENAMED_COOKIES as readonly string[]).filter((c) => !declared.has(c))).toEqual([]);
  });
});

describe('#7679 the count sits at the one helper, not at its callers', () => {
  // A mutant that moves the count to each call site would miss a reader. So: every read of a renamed name in the server goes through
  // the helper's three readers (renamedRequestNames4534.test.ts walks the source for a direct read), and the counter is called from
  // those three and nowhere else.
  it('countFormerUse is called only inside the helper file, once per reader', () => {
    const walk = (root: string): string[] => readdirSync(root, { recursive: true, encoding: 'utf8' })
      .map((f) => join(root, f).split('\\').join('/')).filter((f) => f.endsWith('.ts') && !f.includes('node_modules/') && !f.endsWith('.test.ts'));
    const users = walk('src').filter((f) => readFileSync(f, 'utf8').includes('countFormerUse'));
    expect(users).toEqual(['src/shared/lib/renamedRequestNames.ts']);
    const text = readFileSync('src/shared/lib/renamedRequestNames.ts', 'utf8');
    expect(text.match(/countFormerUse\('/g)).toHaveLength(3);
  });
});
