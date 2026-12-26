/**
 * The closed vocabulary for why an embedding attempt failed, shared by the writer (`embedNodes.ts` stores one of these
 * in `nodes.embedding_error`) and every reader (the `Node.embeddingError` field, the EMBED_FAILED finding of
 * `validateMemory`, `Memory.vectorIndex.lastError`).
 *
 * A code is all a caller ever sees (cor:api:260:01). The thrown error's own text can name the endpoint, an account or
 * quoted content, so it is neither stored nor returned; the server log line from `describeEmbedFailure` carries the
 * diagnosis instead (code, error class, HTTP status, exception name, host).
 */
import { FRESH_PLAINTEXT_REQUIRED } from '../../services/embedding/obligation.js';

export const VECTOR_INDEX_ERROR_CODES = [
  'timeout',
  'http-4xx',
  'http-5xx',
  'dimension-mismatch',
  'encrypted-no-plaintext',
  'bad-response',
  'unknown',
] as const;
export type VectorIndexErrorCode = (typeof VECTOR_INDEX_ERROR_CODES)[number];

const CODE_SET: ReadonlySet<string> = new Set(VECTOR_INDEX_ERROR_CODES);

/** The code for an HTTP status from the embedding endpoint (anything outside 4xx and 5xx is `unknown`). */
export function httpStatusErrorCode(status: number | undefined): VectorIndexErrorCode {
  if (status === undefined) return 'unknown';
  if (status >= 400 && status < 500) return 'http-4xx';
  if (status >= 500 && status < 600) return 'http-5xx';
  return 'unknown';
}

/**
 * The code for a stored `embedding_error`: null for a blank value. A stored code reads as itself, the fixed
 * encrypted-memory marker as `encrypted-no-plaintext`, and anything else (a row written before the column held codes)
 * as `unknown`, whatever its text says.
 */
export function vectorIndexErrorCode(stored: string | null | undefined): VectorIndexErrorCode | null {
  const text = stored?.trim();
  if (!text) return null;
  if (text === FRESH_PLAINTEXT_REQUIRED) return 'encrypted-no-plaintext';
  if (CODE_SET.has(text)) return text as VectorIndexErrorCode;
  return 'unknown';
}

/** Host and port of a URL, never its userinfo, path or query; undefined when it does not parse. */
export function urlHostOnly(url: string): string | undefined {
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}
