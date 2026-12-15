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
const memUrn = (loc: string) => `bg-org::bgmem::${loc}`;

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
    const err = await refusal([memUrn('a'), 'relative-loc', wrongType(1)]);
    expect(err.extensions.code).toBe('URN_NOT_QUALIFIED');
    expect(err.extensions.index).toBe(1);
  });
});

describe('nodeBatch — no caller-supplied reference is echoed (#6116, cor:api:140:01)', () => {
  it.each([
    ['malformed', [SENTINEL]],
    ['malformed after good', [memUrn('a'), SENTINEL]],
    ['duplicated malformed', [SENTINEL, memUrn('a'), SENTINEL]],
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
    const inBatch = await raw([FED, memUrn('a')]);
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

describe('nodeBatch — the SDL description states the contract (#6116)', () => {
  it('names the first bad ref of any kind by its zero-based index', async () => {
    const { readFileSync } = await import('node:fs');
    const sdl = readFileSync(new URL('../../../../../composition/api/graphql/schema/typeDefs.ts', import.meta.url), 'utf8');
    const at = sdl.indexOf('Batch read (spec cor:api:040)');
    const doc = sdl.slice(at, sdl.indexOf('"""', at));
    expect(doc).toMatch(/first bad ref/i);
    expect(doc).toMatch(/malformed/i);
    expect(doc).not.toMatch(/first wrong-type/i);
  });
});
