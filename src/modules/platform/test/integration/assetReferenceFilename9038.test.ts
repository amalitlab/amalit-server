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
import { getEffectiveLimits, PLATFORM_DEFAULT_ALLOWED_MIMES } from '../../../core/lib/asset/limits.js';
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

type AttachOver = { mimeType?: string; assetDescription?: string; inputDescription?: string; viaMutation?: boolean };

async function attach(filename: string, n: number, over: AttachOver = {}) {
  const asset = await db.asset.create({
    data: {
      id: generateId(), memoryId: memory.id, filename, mimeType: over.mimeType ?? MIME, sizeBytes: 2048, storageKey: `key-${generateId()}`,
      scanStatus: 'CLEAN', uploadedBy: user.id, ...(over.assetDescription !== undefined ? { description: over.assetDescription } : {}),
    },
  });
  const loc = `files:f${n}`;
  const input = { assetRef: asset.id, nodeUrn: `hrn:node:${org.urn}:docs:${loc}`, ...(over.inputDescription !== undefined ? { description: over.inputDescription } : {}) };
  // The real GraphQL mutation, or the operation under it: the mutation is the only door (no MCP tool attaches), so both write this one sentence.
  const node = over.viaMutation
    ? await (resolvers.Mutation as any).createAssetReferenceNode(null, { input }, ctx())
    : await createAssetReferenceNode(db, caller(), ctx(), input);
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
    // #9054: the sentence writes a line break of the name as a space (the exact name stays in data.asset.filename, above).
    expect(stored.content).toContain(filename.replace(/[\n\r]/g, ' ').replaceAll('{', '&#123;'));

    // GraphQL: the compiled content is the stored text, with nothing pulled in or filled in.
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    const compiled: string = await N.content(read, {}, ctx());
    expect(compiled).toBe(stored.content);
    expect(compiled).not.toContain(SECRET);
    expect(compiled).not.toContain(`${MIME}.pdf`);
    expect(read.name).toBe(filename); // the name is served as stored, not compiled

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

  it('the real mutation writes the same inert sentence (no door writes its own)', async () => {
    const { loc, node } = await attach('{{> secret}}.pdf', 5, { viaMutation: true });
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(stored.content).not.toContain('{{');
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    expect(await N.content(read, {}, ctx())).toBe(stored.content);
    expect(String(stored.content)).not.toContain(SECRET);
  });

  it('literal expected sentences, not the implementation\'s own function', async () => {
    const { node } = await attach('{{> secret}}.pdf', 6);
    const { node: second } = await attach('a{{{x}}}b.pdf', 7);
    const urn = (n: { data: unknown }) => (n.data as { asset: { urn: string } }).asset.urn;
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).content)
      .toBe(`Stored file **&#123;&#123;> secret}}.pdf** (${MIME}, 2048 bytes).\n\nAsset URN: \`${urn(node)}\``);
    expect((await db.node.findUniqueOrThrow({ where: { id: second.id } })).content)
      .toBe(`Stored file **a&#123;&#123;&#123;x}}}b.pdf** (${MIME}, 2048 bytes).\n\nAsset URN: \`${urn(second)}\``);
  });

  // the MIME type is written into the same sentence unescaped, and is also written inert (above), and in practice cannot hold a brace:
  // the one list an upload is judged against is a constant (`getEffectiveLimits` takes no override), and `amalit_store_file`
  // takes its own closed set of text types. This pins the list, so a type with a brace added to either set fails here.
  it('a MIME type shaped like a tag is inert too, whatever wrote it', async () => {
    const { loc, node } = await attach('plan.pdf', 8, { mimeType: 'application/{{> secret}}' });
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    expect(stored.content).not.toContain('{{');
    expect(stored.content).toContain('application/&#123;&#123;> secret}}');
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    expect(await N.content(read, {}, ctx())).not.toContain(SECRET);
  });

  it('no allowed MIME type holds a brace, so the MIME type of the sentence cannot be a tag (the list is a constant)', () => {
    expect(PLATFORM_DEFAULT_ALLOWED_MIMES.length).toBeGreaterThan(0);
    for (const mime of PLATFORM_DEFAULT_ALLOWED_MIMES) expect(mime, mime).toMatch(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/);
    expect(getEffectiveLimits().allowedMimeTypes).toEqual([...PLATFORM_DEFAULT_ALLOWED_MIMES]);
  });

  it.each([
    ['the asset\'s own description', { assetDescription: '{{> secret}} {{asset.mimeType}}' }],
    ['a description passed to the attach', { inputDescription: '{{> secret}} {{asset.mimeType}}' }],
  ])('%s is never compiled on read: it is served as stored on GraphQL and MCP', async (_label, over) => {
    const { loc, node } = await attach('plan.pdf', 9, over);
    const text = '{{> secret}} {{asset.mimeType}}';
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).description).toBe(text);
    const read = await Q.node(null, { ref: loc, memoryRef: memory.id }, ctx());
    expect(read.description).toBe(text);
    const mcp = await createTestableMcpServer({ workerCredential: null, userId: user.id, roles: ['READER'], clientId: `user:${user.id}` } as never)
      .callToolText('amalit_get_node', { urn: `hrn:node:${org.urn}:docs:${loc}` });
    expect(mcp).not.toContain(SECRET);
    expect(mcp).toContain('{{> secret}}');
  });

  it('an ordinary file name leaves the text byte for byte as it was', async () => {
    const { asset, node } = await attach('plan.pdf', 4);
    const stored = await db.node.findUniqueOrThrow({ where: { id: node.id } });
    const urn = (node.data as { asset: { urn: string } }).asset.urn;
    expect(stored.content).toBe(`Stored file **plan.pdf** (${MIME}, 2048 bytes).\n\nAsset URN: \`${urn}\``);
    expect(urn).toContain(asset.id);
  });
});
