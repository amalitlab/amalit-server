/**
 * hadron-server#6896 (slice 32; Q1 as Braxton answered it, issue comment 7889626765): `core` fills its own slots from
 * its `fill.ts`, which its manifest re-exports and `hooks.ts` lists in `moduleFills`.
 *
 * - The list and the manifests stay in step: every manifest with a `fill` is in `moduleFills` under its name, with
 *   that same function, and nothing else is.
 * - Condition 1: the module fills change no register's providers or their order. Read from emptied registers, not
 *   the live ones: the test setup fills first, and a name provided again keeps its place
 *   (`hrn:node:hadronmemory.com:hadron-server:findings:test-setup-fixes-the-order-of-several-fillers`). No copy of
 *   main's providers is kept here (QA, #7501): a slot added on main would make it stale. Instead three properties:
 *   a module fill provides only one-provider slots (so the order of `moduleFills` cannot order any several-provider
 *   slot); `fillRegisters()` gives exactly what the composition's per-register functions give without the module
 *   fills; and a second fill changes nothing.
 * - Condition 2: `provideAuthNeeds()` and `provideDbClientNeeds()` still fill their whole register, for the tests that
 *   empty one and call them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  fillRegisters, moduleFills, provideAnalyticsNeeds, provideAuthNeeds, provideCoreNeeds, provideDbClientNeeds,
  providePlatformNeeds, provideProjNeeds,
} from '../hooks.js';
import { moduleManifests } from '../modules.js';
import { authNeeds } from '../../modules/auth/needs.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformNeeds } from '../../modules/platform/needs.js';
import { analyticsNeeds } from '../../modules/analytics/needs.js';
import { projNeeds } from '../../modules/proj/needs.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';

const REGISTERS = [authNeeds, coreNeeds, platformNeeds, analyticsNeeds, projNeeds, dbClientNeeds];

let restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.reverse()) restore();
  restores = [];
});
const emptied = (...registers: typeof REGISTERS) => { restores.push(...registers.map((r) => r.clearForTests())); };
const snapshot = () => Object.fromEntries(REGISTERS.map((r) => [r.module, r.providers()]));

/** Whether `slot` of `register` is a one-provider slot: `each` refuses it (`shared/lib/needs.ts`). */
function oneProvider(register: (typeof REGISTERS)[number], slot: string): boolean {
  try {
    (register.each as (s: string) => unknown)(slot);
    return false;
  } catch (error) {
    if (/has one provider/.test(String(error))) return true;
    throw error;
  }
}

describe('#6896 moduleFills and the manifests', () => {
  it('lists exactly the manifests that fill, each with its own fill', () => {
    const filling = Object.entries(moduleManifests).filter(([, m]) => 'fill' in m && typeof m.fill === 'function');
    expect(Object.keys(moduleFills).sort()).toEqual(filling.map(([name]) => name).sort());
    for (const [name, m] of filling) expect(moduleFills[name]).toBe((m as { fill: () => void }).fill);
  });
});

describe('#6896 the module fills keep every register\'s providers and their order', () => {
  it('a module fill provides only one-provider slots, under its own name', () => {
    for (const [name, fill] of Object.entries(moduleFills)) {
      emptied(...REGISTERS);
      fill();
      const filled = REGISTERS.flatMap((r) =>
        Object.entries(r.providers()).filter(([, p]) => p.length > 0).map(([slot, p]) => ({ r, slot, p })));
      expect(filled.length).toBeGreaterThan(0);
      for (const { r, slot, p } of filled) {
        expect(p, `${r.module}.${slot}`).toEqual([name]);
        expect(oneProvider(r, slot), `${r.module}.${slot} must be a one-provider slot`).toBe(true);
      }
      for (const restore of restores.splice(0).reverse()) restore();
    }
  });

  it('fed fills exactly the eleven registry slots of auth (amalit-server#8921, #8923, #8925)', () => {
    emptied(...REGISTERS);
    moduleFills.fed();
    const ofFed = REGISTERS.flatMap((r) =>
      Object.entries(r.providers()).filter(([, p]) => p.includes('fed')).map(([slot]) => `${r.module}.${slot}`));
    expect(ofFed.sort()).toEqual([
      'auth.accountLinkedServers', 'auth.confirmRootInTx', 'auth.erasePersonRegistryRows', 'auth.registryFeedSilent',
      'auth.registryMode', 'auth.registryRowsWithoutSettings', 'auth.registrySourceUnlinked', 'auth.releaseRoot', 'auth.reportRoot', 'auth.reserveRoot', 'auth.rootHolderServer',
    ]);
  });

  it('core fills exactly its three slots', () => {
    emptied(...REGISTERS);
    moduleFills.core();
    const ofCore = REGISTERS.flatMap((r) =>
      Object.entries(r.providers()).filter(([, p]) => p.includes('core')).map(([slot]) => `${r.module}.${slot}`));
    expect(ofCore.sort()).toEqual(['auth.beforePersonMemoriesErased', 'auth.organizationsOnceNamed', 'shared/db.authoredNodeFields']);
  });

  it('fillRegisters() gives from empty exactly what the per-register functions give alone', () => {
    emptied(...REGISTERS);
    provideAuthNeeds(); provideCoreNeeds(); providePlatformNeeds(); provideAnalyticsNeeds(); provideProjNeeds(); provideDbClientNeeds();
    const withoutModuleFills = snapshot();
    for (const restore of restores.splice(0).reverse()) restore();

    emptied(...REGISTERS);
    fillRegisters();
    expect(snapshot()).toEqual(withoutModuleFills);
    // Key order too: `toEqual` ignores it, and a register lists its slots in declaration order.
    expect(JSON.stringify(snapshot())).toBe(JSON.stringify(withoutModuleFills));
  });

  it('a second fill changes no provider and no place (a name provided again keeps its place)', () => {
    emptied(...REGISTERS);
    fillRegisters();
    const once = JSON.stringify(snapshot());
    fillRegisters();
    expect(JSON.stringify(snapshot())).toBe(once);
  });
});

describe('#6896 provide<Register>Needs() still fill their whole register (condition 2)', () => {
  const whole = (register: (typeof REGISTERS)[number]) => {
    emptied(...REGISTERS);
    fillRegisters();
    const all = register.providers();
    for (const restore of restores.splice(0).reverse()) restore();
    return all;
  };

  it('provideAuthNeeds() alone fills the whole auth register, core\'s slots included', () => {
    const expected = whole(authNeeds);
    emptied(authNeeds);
    provideAuthNeeds();
    expect(authNeeds.providers()).toEqual(expected);
    expect(authNeeds.providers().organizationsOnceNamed).toEqual(['core']);
    expect(authNeeds.unfilled()).toEqual([]);
  });

  it('provideDbClientNeeds() alone fills the whole database client register, core\'s slot included', () => {
    const expected = whole(dbClientNeeds);
    emptied(dbClientNeeds);
    provideDbClientNeeds();
    expect(dbClientNeeds.providers()).toEqual(expected);
    expect(dbClientNeeds.providers().authoredNodeFields).toEqual(['core']);
    expect(dbClientNeeds.unfilled()).toEqual([]);
  });
});
