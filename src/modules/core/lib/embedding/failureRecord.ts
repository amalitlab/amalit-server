/**
 * What an embedding failure leaves behind: the CODE that goes in `nodes.embedding_error` (and so to every reader), and
 * one structured server log line for the operator. Neither carries the error's message text: it can quote the endpoint
 * URL (with userinfo or query), an AWS account, or node content, and a log sits outside the memory's access rules and
 * encryption.
 */
import { EmbeddingDimensionMismatchError, EmbeddingRequestError } from './client.js';
import type { VectorIndexErrorCode } from './errorCode.js';

/** Classify the thrown value (not its string) into the closed code list. */
export function embedErrorCode(err: unknown): VectorIndexErrorCode {
  if (err instanceof EmbeddingDimensionMismatchError) return 'dimension-mismatch';
  if (err instanceof EmbeddingRequestError) return err.code;
  return 'unknown';
}

/** Log `<code> <class>` fields for one failure; every value is a code, a name, a number or a host. */
export function logEmbedFailure(
  err: unknown,
  ctx: { nodeId: string; memoryId: string; code: VectorIndexErrorCode },
): void {
  const fields: Record<string, string | number> = {
    nodeId: ctx.nodeId,
    memoryId: ctx.memoryId,
    code: ctx.code,
    errorClass: err instanceof Error ? err.name : typeof err,
  };
  if (err instanceof EmbeddingRequestError) {
    if (err.status !== undefined) fields.status = err.status;
    if (err.exception) fields.exception = err.exception;
    if (err.host) fields.host = err.host;
  }
  console.warn(`[embed-worker] embed failed ${JSON.stringify(fields)}`);
}
