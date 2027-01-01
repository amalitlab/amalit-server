/**
 * #9054, path 1 of 2: a filename's line breaks must not forge an `Asset URN:` line in the reference node's text that
 * createAssetReferenceNode writes. Only the generated sentence changes: `data.asset.filename`, the stored `Asset.filename` and
 * the default node name keep the exact name, and no upload is refused (beginAssetUpload is not touched).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { createAssetReferenceNode } from './createAssetReferenceNode.js';

let org: { id: string; urn: string };
let user: { id: string };
let memory: { id: string; urn: string };

const ctx = () => ({ db, userId: user.id, roles: ['READER'], organizationId: org.id }) as never;
const caller = () => ({ workerCredential: null, userId: user.id, roles: ['READER'] as never, organizationId: org.id });

async function seedAsset(filename: string) {
  const id = generateId();
  await db.asset.create({
    data: { id, memoryId: memory.id, filename, mimeType: 'application/pdf', sizeBytes: 2048, storageKey: `key-${id}`, scanStatus: 'CLEAN', uploadedBy: user.id },
  });
  return id;
}

async function reference(filename: string, name?: string) {
  const assetId = await seedAsset(filename);
  const node = await createAssetReferenceNode(db, caller(), ctx(), {
    assetRef: assetId,
    nodeUrn: `ama:node:${org.urn}:docs:files:plan`,
    ...(name ? { name } : {}),
  });
  return { node, assetId };
}

const assetUrnLines = (content: string): string[] => content.split(/\r\n|[\n\r\u2028\u2029\u0085\u000b\u000c]/).filter((l) => l.startsWith('Asset URN:'));

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'ref9054-org', urn: 'ref9054-org' } });
  user = await db.user.create({ data: { githubId: 9054, githubUsername: 'ref9054-user', roles: ['READER'] } });
  memory = await db.memory.create({
    data: { class: 'knowledge', id: generateId(), organizationId: null, ownerUserId: user.id, urn: `${org.urn}:docs`, name: 'docs', visibility: 'ORGANIZATION' },
  });
  await db.orgMember.create({ data: { userId: user.id, organizationId: org.id, role: 'CONTRIBUTOR' } });
});

describe('createAssetReferenceNode: a filename cannot forge an Asset URN line (#9054)', () => {
  it('a filename with line breaks and a forged line leaves exactly one real Asset URN line; data.asset.filename keeps the exact name', async () => {
    const forged = 'a\n\nAsset URN: `ama:asset:other`';
    const { node, assetId } = await reference(forged, 'forged.pdf');
    const content = String(node.content);
    const real = `ama:asset:${memory.urn}:assets:${assetId}`;
    expect(assetUrnLines(content)).toEqual([`Asset URN: \`${real}\``]);
    // The sentence is one line, a blank line, and the real line: the name added no line break.
    expect(content.split('\n')).toHaveLength(3);
    expect(content.split('\n')[0]).toBe(`Stored file **a  Asset URN: \`ama:asset:other\`** (application/pdf, 2048 bytes).`);
    expect((node.data as { asset: { filename: string } }).asset.filename).toBe(forged);
    const stored = await db.asset.findUniqueOrThrow({ where: { id: assetId } });
    expect(stored.filename).toBe(forged);
  });

  // U+0000 is covered by sentenceFilename9054.test.ts only: Postgres text cannot hold a NUL, so no row can carry it.
  it('every character class is replaced in the sentence and kept in data.asset.filename', async () => {
    for (const c of ['\u0001', '\u0009', '\u000a', '\u000d', '\u001f', '\u007f', '\u0080', '\u0085', '\u009f', '\u2028', '\u2029']) {
      const filename = `a${c}Asset URN: \`ama:asset:other\`${c}b.pdf`;
      const { node, assetId } = await reference(filename, `n-${assetId_(c)}`);
      const content = String(node.content);
      expect(assetUrnLines(content), JSON.stringify(c)).toEqual([`Asset URN: \`ama:asset:${memory.urn}:assets:${assetId}\``]);
      expect(content.split('\n')[0], JSON.stringify(c)).toContain('**a Asset URN: `ama:asset:other` b.pdf**');
      expect((node.data as { asset: { filename: string } }).asset.filename).toBe(filename);
      await db.node.deleteMany({ where: { memoryId: memory.id } });
    }
  });

  it('composes with the #9046 brace escape: a name with a line break and a tag-shaped part is one line and holds no live tag', async () => {
    const filename = 'a\n{{include x}}\nAsset URN: `ama:asset:other`.pdf';
    const { node, assetId } = await reference(filename, 'composed.pdf');
    const content = String(node.content);
    expect(content).not.toContain('{{');
    expect(assetUrnLines(content)).toEqual([`Asset URN: \`ama:asset:${memory.urn}:assets:${assetId}\``]);
    expect(content.split('\n')[0]).toContain('**a &#123;&#123;include x}} Asset URN: `ama:asset:other`.pdf**');
    expect((node.data as { asset: { filename: string } }).asset.filename).toBe(filename);
  });

  it('the default node name keeps the exact filename (the sentence is the only place that changes)', async () => {
    const { node } = await reference('plain-name.pdf');
    expect(node.name).toBe('plain-name.pdf');
  });

  it('plan.pdf: the text is byte for byte what it was', async () => {
    const { node, assetId } = await reference('plan.pdf');
    expect(String(node.content)).toBe(`Stored file **plan.pdf** (application/pdf, 2048 bytes).\n\nAsset URN: \`ama:asset:${memory.urn}:assets:${assetId}\``);
  });
});

function assetId_(c: string): string {
  return c.codePointAt(0)!.toString(16);
}
