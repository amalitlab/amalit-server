/**
 * hadron-internal#164 — the converter's depth refusal reaches the caller as the typed HTML_TOO_DEEP error on every
 * write path that converts HTML (createNode, updateNode, importNode with `content` and with `url`); a page within the
 * limit is stored; every other converter failure stays PDF_SERVICE_ERROR; nothing is stored on a refusal.
 *
 * A local server stands in for the converter and applies the same rule (more than 1000 nested divs: 422). `MAX:<value>`
 * in a page makes it answer the refusal with that limit.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertInputObjectType, buildASTSchema, parse } from 'graphql';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { convertHtmlToMarkdown, MAX_HTML_DEPTH } from '../../../../core/lib/pdfClient.js';

const page = vi.hoisted(() => ({ html: '' }));
vi.mock('../../../lib/webFetch.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchWebPage: vi.fn(async (url: string) => ({ html: page.html, finalUrl: url })),
}));
vi.mock('../../../lib/articleExtract.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/articleExtract.js')>();
  return { ...real, extractArticle: (html: string, url: string) => real.extractArticle(html, url, { timeLimitMs: 1_500 }) };
});

const nested = (n: number): string => `${'<div>'.repeat(n)}x${'</div>'.repeat(n)}`;
/** How deeply the page's divs nest (siblings do not add up). */
const divDepth = (html: string): number => {
  let depth = 0;
  let deepest = 0;
  for (const [tag] of html.matchAll(/<\/?div\b/g)) {
    depth += tag.startsWith('</') ? -1 : 1;
    deepest = Math.max(deepest, depth);
  }
  return deepest;
};

let converter: Server;
beforeAll(async () => {
  converter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const { html } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { html: string };
      res.setHeader('content-type', 'application/json');
      const stated = /MAX:([-\d.]+)/.exec(html);
      if (stated) {
        res.statusCode = 422;
        res.end(JSON.stringify({ code: 'HTML_TOO_DEEP', max: Number(stated[1]) }));
      } else if (html.includes('CODED-500')) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'x', code: 'HTML_TOO_DEEP', max: 1000 }));
      } else if (html.includes('CONVERTER-500')) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'internal error' }));
      } else if (html.includes('CONVERTER-OTHER-422')) {
        res.statusCode = 422;
        res.end(JSON.stringify({ error: 'something else', code: 'SOMETHING_ELSE' }));
      } else if (html.includes('CONVERTER-LEAKY')) {
        res.statusCode = 422;
        res.end(JSON.stringify({ error: 'RangeError: Maximum call stack size exceeded at turndown', code: 'HTML_TOO_DEEP', max: 'lots' }));
      } else if (divDepth(html) > 1000) {
        res.statusCode = 422;
        res.end(JSON.stringify({ error: 'The HTML is nested too deeply to convert.', code: 'HTML_TOO_DEEP', max: 1000 }));
      } else {
        res.end(JSON.stringify({ markdown: `md:${html}` }));
      }
    });
  });
  await new Promise<void>((resolve) => converter.listen(0, '127.0.0.1', resolve));
  vi.stubEnv('PDF_SERVICE_URL', `http://127.0.0.1:${(converter.address() as AddressInfo).port}`);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  converter.closeAllConnections();
  await new Promise((resolve) => converter.close(resolve));
});

let ctx: Context;
let memoryId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'deep-org', urn: 'deep-org' } });
  const admin = await db.user.create({ data: { githubId: 16401, githubUsername: 'deep-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  ctx = { workerCredential: null, db, roles: ['ADMIN'], userId: admin.id, clientId: `user:${admin.id}` };
  memoryId = (await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: 'deepmem' }, ctx)).id;
});

const importNode = async (input: Record<string, unknown>) =>
  (await resolvers.Mutation.importNode({}, { input: { memoryRef: memoryId, ...input } as never }, ctx)) as {
    status: string;
    node: { content: string | null };
  };
const createNode = (input: Record<string, unknown>) =>
  resolvers.Mutation.createNode({}, { input: { memoryRef: memoryId, name: 'N', ...input } as never }, ctx);
const nodeCount = () => db.node.count({ where: { memoryId } });
const codeOf = (err: unknown) => (err as { extensions?: { code?: string } }).extensions?.code;

