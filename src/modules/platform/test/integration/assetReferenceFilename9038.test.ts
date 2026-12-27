/**
 * #9038 — `createAssetReferenceNode` writes the asset's file name into the text of a PERSON's reference node, outside code. A
 * person's node is not literal (cor:dmo:150:03: tags resolve on every read), so a file name shaped like an include tag or a data
 * variable was live in their node without their having written it. The means (Victor's FIT, hadron-server#9038): in the generated
 * sentence only, every `{` of the file name is written `&#123;`; Markdown shows it as `{`, and the stored text holds no `{{`.
 * The exact file name stays in `data.asset.filename` and in the default `name`. Nothing is refused.
 *
 * Each hostile name is read back on GraphQL (`Query.node` then `Node.content`, which is where tags resolve) and on MCP
 * (`amalit_get_node`). A secret node the person can read, and a second one the person cannot, are the include targets.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { createAssetReferenceNode } from '../../../core/controller/operations/createAssetReferenceNode.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../composition/mcp/server.js';

const Q = resolvers.Query as any;
const N = resolvers.Node as any;
const SECRET = 'SECRET-BODY-9038';
const MIME = 'application/pdf';

let org: { id: string; urn: string };
let user: { id: string };
let memory: { id: string; urn: string };

const ctx = (): Context => ({ db, userId: user.id, roles: ['READER'], organizationId: org.id, clientId: `user:${user.id}` }) as unknown as Context;
const caller = () => ({ workerCredential: null, userId: user.id, roles: ['READER'] as never, organizationId: org.id });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'ref9038', urn: 'ref9038' } });
  user = await db.user.create({ data: { githubId: 903801, githubUsername: 'ref9038-user', roles: ['READER'] } });
  memory = await db.memory.create({
    data: { class: 'knowledge', id: generateId(), organizationId: null, ownerUserId: user.id, urn: `${org.urn}:docs`, name: 'docs', visibility: 'ORGANIZATION' },
  });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'CONTRIBUTOR' } });
  // A node the person can read, which an include tag in a file name would pull in.
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'secret', name: 'secret', content: SECRET, nodeType: 'knowledge' } });
});

/** The names: an include tag with a readable target, data variables, a triple brace, a changed delimiter, and a name that ends a code span. */
const HOSTILE: Array<[string, string]> = [
  ['an include tag, target readable', '{{> secret}}.pdf'],
  ['an include tag, written in the file name\'s middle', 'a{{> secret}}b.pdf'],
  ['a data variable of the node', `{{asset.mimeType}}.pdf`],
  ['the variable of the file name itself', '{{asset.filename}}'],
  ['a data variable of another node', '{{other-node.field}}'],
  ['a triple brace', '{{{asset.mimeType}}}.pdf'],
  ['a changed delimiter', '{{=<% %>=}}<% asset.mimeType %>.pdf'],
  ['a backtick before the tag', '`{{> secret}}`.pdf'],
  ['a blank line before the tag', 'a\n\n{{> secret}}.pdf'],
  ['an include tag whose target does not exist', '{{> no-such-node-9038}}.pdf'],
  ['a malformed tag', '{{> '],
  ['a lone brace pair', '{{}}.pdf'],
];

async function attach(filename: string, n: number) {
  const asset = await db.asset.create({
    data: { id: generateId(), memoryId: memory.id, filename, mimeType: MIME, sizeBytes: 2048, storageKey: `key-${generateId()}`, scanStatus: 'CLEAN', uploadedBy: user.id },
  });
  const loc = `files:f${n}`;
  const node = await createAssetReferenceNode(db, caller(), ctx(), { assetRef: asset.id, nodeUrn: `hrn:node:${org.urn}:docs:${loc}` });
  return { asset, loc, node };
}

describe('#9038 a file name shaped like a tag or a variable stays inert in a person\'s reference node', () => {
  it.each(HOSTILE)('%s: attaches, stores no `{{`, and reads back as stored on GraphQL and MCP', async (_label, filename) => {
    const { loc, node } = await attach(filename, 1);

    // The attach succeeds (nothing is refused) and the exact file name is kept where the means keeps it.
    expect(node.name).toBe(filename);
    expect((node.data as { asset: { filename: string } }).asset.filename).toBe(filename);

    // The stored text holds no tag; Markdown shows the braces as written.
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(stored.content).not.toContain('{{');
    expect(stored.content).toContain(filename.replaceAll('{', '&#123;'));

    // GraphQL: the compiled content is the stored text, with nothing pulled in or filled in.
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    const compiled: string = await N.content(read, {}, ctx());
    expect(compiled).toBe(stored.content);
    expect(compiled).not.toContain(SECRET);
    expect(compiled).not.toContain(`${MIME}.pdf`);

    // MCP: the same, on the other read surface.
    const text = await createTestableMcpServer({ workerCredential: null, userId: user.id, roles: ['READER'], clientId: `user:${user.id}` } as never)
      .callToolText('amalit_get_node', { urn: `hrn:node:${org.urn}:docs:${loc}` });
    expect(text).not.toContain(SECRET);
    expect(text).toContain(stored.content!);

    // No include edge or reference comes from a file name.
    expect(await db.edge.count({ where: { sourceId: node.id } })).toBe(0);
    expect(await db.includeReference.count({ where: { includerId: node.id } })).toBe(0);
  });

  it('a page that includes the reference node shows the same text, and pulls in nothing from the name', async () => {
    const { loc, node } = await attach('{{> secret}}.pdf', 2);
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'page', name: 'page', content: `Top. {{> ${loc}}} End.`, nodeType: 'knowledge' } });
    const page = await Q.node(null, { ref: 'page', memoryRef: memory.id }, ctx());
    const compiled: string = await N.content(page, {}, ctx());
    expect(compiled).toContain(stored.content!);
    expect(compiled).not.toContain(SECRET);
  });

  it('the person\'s own include tag, added to the node later, still resolves', async () => {
    const { loc, node } = await attach('{{> secret}}.pdf', 3);
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    await (resolvers.Mutation as any).updateNode(null, { input: { ref: node.id, content: `${stored.content}\n\nSee {{> secret}}.` } }, ctx());
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    const compiled: string = await N.content(read, {}, ctx());
    expect(compiled).toContain(`See ${SECRET}.`);
    // ... and only that one tag resolved: the file name's own is still inert.
    expect(compiled.split(SECRET)).toHaveLength(2);
  });

  it('an ordinary file name leaves the text byte for byte as it was', async () => {
    const { asset, node } = await attach('plan.pdf', 4);
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    const urn = (node.data as { asset: { urn: string } }).asset.urn;
    expect(stored.content).toBe(`Stored file **plan.pdf** (${MIME}, 2048 bytes).\n\nAsset URN: \`${urn}\``);
    expect(urn).toContain(asset.id);
  });
});
