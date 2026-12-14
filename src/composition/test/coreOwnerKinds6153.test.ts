/**
 * #6153: `core`'s answer slot `ownerKinds` (`src/modules/core/needs.ts`, "What can own a scope or a template"): who fills
 * it, what the start check refuses, and how a kind registered through its module's light list loads its body.
 *
 * Holds what the slot's contract states: `platform` fills it with the App (a scope's owner, a template's owner, the
 * context) and then the Agent (a scope's owner), each claiming its own word and column, and neither a word `core` answers
 * itself; the test setup fills it with the same list the composition does; a word or a column claimed twice, a word of
 * `core`'s, or a context part on another column, is refused by name at the read and at the composition's start;
 * registering the list and the start check load no body, a member's call loads it; a failed load, a load of another
 * kind's body, or a part the body lacks is the call's rejection; and a process that never loaded the composition is
 * refused at the read. What the doors answer through the slot is pinned by `ownerKindPins6153.test.ts`, and what they
 * answer with the slot empty by `ownerKindsMemoryOnly6153.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NeedsNotComposedError, uncomposeNeedsForTests } from '../../shared/lib/needs.js';
import { coreNeeds, CONTEXT_COLUMN, OWNER_COLUMNS, type OwnerKind } from '../../modules/core/needs.js';
import {
  CORE_OWNER_WORDS,
  OwnerKindTakenError,
  contextOwnerKind,
  ownerKindLoadedOnCall,
  ownerKindsByWord,
  scopeOwnerKinds,
  templateOwnerKinds,
} from '../../modules/core/lib/ownerKinds.js';
import { platformOwnerKinds } from '../../modules/platform/lib/ownerKinds.js';
import { appOwnerKind } from '../../modules/platform/lib/ownerKinds/appOwner.js';
import { agentOwnerKind } from '../../modules/platform/lib/ownerKinds/agentOwner.js';
import { provideCoreNeeds } from '../hooks.js';

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

const parts = (k: OwnerKind) => [k.word, k.column, !!k.scope, !!k.template, !!k.context];
const kind = (word: string, column: OwnerKind['column'], extra: Partial<OwnerKind> = {}): OwnerKind => ({
  word, column, resolve: async () => ({ id: 'x' }), urnOf: async () => null, ...extra,
});

describe('who fills it', () => {
  it('platform alone: the App (scope, template, context) on appId, then the Agent (scope) on agentId; no word of core', () => {
    expect(coreNeeds.providers().ownerKinds).toEqual(['platform']);
    expect(platformOwnerKinds.map(parts)).toEqual([['APP', 'appId', true, true, true], ['AGENT', 'agentId', true, false, false]]);
    expect([...ownerKindsByWord().keys()]).toEqual(['APP', 'AGENT']);
    expect(scopeOwnerKinds().map((k) => k.word)).toEqual(['APP', 'AGENT']);
    expect(templateOwnerKinds().map((k) => k.word)).toEqual(['APP']);
    expect(contextOwnerKind()?.word).toBe('APP');
    expect([...ownerKindsByWord().keys()].filter((w) => CORE_OWNER_WORDS.includes(w))).toEqual([]);
    expect([...OWNER_COLUMNS]).toEqual(['appId', 'agentId']);
    expect(CONTEXT_COLUMN).toBe('appId');
  });

  it("the test setup fills it with platform's own list, as the composition does", () => {
    const [platform] = coreNeeds.each('ownerKinds');
    expect(platform!()).toBe(platformOwnerKinds);
  });

  it('the composition fills it again after it was emptied, and checks the claims at its start', () => {
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().ownerKinds).toEqual([]);
    expect([...ownerKindsByWord().keys()]).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().ownerKinds).toEqual(['platform']);
    expect(coreNeeds.each('ownerKinds')[0]!()).toBe(platformOwnerKinds);
    const hooks = readFileSync('src/composition/hooks.ts', 'utf8');
    const composed = hooks.indexOf('\nmarkNeedsComposed();');
    const checked = hooks.indexOf('\nownerKindsByWord();');
    expect(composed).toBeGreaterThan(0);
    expect(checked).toBeGreaterThan(composed);
  });

  it("the light list states each body's word, column and parts, and imports nothing at load but core's helper and types", () => {
    expect([appOwnerKind, agentOwnerKind].map(parts)).toEqual(platformOwnerKinds.map(parts));
    const source = readFileSync('src/modules/platform/lib/ownerKinds.ts', 'utf8');
    const loaded = [...source.matchAll(/^import\s+(?!type\s)[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
    expect(loaded).toEqual(['../../core/lib/ownerKinds.js']);
    expect([...source.matchAll(/import\('([^']+)'\)/g)].map((m) => m[1])).toEqual(['./ownerKinds/appOwner.js', './ownerKinds/agentOwner.js']);
  });
});

describe('a word and a column are claimed once', () => {
  it('a second module that claims a word platform holds is refused by name at the read and at the start check', () => {
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    coreNeeds.provide('ownerKinds', 'another', () => [kind('APP', 'agentId')]);
    const refusal = (() => { try { scopeOwnerKinds(); } catch (e) { return e; } })();
    expect(refusal).toBeInstanceOf(OwnerKindTakenError);
    expect(refusal).toMatchObject({ claimed: 'word "APP"', message: expect.stringContaining('"platform"') });
    expect((refusal as Error).message).toContain('"another" is refused');
    expect(() => ownerKindsByWord()).toThrow(OwnerKindTakenError);
  });

  it('a column claimed twice is refused, so is one list naming a word twice', () => {
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    coreNeeds.provide('ownerKinds', 'another', () => [kind('ROBOT', 'appId')]);
    expect(() => ownerKindsByWord()).toThrow(expect.objectContaining({ name: 'OwnerKindTakenError', claimed: 'column "appId"' }));
    restore();
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('ownerKinds', 'twice', () => [kind('ROBOT', 'appId'), kind('ROBOT', 'agentId')]);
    expect(() => ownerKindsByWord()).toThrow(expect.objectContaining({ claimed: 'word "ROBOT"' }));
  });

  it("a word core answers itself is refused, and so is a context part on a column that is not the context's", () => {
    restore = coreNeeds.clearForTests();
    for (const word of CORE_OWNER_WORDS) {
      coreNeeds.provide('ownerKinds', `claims-${word}`, () => [kind(word, 'agentId')]);
      expect(() => ownerKindsByWord()).toThrow(expect.objectContaining({ claimed: `word "${word}"`, message: expect.stringContaining('"core"') }));
      restore();
      restore = coreNeeds.clearForTests();
    }
    const context = { of: async () => null, listedMemories: async () => [], organizationOf: async () => null };
    coreNeeds.provide('ownerKinds', 'elsewhere', () => [kind('ROBOT', 'agentId', { context })]);
    expect(() => ownerKindsByWord()).toThrow(expect.objectContaining({ claimed: 'context column "appId"' }));
  });
});

describe('a kind that loads its body on the call', () => {
  const body = kind('ROBOT', 'appId', {
    scope: { ownerForWrite: async () => ({ id: 'r', manages: true }), manages: async () => true, reads: async () => true, readableWhere: async () => null, inOrganizationWhere: async () => ({}) },
  });

  it('registering it and the start check load nothing; a member\'s call loads it and returns its answer', async () => {
    const load = vi.fn(async () => body);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('ownerKinds', 'lazy', () => [ownerKindLoadedOnCall('ROBOT', 'appId', { scope: true }, load)]);
    expect([...ownerKindsByWord().keys()]).toEqual(['ROBOT']);
    expect(load).not.toHaveBeenCalled();
    expect(await scopeOwnerKinds()[0]!.scope!.ownerForWrite({ ctx: {} as never, ref: 'x' })).toEqual({ id: 'r', manages: true });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("a failed load is the call's rejection, unchanged; so is a body of another word or column, and a part the body lacks", async () => {
    const failed = new Error('load failed 6153');
    await expect(ownerKindLoadedOnCall('ROBOT', 'appId', {}, async () => { throw failed; }).urnOf({ db: {} as never, id: 'x', includeRemoved: true })).rejects.toBe(failed);
    await expect(ownerKindLoadedOnCall('OTHER', 'appId', {}, async () => body).resolve({ db: {} as never, ref: 'x' })).rejects.toThrow('loaded the body of "ROBOT"');
    await expect(ownerKindLoadedOnCall('ROBOT', 'agentId', {}, async () => body).resolve({ db: {} as never, ref: 'x' })).rejects.toThrow('loaded the body of "ROBOT"');
    await expect(ownerKindLoadedOnCall('ROBOT', 'appId', { template: true }, async () => body).template!.manages({ ctx: {} as never, id: 'x' })).rejects.toThrow('template part its body does not have');
  });

  it('a part the list does not state is absent, whatever the body has', () => {
    const k = ownerKindLoadedOnCall('ROBOT', 'appId', {}, async () => body);
    expect([k.scope, k.template, k.context]).toEqual([undefined, undefined, undefined]);
  });
});

describe('a process that did not load the composition', () => {
  it("is refused at the read, under the slot's name", () => {
    restore = uncomposeNeedsForTests();
    expect(() => ownerKindsByWord()).toThrow(NeedsNotComposedError);
    expect(() => scopeOwnerKinds()).toThrow(expect.objectContaining({ slot: 'core.ownerKinds' }));
  });
});
