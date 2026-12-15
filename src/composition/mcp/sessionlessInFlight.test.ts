/** #5842 — the settings, the principal key and the per-process scope of the sessionless in-flight bounds. */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

const NAMES = ['MCP_MAX_INFLIGHT_PER_PROCESS', 'MCP_MAX_INFLIGHT_PER_PRINCIPAL'] as const;
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of NAMES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** A fresh copy of the module: its own counters and its own warn-once memory, as another process would have. */
async function fresh() {
  vi.resetModules();
  return import('./sessionlessInFlight.js');
}

const response = () => new EventEmitter() as EventEmitter & { destroyed?: boolean; writableEnded?: boolean };

describe('#5842 the two settings', () => {
  const cases = [
    { name: 'MCP_MAX_INFLIGHT_PER_PROCESS', read: 'maxInFlightPerProcess', fallback: 200 },
    { name: 'MCP_MAX_INFLIGHT_PER_PRINCIPAL', read: 'maxInFlightPerPrincipal', fallback: 50 },
  ] as const;

  for (const { name, read, fallback } of cases) {
    it(`${name}: defaults to ${fallback} silently when unset, and takes 1 to 100000`, async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const mod = await fresh();
      delete process.env[name];
      expect(mod[read]()).toBe(fallback);
      for (const value of ['1', '7', '100000']) {
        process.env[name] = value;
        expect(mod[read](), value).toBe(Number(value));
      }
      expect(warn).not.toHaveBeenCalled();
    });

    for (const [label, value] of [
      ['empty', ''], ['zero', '0'], ['negative', '-3'], ['signed', '+3'], ['fractional', '2.5'], ['exponent', '1e3'],
      ['hex', '0x10'], ['padded', ' 5 '], ['above the range', '100001'], ['junk', 'sk-secret-value'],
    ]) {
      it(`${name}: ${label} falls back to ${fallback} with one warn line that does not carry the value`, async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const mod = await fresh();
        process.env[name] = value;
        expect(mod[read]()).toBe(fallback);
        expect(mod[read]()).toBe(fallback);
        expect(warn).toHaveBeenCalledTimes(1);
        const line = warn.mock.calls[0].map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' ');
        expect(line).toContain('mcp_inflight_bound_env_invalid');
        expect(line).toContain(name);
        // The payload is exactly the variable's name and the default applied.
        expect(line).toContain(JSON.stringify({ variable: name, fallback }).slice(1, -1));
        if (value.trim().length > 1 && !String(fallback).includes(value)) expect(line).not.toContain(value);
      });
    }
  }
});

describe('#5842 the principal key mirrors sameMcpPrincipal', () => {
  it('takes the user, then the App key, then the App, then the client id, and shares one bucket otherwise', async () => {
    const { inFlightPrincipalKey } = await fresh();
    const key = (auth: Partial<AuthContext>) => inFlightPrincipalKey(auth as AuthContext);
    expect(key({ userId: 'u1', appKeyId: 'k1', appId: 'a1', clientId: 'c1' })).toBe('user:u1');
    expect(key({ appKeyId: 'k1', appId: 'a1' })).toBe('appkey:k1');
    expect(key({ appId: 'a1' })).toBe('app:a1');
    expect(key({ clientId: 'c1' })).toBe('client:c1');
    expect(key({})).toBe('anon');
    expect(key({})).toBe(key({}));
  });
});

describe('#5842 counted per process (QBJ A)', () => {
  it('a second process has its own counters, so each admits up to the bound', async () => {
    process.env.MCP_MAX_INFLIGHT_PER_PROCESS = '1';
    process.env.MCP_MAX_INFLIGHT_PER_PRINCIPAL = '1';
    const one = await fresh();
    const two = await fresh();
    for (const mod of [one, two]) {
      const slot = mod.admitInFlight(response());
      expect(slot).not.toBeNull();
      expect(slot!.claimPrincipal('user:u1')).toBe(true);
      expect(mod.admitInFlight(response())).toBeNull();
    }
  });

  it('releases each slot once, however many end signals the response gives', async () => {
    const mod = await fresh();
    const res = response();
    mod.admitInFlight(res)!.claimPrincipal('user:u1');
    const other = mod.admitInFlight(response())!;
    other.claimPrincipal('user:u1');
    expect(mod.inFlightStateForTests()).toEqual({ process: 2, principals: { 'user:u1': 2 } });
    res.emit('finish');
    res.emit('close');
    res.destroyed = true;
    expect(mod.inFlightStateForTests()).toEqual({ process: 1, principals: { 'user:u1': 1 } });
  });

  it('releases a response that had already ended when its slot was taken, once the handler is done', async () => {
    const mod = await fresh();
    const res = response();
    res.destroyed = true;
    const slot = mod.admitInFlight(res)!;
    slot.claimPrincipal('user:u1');
    slot.releaseIfEnded();
    expect(mod.inFlightStateForTests()).toEqual({ process: 0, principals: {} });
  });

  it('keeps a still-open response counted when its handler returns', async () => {
    const mod = await fresh();
    const slot = mod.admitInFlight(response())!;
    slot.releaseIfEnded();
    expect(mod.inFlightStateForTests().process).toBe(1);
  });
});
