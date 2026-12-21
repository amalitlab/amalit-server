/**
 * #6793 (hrn:node:hadronmemory.com:specs:cor:spc:020:04) — a wikilink is a text reference, and the descriptions of the
 * two reference queries say so. Description text only: the behaviour is pinned in `lib/specCorpusReferences.test.ts`.
 */
import { buildSchema } from 'graphql';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const fields = buildSchema(typeDefs).getQueryType()!.getFields();
const description = (field: string) => (fields[field].description ?? '').replace(/\s+/g, ' ');

describe('#6793 the spec reference query descriptions name wikilinks', () => {
  it('specBacklinksPage: URNs and wikilinks in the text, a full-URN wikilink listed once', () => {
    const text = description('specBacklinksPage');
    expect(text).toContain('node URNs (inside URLs too) and wikilinks in the corpus text, plus real edges');
    expect(text).toContain('A wikilink holding a full node URN is listed once, as WIKILINK.');
  });

  it('specUnresolvedReferencesPage: URNs and wikilinks, and MISSING does not prove absence', () => {
    const text = description('specUnresolvedReferencesPage');
    expect(text).toContain('node URNs and wikilinks citing a missing loc or a placeholder');
    expect(text).toContain(
      'A wikilink written without hrn:node: whose target the caller cannot open is listed as MISSING, so MISSING does not prove that nothing is there.',
    );
  });
});
