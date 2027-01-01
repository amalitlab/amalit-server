/**
 * hadron-server#8229, amalit-server#9653 (cor:urn:030:01): a former organization root (`us.amalit.ai`, which released
 * command-line clients send) is read as the root it stands for (`hadronmemory.com`), by one rule, wherever a client hands
 * the server a URN; and the text matcher written for the deleted move script shares that rule. Each URN kind and the bare forms resolve the
 * former root to the root, near-misses are never mapped, and the server never writes the former root. The roots come
 * from the map, never spelled here.
 */
import { describe, expect, it } from 'vitest';
import {
  assertFullyQualifiedUrn, normalizeUrnForLookup, readingCurrentForm, parseDisplayUrn, parseNodeRevUrnV2, parseSecretUrnV2, parseUrn,
  parseUrnInput, parseUrnV2, splitEdgeUrn, splitNodeUrn,
} from '../lib/urn.js';
import {
  FORMER_ORG_ROOTS, inCurrentForm, isFormerOrgRoot, mentionsFormerRoot, rewriteFormerRootsInText,
} from '../lib/urnScheme.js';

const OLD = [...FORMER_ORG_ROOTS.keys()][0]!;
const NEW = FORMER_ORG_ROOTS.get(OLD)!;

describe('#8229 the root rule on input (inCurrentForm)', () => {
  it.each([
    [`hrn:node:${OLD}:dev:preflight`, `hrn:node:${NEW}:dev:preflight`],
    [`ama:mem:${OLD}:dev`, `ama:mem:${NEW}:dev`],
    [`urn:org:${OLD}`, `urn:org:${NEW}`],
    [`hrn:${OLD}:dev`, `hrn:${NEW}:dev`],
    [`${OLD}:dev`, `${NEW}:dev`],
    [`${OLD}::dev`, `${NEW}::dev`],
    [OLD, NEW],
    [`${OLD.toUpperCase()}:dev`, `${NEW}:dev`],
    [`HRN:NODE:${OLD}:dev:x`, `HRN:NODE:${NEW}:dev:x`],
    [`hrn:node:${OLD}:dev:x#data`, `hrn:node:${NEW}:dev:x#data`],
    [`hrn:org:${OLD}#frag`, `hrn:org:${NEW}#frag`],
    [`hrn:agent:org-a::app-x::${OLD}:coder`, `hrn:agent:org-a::app-x::${NEW}:coder`],
    [`urn:agent:org-a::app:app-x::agent:${OLD}:coder`, `urn:agent:org-a::app:app-x::agent:${NEW}:coder`],
    [`hrn:memory:${OLD}::${OLD}:coder::system`, `hrn:memory:${NEW}::${NEW}:coder::system`],
  ])('%s is read as %s', (input, expected) => {
    expect(inCurrentForm(input)).toBe(expected);
  });

  it.each([
    `${OLD}rline`, `x.${OLD}`, `${OLD}.x`, `api-${OLD}:dev`, `hrn:node:org-a:${OLD}`, `hrn:node:org-a:dev:${OLD}`,
    `a@${OLD}`, `https://${OLD}/app`, `hrn:org:${OLD}x`, `${NEW}:dev`, 'org-a:dev', '',
    // #8290 item 9: `org-a` is not a URN type, so this is no URN under the root.
    `hrn:org-a:${OLD}`, `hrn:org-a:${OLD}:dev`,
  ])('a near-miss or another root is left alone: %s', (input) => {
    expect(inCurrentForm(input)).toBe(input);
  });

  // #8290 item 16: the shape, not only the one value: each former root and the root it is read as are lower case, the
  // current root is the one read, and no root is both.
  it('the root map is lower case, maps to the current root, and never maps a root to itself', () => {
    expect(FORMER_ORG_ROOTS.size).toBeGreaterThan(0);
    for (const [from, to] of FORMER_ORG_ROOTS) {
      expect(from).toBe(from.toLowerCase());
      expect(to).toBe(to.toLowerCase());
      expect(to).toBe(NEW);
      expect(FORMER_ORG_ROOTS.has(to)).toBe(false);
    }
  });

  it('the former root is reserved, the current one is not', () => {
    expect(isFormerOrgRoot(OLD)).toBe(true);
    expect(isFormerOrgRoot(OLD.toUpperCase())).toBe(true);
    expect(isFormerOrgRoot(NEW)).toBe(false);
  });
});

