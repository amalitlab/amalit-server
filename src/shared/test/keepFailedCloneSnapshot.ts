/**
 * #8502 (worker side): read the vector state of this worker's clone at the moment a file fails, because the clone keeps
 * being written by the files that run after it on the same pool. Best-effort and bounded: it returns an error note
 * instead of throwing, and gives up after 5 seconds, so a failing test is never made worse by the diagnosis.
 */
import { Client } from 'pg';
import { withHostOnly } from './dbWorkers.js';
import type { FailureState } from './keepFailedClone.js';

export async function snapshotVectorState(url = process.env.DATABASE_URL): Promise<FailureState> {
  const at = new Date().toISOString();
  if (!url) return { at, error: 'no DATABASE_URL in the worker' };
  const c = new Client({ connectionString: withHostOnly(url), connectionTimeoutMillis: 5000 });
  const work = (async (): Promise<FailureState> => {
    await c.connect();
    const dbname = (await c.query('SELECT current_database() AS db')).rows[0].db as string;
    const dims = (await c.query('SELECT vector_dims(embedding) AS dims, count(*) AS count FROM node_embeddings GROUP BY 1')).rows;
    const indexSize = (await c.query("SELECT pg_relation_size('node_embeddings_embedding_hnsw') AS size")).rows;
    return { at, dbname, dims, indexSize };
  })();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<FailureState>((resolve) => { timer = setTimeout(() => resolve({ at, error: 'timed out after 5 s' }), 5000); }),
    ]);
  } catch (e) {
    return { at, error: (e as Error).message };
  } finally {
    if (timer) clearTimeout(timer);
    await c.end().catch(() => {});
  }
}
