/**
 * #6116 — `nodeBatch(refs:)` names the FIRST bad reference by its zero-based position in the caller's list, whatever its
 * kind (ruling QDG A, Holger 2026-12-13): a malformed or unqualified ref (URN_NOT_QUALIFIED, `extensions.index`) and a
 * wrong-type ref (BAD_USER_INPUT, `extensions.index`) are judged in the caller's ORIGINAL order, before the
 * deduplication, and the whole batch is refused on the first. The caller's reference is never echoed (cor:api:140:01). A
 * federated URN keeps its own typed refusal (#700), unchanged. Builds on #5268, whose wrong-type-first precedence this
 * replaces.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GraphQLError } from 'graphql';
import { formatGraphQLError } from '../formatError.js';
import { UrnNotQualifiedError } from '../../../../../shared/lib/urn.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph, createDbNode } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

let org: { id: string; urn: string };
let graph: { id: string };
let admin: { id: string };

function adminCtx(): Context {
  return { db, roles: ['ADMIN'], userId: admin.id } as Context;
}
const nodeBatch = (args: Record<string, unknown>, ctx: Context = adminCtx()) =>
  (resolvers.Query as any).nodeBatch({}, args, ctx);

/** Canonical node URN for a loc in the shared knowledge memory. */
const nodeUrn = (loc: string) => `bg-org::bgmem::${loc}`;

/** A URN of the WRONG entity type — the shape error this issue names. */
const wrongType = (n: number) => `hrn:mem:bg-org:bgmem-wrong-${n}`;

beforeEach(async () => {
  await cleanDb(db);
  const made = await createDbOrgAndGraph(db, { orgName: 'bg-org', graphName: 'bgmem' });
  org = made.org;
  graph = made.graph;
  admin = await db.user.create({
    data: { githubId: 9941, githubUsername: 'bri-admin', roles: ['ADMIN'] },
  });
  await db.orgMember.create({
    data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
  });
});


const SENTINEL = 'sentinel-6116-ref';

async function refusal(refs: string[]): Promise<GraphQLError> {
  const err: unknown = await nodeBatch({ refs }).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(GraphQLError);
  return err as GraphQLError;
}