describe('#8229 every parse wrapper in urn.ts applies the rule', () => {
  it('the structured parsers return the current root', () => {
    expect(parseUrn(`hrn:node:${OLD}:dev:preflight`).pathSegments[0]).toBe(NEW);
    expect(parseUrnV2(`hrn:node:${OLD}:dev:preflight`)).toMatchObject({ root: NEW });
    expect(parseUrnV2(`hrn:org:${OLD}`)).toMatchObject({ root: NEW });
    expect(JSON.stringify(parseUrnInput(`hrn:mem:${OLD}:dev`))).not.toContain(OLD);
    expect(JSON.stringify(parseDisplayUrn(`hrn:node:${OLD}:dev:preflight`))).not.toContain(OLD);
    expect(splitNodeUrn(`hrn:node:${OLD}:dev:preflight`).memoryUrn).not.toContain(OLD);
    expect(JSON.stringify(splitEdgeUrn(`hrn:edge:${OLD}:dev:a:rel:b`))).not.toContain(OLD);
    expect(JSON.stringify(parseSecretUrnV2(`hrn:secret:${OLD}:k`))).not.toContain(OLD);
    expect(JSON.stringify(parseNodeRevUrnV2(`hrn:noderev:${OLD}:dev:x:3`))).not.toContain(OLD);
  });

  it('the lookup normalizer is left alone: it also reads stored values, and a client ref reaches it through parseUrnInput', () => {
    expect(normalizeUrnForLookup(`${OLD}:dev`)).toContain(OLD);
    expect(normalizeUrnForLookup(parseUrnInput(`${OLD}:dev`).value)).toBe(normalizeUrnForLookup(`${NEW}:dev`));
    expect(normalizeUrnForLookup(parseUrnInput(`hrn:mem:${OLD}::dev`).value)).toBe(normalizeUrnForLookup(`${NEW}:dev`));
  });

  it('an old-root URN parses exactly as its new-root twin, for every kind', () => {
    const parsed: string[] = [];
    for (const tail of ['org:R', 'mem:R:dev', 'node:R:dev:preflight', 'agent:R:a', 'app:R:a', 'worker:R:a:w', 'apprun:R:a:01a2', 'grant:R:a:01a2']) {
      const [kind, ...rest] = tail.split(':');
      const old = `hrn:${kind}:${rest.join(':').replace('R', OLD)}`;
      const now = `hrn:${kind}:${rest.join(':').replace('R', NEW)}`;
      let parsedNow: unknown;
      try {
        parsedNow = parseUrnV2(now);
      } catch (err) {
        expect(() => parseUrnV2(old)).toThrow((err as Error).constructor as never);
        continue;
      }
      expect(parseUrnV2(old)).toEqual(parsedNow);
      parsed.push(kind!);
    }
    // #8290 item 8: not vacuous. These kinds parse; a refusal of every kind would pass the loop above alone.
    expect(parsed).toEqual(expect.arrayContaining(['org', 'mem', 'node', 'agent', 'app']));
  });

  // #8290 item 3: a result is only ever the mapped input's; on its refusal the original's error is raised.
  it('the fallback raises the original error and never returns the original result', () => {
    const refuseMapped = readingCurrentForm((input: string) => {
      if (input.includes(NEW)) throw new Error(`mapped ${input}`);
      return `parsed ${input}`;
    });
    expect(() => refuseMapped(`${OLD}:dev`)).toThrow(`mapped ${NEW}:dev`);
    const refuseBoth = readingCurrentForm((input: string): string => {
      throw new Error(`refused ${input}`);
    });
    expect(() => refuseBoth(`${OLD}:dev`)).toThrow(`refused ${OLD}:dev`);
    expect(readingCurrentForm((input: string) => input)(`${OLD}:dev`)).toBe(`${NEW}:dev`);
  });

  it('a refusal echoes the URN as the client sent it', () => {
    expect(() => parseUrnV2(`hrn:bogus:${OLD}:x`)).toThrow(OLD);
    expect(() => assertFullyQualifiedUrn(`${OLD}`, 'memory')).toThrow(OLD);
  });
});

describe('#8229 the text matcher (rewriteFormerRootsInText)', () => {
  it('rewrites URNs in any scheme, a portal link URN and the listed bare form, and counts them', () => {
    const text = [
      `see hrn:org:${OLD}. and https://${OLD}/app/u/hrn:node:${OLD}:dev:preflight,`,
      `"ama:mem:${OLD}:dev" (urn:node:${OLD}:dev:x#data) ${OLD}:dev ${OLD}::dev`,
    ].join('\n');
    const out = rewriteFormerRootsInText(text, new Set(['dev']));
    expect(out.text).toBe([
      `see hrn:org:${NEW}. and https://${OLD}/app/u/hrn:node:${NEW}:dev:preflight,`,
      `"ama:mem:${NEW}:dev" (urn:node:${NEW}:dev:x#data) ${NEW}:dev ${NEW}::dev`,
    ].join('\n'));
    expect(out.count).toBe(6);
  });

  it.each([
    `mail a@${OLD} now`, `mail a@${OLD}:dev`, `hrn:org:${OLD}rline`, `hrn:org:x.${OLD}`, `hrn:org:${OLD}.x`, `x.${OLD}:dev`,
    `${OLD}:other`, `https://${OLD}:443/x`, `a::${OLD}::b`, `hrn:node:org-a:${OLD}`, `hrn:node:org-a:dev:${OLD}`, `${OLD}:dev`,
    `hrn:org-a:${OLD}`, `see hrn:org-a:${OLD}:dev`,
  ])('leaves a near-miss alone: %s', (text) => {
    const bare = text === `${OLD}:dev` ? new Set<string>() : new Set(['dev']);
    expect(rewriteFormerRootsInText(text, bare)).toEqual({ text, count: 0 });
  });

  it('agrees with the parser rule on a whole URN, and both give the written answer', () => {
    for (const [urn, want] of [
      [`hrn:node:${OLD}:dev:x`, `hrn:node:${NEW}:dev:x`], [`ama:org:${OLD}`, `ama:org:${NEW}`], [`urn:mem:${OLD}::dev`, `urn:mem:${NEW}::dev`],
      [`hrn:agent:org-a::app-x::${OLD}:coder`, `hrn:agent:org-a::app-x::${NEW}:coder`],
    ] as const) {
      expect(rewriteFormerRootsInText(urn).text).toBe(want);
      expect(inCurrentForm(urn)).toBe(want);
    }
  });

  it('a rerun rewrites nothing, and residue is still seen', () => {
    const once = rewriteFormerRootsInText(`hrn:node:${OLD}:dev:x`).text;
    expect(rewriteFormerRootsInText(once)).toEqual({ text: once, count: 0 });
    expect(mentionsFormerRoot(once)).toBe(false);
    expect(mentionsFormerRoot(`mail a@${OLD}`)).toBe(true);
  });
});
