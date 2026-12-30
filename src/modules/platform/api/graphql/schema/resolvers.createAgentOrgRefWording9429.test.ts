/**
 * #9429 (from #9412, LOCAL F1 on #9424): createAgent's `orgRef` goes through resolveOrgRef, which takes an ID, a slug or a URN,
 * so the SDL description and the blank-orgRef refusal say "ID, slug or URN" as the sibling fields do. Only the words move: the
 * refusal stays BAD_USER_INPUT, and it is judged before any lookup.
 */
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

describe('#9429 createAgent orgRef wording', () => {
  it('the SDL description says the org\'s ID, slug or URN', () => {
    const description = buildSchema(typeDefs).getMutationType()!.getFields().createAgent!.description ?? '';
    expect(description).toContain("orgRef accepts the org's ID, slug or URN; an empty orgRef is BAD_USER_INPUT.");
    expect(description).not.toContain("the org's ID or URN");
  });

  it.each(['', '   '])('a blank orgRef (%j) is BAD_USER_INPUT and names ID, slug or URN', async (orgRef) => {
    const err = await (resolvers.Mutation as any).createAgent({}, { orgRef, name: 'X' }, { userId: 'u1' } as Context).then(
      () => null,
      (e: any) => e,
    );
    expect(err?.message).toBe('orgRef must be a non-empty organization ID, slug or URN — omit it entirely to create a personal agent.');
    expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
  });
});