describe('nodeBatch — a malformed ref is named by position (#6116)', () => {
  it('the first malformed ref carries code URN_NOT_QUALIFIED and extensions.index in the ORIGINAL list', async () => {
    const a = await createDbNode(db, { loc: 'a', memoryId: graph.id, content: 'A body' });
    const err = await refusal([a.id, a.id, SENTINEL, a.id]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(2);
    expect(err.message).toMatch(/\(the ref at index 2\)$/);
  });

  it('a duplicated malformed ref is named at its FIRST occurrence', async () => {
    const a = await createDbNode(db, { loc: 'a', memoryId: graph.id, content: 'A body' });
    const err = await refusal([a.id, SENTINEL, a.id, SENTINEL]);
    expect(err.extensions.index).toBe(1);
  });

  it('an unqualified-only batch carries a position too', async () => {
    const err = await refusal([SENTINEL]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(0);
  });
});

describe('nodeBatch — mixed malformed and wrong-type: the first in caller order wins (#6116)', () => {
  it('a malformed ref BEFORE a wrong-type ref is the one named', async () => {
    const err = await refusal([SENTINEL, wrongType(1)]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(0);
  });

  it('a wrong-type ref BEFORE a malformed ref is the one named, with its own kind', async () => {
    const err = await refusal([wrongType(1), SENTINEL]);
    expect(err.extensions.code).toBe('BAD_USER_INPUT');
    expect(err.extensions.index).toBe(0);
    expect(err.message).toMatch(/Expected node URN/);
  });

  it('a resolvable ref in front still counts toward the position', async () => {
    await createDbNode(db, { loc: 'a', memoryId: graph.id, content: 'A body' });
    const err = await refusal([nodeUrn('a'), 'relative-loc', wrongType(1)]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(1);
  });
});

describe('nodeBatch — no caller-supplied reference is echoed (#6116, cor:api:140:01)', () => {
  it.each([
    ['malformed', [SENTINEL]],
    ['malformed after good', [nodeUrn('a'), SENTINEL]],
    ['duplicated malformed', [SENTINEL, nodeUrn('a'), SENTINEL]],
    ['mixed malformed first', [SENTINEL, `hrn:mem:${SENTINEL}`]],
    ['mixed wrong-type first', [`hrn:mem:${SENTINEL}`, SENTINEL]],
  ])('%s', async (_name, refs) => {
    const err = await refusal(refs);
    expect(err.message).not.toContain(SENTINEL);
    expect(JSON.stringify(err.extensions)).not.toContain(SENTINEL);
    expect(typeof err.extensions.index).toBe('number');
  });
});

describe('nodeBatch — a federated URN keeps its own typed refusal (#6116, #700)', () => {
  it('is the library\'s own refusal, with no position, alone or in a batch', async () => {
    const FED = 'hrn:node:acme.test:mem:loc@other.example';
    const raw = async (refs: string[]) => nodeBatch({ refs }).then(() => null, (e: unknown) => e) as Promise<any>;
    const alone = await raw([FED]);
    const inBatch = await raw([FED, nodeUrn('a')]);
    // the error boundary (formatError) turns the library's error into FEDERATION_NOT_SUPPORTED, so it must arrive
    // unwrapped: not a GraphQLError of this resolver's making, and nothing positional on it
    for (const err of [alone, inBatch]) {
      expect(err).toBeInstanceOf(UrnNotQualifiedError);
      expect(err.parseCause?.reason).toBe('federation-not-supported');
      expect(err).not.toHaveProperty('extensions.index');
      expect(err.message).not.toContain('(the ref at index');
    }
    expect(inBatch.message).toBe(alone.message);
  });
});

/** Syntactically malformed node-prefixed URNs (not a bare unqualified word): the shared parser refuses each as unqualified. */
const MALFORMED_URNS = ['hrn:node:%%%:x', 'hrn:node:onlyone:x', 'hrn:node::x', 'hrn:node:acme:mem:', 'acme::mem'];

describe('nodeBatch — genuinely malformed node URNs are named by position (#6116)', () => {
  it.each(MALFORMED_URNS)('%s: URN_NOT_QUALIFIED at its index, nothing echoed', async (bad) => {
    const err = await refusal([nodeUrn('a'), bad, nodeUrn('a')]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(1);
    expect(err.message).toMatch(/\(the ref at index 1\)$/);
    expect(err.message).not.toContain(bad);
    expect(JSON.stringify(err.extensions)).not.toContain(bad);
  });

  it.each(MALFORMED_URNS)('%s: mixed with a wrong-type ref, the first in caller order wins, both orders', async (bad) => {
    const first = await refusal([bad, wrongType(1)]);
    expect([first.extensions.code, first.extensions.index]).toEqual(['URN_NOT_QUALIFIED', 0]);
    const second = await refusal([wrongType(1), bad]);
    expect([second.extensions.code, second.extensions.index]).toEqual(['BAD_USER_INPUT', 0]);
  });

  it('through the error formatter the code and the index survive', async () => {
    const err = await refusal([nodeUrn('a'), MALFORMED_URNS[1]]);
    const formatted = formatGraphQLError(
      { message: err.message, extensions: { ...err.extensions }, path: ['nodeBatch'] }, err,
    );
    expect(formatted.extensions?.code).toBe('URN_NOT_QUALIFIED');
    expect(formatted.extensions?.index).toBe(1);
    expect(formatted.message).toMatch(/\(the ref at index 1\)$/);
    expect(JSON.stringify(formatted)).not.toContain(MALFORMED_URNS[1]);
  });
});

describe('nodeBatch — a federated URN in a mixed batch follows caller order (#6116, #700)', () => {
  const FED = 'hrn:node:acme.test:mem:loc@other.example';
  const raw = async (refs: string[]) => nodeBatch({ refs }).then(() => null, (e: unknown) => e) as Promise<any>;

  it('first: the federated refusal, whatever follows', async () => {
    for (const later of [wrongType(1), SENTINEL]) {
      const err = await raw([FED, later]);
      expect(err).toBeInstanceOf(UrnNotQualifiedError);
      expect(err.parseCause?.reason).toBe('federation-not-supported');
    }
  });

  it('after another bad ref: the earlier bad ref is named, with its index', async () => {
    const wt = await refusal([wrongType(1), FED]);
    expect([wt.extensions.code, wt.extensions.index]).toEqual(['BAD_USER_INPUT', 0]);
    const unq = await refusal([SENTINEL, FED]);
    expect([unq.extensions.code, unq.extensions.index]).toEqual(['URN_NOT_QUALIFIED', 0]);
  });

  it('through the error formatter it is FEDERATION_NOT_SUPPORTED with no index', async () => {
    const err = await raw([FED, nodeUrn('a')]);
    const formatted = formatGraphQLError({ message: err.message, extensions: {}, path: ['nodeBatch'] }, err);
    expect(formatted.extensions?.code).toBe('FEDERATION_NOT_SUPPORTED');
    expect(formatted.extensions?.index).toBeUndefined();
  });
});

/** A ref the library accepts as qualified but the read's tolerant node split refuses: an empty loc before a fragment. */
const EMPTY_LOC_FRAGMENT = 'hrn:node:acme:mem:#bad';

describe('nodeBatch — the pre-pass uses the read\'s own tolerant split (#6116)', () => {
  it('an empty loc before a fragment is named at its own index, alone and before or after a wrong-type ref', async () => {
    const alone = await refusal([EMPTY_LOC_FRAGMENT]);
    expect([alone.extensions.code, alone.extensions.index]).toEqual(['URN_NOT_QUALIFIED', 0]);
    const first = await refusal([EMPTY_LOC_FRAGMENT, wrongType(1)]);
    expect([first.extensions.code, first.extensions.index]).toEqual(['URN_NOT_QUALIFIED', 0]);
    const second = await refusal([nodeUrn('a'), wrongType(1), EMPTY_LOC_FRAGMENT]);
    expect([second.extensions.code, second.extensions.index]).toEqual(['BAD_USER_INPUT', 1]);
    expect(first.message).not.toContain('#bad');
  });

  it('a registered fragment and a literal # in a stored loc still read, and a federated ref keeps its order', async () => {
    await createDbNode(db, { loc: 'a', memoryId: graph.id, content: 'A body' });
    await createDbNode(db, { loc: 'lit#x', memoryId: graph.id, content: 'L body' }).catch(() => null);
    // neither is refused as a shape error: a registered fragment and a literal # in a stored loc go on to the read
    await expect(nodeBatch({ refs: [`${nodeUrn('a')}#data`, nodeUrn('lit#x')] })).resolves.toBeTruthy();
    const FED = 'hrn:node:acme.test:mem:loc@other.example';
    const fedFirst: any = await nodeBatch({ refs: [FED, EMPTY_LOC_FRAGMENT] }).then(() => null, (e: unknown) => e);
    expect(fedFirst).toBeInstanceOf(UrnNotQualifiedError);
    const badFirst = await refusal([EMPTY_LOC_FRAGMENT, FED]);
    expect(badFirst.extensions.index).toBe(0);
  });
});

describe('nodeBatch — the SDL description states the contract (#6116)', () => {
  it('names the first bad ref of any kind by its zero-based index', async () => {
    const { coreTypeDefs: sdl } = await import('./typeDefs.js');
    const at = sdl.indexOf('Batch read (spec cor:api:040)');
    expect(at, 'the nodeBatch description is in the SDL').toBeGreaterThanOrEqual(0);
    const end = sdl.indexOf('"""', at);
    expect(end, 'the description ends').toBeGreaterThan(at);
    const doc = sdl.slice(at, end);
    expect(doc).toMatch(/first bad ref/i);
    expect(doc).toMatch(/malformed/i);
    expect(doc).not.toMatch(/first wrong-type/i);
  });
});