describe('convertHtmlToMarkdown: the converter answer', () => {
  it('a 422 HTML_TOO_DEEP becomes the typed error with the limit and a fixed text', async () => {
    const err = await convertHtmlToMarkdown(nested(1001)).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('HTML_TOO_DEEP');
    expect((err as { extensions: { max: number } }).extensions.max).toBe(1000);
    expect((err as Error).message).toMatch(/nested/i);
    // The helper cannot know what a caller stored, so the text does not say.
    expect((err as Error).message).not.toMatch(/stored/i);
  });

  it('carries nothing of the converter answer: no text, no stack, no detail; a bad max falls back to the server limit', async () => {
    const err = (await convertHtmlToMarkdown('CONVERTER-LEAKY').catch((e: unknown) => e)) as {
      message: string;
      extensions: Record<string, unknown>;
    };
    expect(err.extensions).toEqual({ code: 'HTML_TOO_DEEP', max: 1000 });
    expect(JSON.stringify([err.message, err.extensions])).not.toMatch(/RangeError|stack|turndown/i);
  });

  it.each([
    ['another positive integer is kept', '1500', 1500],
    ['zero is not a limit', '0', MAX_HTML_DEPTH],
    ['a negative number is not a limit', '-5', MAX_HTML_DEPTH],
    ['a fraction is not a limit', '1.5', MAX_HTML_DEPTH],
  ])('the stated max: %s', async (_name, stated, max) => {
    const err = (await convertHtmlToMarkdown(`MAX:${stated}`).catch((e: unknown) => e)) as { extensions: Record<string, unknown> };
    expect(err.extensions).toEqual({ code: 'HTML_TOO_DEEP', max });
  });

  it('many shallow siblings are not deep', async () => {
    await expect(convertHtmlToMarkdown('<div></div>'.repeat(1001))).resolves.toBeDefined();
  });

  it('a 500 stays PDF_SERVICE_ERROR', async () => {
    const err = await convertHtmlToMarkdown('CONVERTER-500').catch((e: unknown) => e);
    expect(codeOf(err)).toBe('PDF_SERVICE_ERROR');
  });

  it('the code on a status other than 422 is not the refusal', async () => {
    const err = await convertHtmlToMarkdown('CODED-500').catch((e: unknown) => e);
    expect(codeOf(err)).toBe('PDF_SERVICE_ERROR');
  });

  it('a 422 with another code stays PDF_SERVICE_ERROR', async () => {
    const err = await convertHtmlToMarkdown('CONVERTER-OTHER-422').catch((e: unknown) => e);
    expect(codeOf(err)).toBe('PDF_SERVICE_ERROR');
  });
});

describe('write paths', () => {
  it('row 5: importNode content, 1000 nested divs: STORED', async () => {
    const r = await importNode({ loc: 'clips:r5', content: nested(1000) });
    expect(r.status).toBe('STORED');
    expect(r.node.content).toBe(`md:${nested(1000)}`);
  }, 30_000);

  it('row 6: importNode content, 3000 nested divs: HTML_TOO_DEEP, no node stored', async () => {
    const err = await importNode({ loc: 'clips:r6', content: nested(3000) }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('HTML_TOO_DEEP');
    expect(await nodeCount()).toBe(0);
  }, 30_000);

  it('row 7: importNode url, 1000 nested divs: STORED', async () => {
    page.html = `<!doctype html><html><head><title>T</title></head><body>${nested(1000)}</body></html>`;
    const r = await importNode({ loc: 'clips:r7', url: 'https://example.com/p' });
    expect(r.status).toBe('STORED');
  }, 30_000);

  it('row 8: importNode url, 3000 nested divs: HTML_TOO_DEEP, no node stored', async () => {
    page.html = `<!doctype html><html><head><title>T</title></head><body>${nested(3000)}</body></html>`;
    const err = await importNode({ loc: 'clips:r8', url: 'https://example.com/p' }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('HTML_TOO_DEEP');
    expect(await nodeCount()).toBe(0);
  }, 30_000);

  it('createNode text/html: HTML_TOO_DEEP, no node stored', async () => {
    const err = await createNode({ loc: 'c:deep', content: nested(3000), contentType: 'text/html' }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('HTML_TOO_DEEP');
    expect(await nodeCount()).toBe(0);
  });

  it('updateNode text/html: HTML_TOO_DEEP, the stored content is unchanged', async () => {
    const node = await createNode({ loc: 'c:keep', content: 'before' });
    const err = await resolvers.Mutation
      .updateNode({}, { input: { ref: node.id, content: nested(3000), contentType: 'text/html' } as never }, ctx)
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe('HTML_TOO_DEEP');
    expect((await db.node.findFirstOrThrow({ where: { id: node.id } })).content).toBe('before');
  });

  it('a converter 500 on importNode is still PDF_SERVICE_ERROR and stores nothing', async () => {
    const err = await importNode({ loc: 'clips:boom', content: '<p>CONVERTER-500</p>' }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('PDF_SERVICE_ERROR');
    expect(await nodeCount()).toBe(0);
  });
});

describe('the schema documents the refusal', () => {
  const schema = buildASTSchema(typeof typeDefs === 'string' ? parse(typeDefs) : typeDefs, { assumeValidSDL: true });
  const contentTypeDocs = ['CreateNodeInput', 'UpdateNodeInput', 'ImportNodeInput'].map(
    (name) => assertInputObjectType(schema.getType(name)).getFields().contentType!.description ?? '',
  );

  it('every description of the html contentType (createNode, updateNode, importNode) names HTML_TOO_DEEP, its limit and its reason', () => {
    for (const doc of contentTypeDocs) {
      expect(doc).toContain('HTML_TOO_DEEP');
      // The limit the text spells is the one the server falls back to.
      expect(doc).toContain(`more than ${MAX_HTML_DEPTH} elements deep`);
      expect(doc).toMatch(/cannot convert/i);
    }
  });
});
