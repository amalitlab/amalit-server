/**
 * The extraction itself: Readability over a linkedom DOM (no Chromium; both approved additions, #457 handoff
 * 2026-07-03 decision 2). `articleExtract.ts` runs this file as a child process (hadron-internal#160).
 *
 * KEEP IT SELF-CONTAINED: package imports, `import type` and erasable TypeScript only. The child is plain Node without
 * tsx, so a relative import would fail to load there and every import would store the whole page.
 */
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { ExtractedArticle } from './articleExtract.js';

export interface ArticleExtractJob {
  html: string;
  url: string;
}

/** The article, or null when Readability identifies none. */
export function readArticle(html: string, url: string): ExtractedArticle | null {
  try {
    const { document } = parseHTML(html);
    // Give relative links a base to resolve against downstream.
    if (!document.querySelector('base')) {
      const base = document.createElement('base');
      base.setAttribute('href', url);
      document.head?.appendChild(base);
    }
    // Readability's types want a browser DOM Document (a lib.dom global this
    // Node build doesn't load); linkedom's document is structurally
    // compatible for everything Readability touches.
    const article = new Readability(
      document as unknown as ConstructorParameters<typeof Readability>[0],
    ).parse();
    if (!article?.content || article.content.trim() === '') return null;
    return {
      contentHtml: article.content,
      ...(article.title ? { title: article.title } : {}),
    };
  } catch {
    // Extraction is an enhancement — markup the parser cannot handle
    // must not fail the import; the caller converts the raw page instead.
    return null;
  }
}

// Only when `articleExtract.ts` started it: importing this file elsewhere does nothing.
if (process.send && process.argv[2] === 'article-extract') {
  process.once('message', (job: ArticleExtractJob) => {
    process.send!(readArticle(job.html, job.url), () => process.disconnect());
  });
}
