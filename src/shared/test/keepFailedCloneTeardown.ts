/**
 * #8502: the teardown half of keepFailedClone.ts: note the failing file's clone as kept and print its state.
 * Kept apart from keepFailedClone.ts because that one is loaded by the worker setup file, which must not load a client.
 */
import { Client } from 'pg';
import { baseTestDbUrl, quoteDbIdent, withDbName } from './dbWorkers.js';
import { KEEP_RETENTION_MS, keepComment, poolFilesAfter, poolFilesBefore, readFailureMarker, readFailureState, type FailureMarker } from './keepFailedClone.js';

const say = (line: string) => console.error(`[keep-failed-clone] ${line}`);

/**
 * Teardown, flag set: if a file of this run failed, note the clone it ran on as kept and print its state. Returns the
 * name to leave out of the drop, or null. `owns` says whether a clone name belongs to this run (the marker is a file
 * in a directory other processes can write, so a name outside the run is never trusted). Never throws.
 */
export async function keepFailedClone(admin: Client, root: string, owns: (datname: string) => boolean): Promise<string | null> {
  try {
    const marker = readFailureMarker(root);
    if (!marker || !owns(marker.datname)) return null;
    say(`file ${marker.file} failed on pool ${marker.poolId}: keeping clone ${marker.datname} for ${KEEP_RETENTION_MS / 3600000} hours (first failure of the run only).`);
    try {
      await admin.query(`COMMENT ON DATABASE ${quoteDbIdent(marker.datname)} IS '${keepComment(Date.now())}'`);
    } catch (e) {
      say(`note not written (${(e as Error).message}); the clone is still kept, but a later run's sweep may collect it once this run has ended.`);
    }
    await printState(marker, root);
    say(`drop it by hand: DROP DATABASE ${quoteDbIdent(marker.datname)} WITH (FORCE)  (from the postgres database)`);
    return marker.datname;
  } catch {
    return null;
  }
}

async function printState(marker: FailureMarker, root: string): Promise<void> {
  const c = new Client({ connectionString: withDbName(baseTestDbUrl(), marker.datname) });
  const atFailure = readFailureState(root);
  say(atFailure ? `state read by the failing worker at the failure: ${JSON.stringify(atFailure)}` : 'no state was read at the failure time (the worker could not).');
  say('the clone is kept as the run ended: files that ran on this pool after the failing one kept writing to it (listed below), so the state read now includes them.');
  try {
    await c.connect();
  } catch (e) {
    say(`could not connect to ${marker.datname}: ${(e as Error).message}`);
    return;
  }
  try {
    const run = async (label: string, sql: string) => {
      try {
        const { rows } = await c.query(sql);
        say(`${label}: ${JSON.stringify(rows)}`);
      } catch (e) {
        say(`${label}: query failed: ${(e as Error).message}`);
      }
    };
    await run('at the end of the run: SELECT vector_dims(embedding), count(*) FROM node_embeddings GROUP BY 1', 'SELECT vector_dims(embedding) AS dims, count(*) AS count FROM node_embeddings GROUP BY 1');
    await run("at the end of the run: SELECT pg_relation_size('node_embeddings_embedding_hnsw')", "SELECT pg_relation_size('node_embeddings_embedding_hnsw') AS size");
    say(`files that ran on pool ${marker.poolId} before ${marker.file}: ${JSON.stringify(poolFilesBefore(root, marker.poolId, marker.file))}`);
    say(`files that ran on pool ${marker.poolId} after ${marker.file}: ${JSON.stringify(poolFilesAfter(root, marker.poolId, marker.file))}`);
  } finally {
    await c.end().catch(() => {});
  }
}
