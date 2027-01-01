/**
 * createAssetReferenceNode — attach an existing Asset to the graph by
 * creating a `reference` node that points at it.
 *
 * This is the user-driven counterpart to what `amalit_store_file`
 * already does for headless runs: every stored file gets a reference
 * node so it is discoverable and citable in the graph. The node's
 * `data.asset` shape is deliberately IDENTICAL to the one storeTools
 * writes (`{ id, urn, filename, mimeType, sizeBytes }`) — one shape,
 * so every reader (portal, CLI, search) handles both origins.
 *
 * **Why a reference node rather than a schema link.** cor:dmo:060:10
 * binds an Asset to a Memory and explicitly RESERVES the schema-level
 * Asset→Node cross-reference (`Asset.attachedNodeId` / a join table).
 * Holger's call (2026-08-06) is to stay on the convention: no
 * migration, no spec supersession, and the reference node is a real
 * node — it gets edges, search, revisions and the git mirror for free.
 *
 * The tradeoff the convention buys us is the absence of an FK, so a
 * deleted asset leaves a dangling `data.asset.id`. Readers must treat
 * the pointer as soft: `Node.asset` resolves it and returns null when
 * the asset is gone, rather than assuming it is live.
 *
 * **Authorization is two-sided** and both sides are required, because
 * the source and target memory need not be the same one: the caller
 * must be able to READ the asset's holding memory and to WRITE the
 * memory the reference node lands in. Checking only the write side
 * would let a caller copy a file handle out of a memory they cannot
 * read into one they can.
 */

import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { canReadMemory, canWriteToMemory } from '../../mcp/access-control.js';
import { OWN_READ_REFUSAL, readsInOwnRight } from '../../lib/auth/ownRead.js';
import { isShareTakeOut, SHARE_TAKE_OUT_REFUSAL } from '../../lib/auth/granteeShareAccess.js';
import { resolveMemoryRef } from '../../lib/entityRef/memoryRef.js';
import { writeNodeCore } from '../../api/graphql/schema/resolvers.mutation.node.js';
import { attestedAuthoring } from '../../lib/authoringAttestation.js';
import { splitNodeUrn } from '../../../../shared/lib/urn.js';
import { splitWholeNodeUrn } from '../../lib/splitNodeUrnTolerant.js';
import { emitAssetUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { logAssetEvent } from '../../lib/asset/audit.js';
import { AssetUploadError } from './beginAssetUpload.js';
import type { AssetCallerContextV2 } from './beginAssetUpload.js';
import type { Context } from '../../api/graphql/schema/resolvers.helpers.js';
import { sentenceFilename } from '../../lib/asset/sentenceFilename.js';

export interface CreateAssetReferenceNodeInput {
  /**
   * Asset id, or its URN (`hrn:asset:<root>:<mem...>:assets:<asset.id>`, plus
   * the two degraded shapes `Asset.urn` can emit — see its SDL docstring).
   * Parsed by {@link assetIdFromRef}, which only needs the `assets` marker.
   */
  assetRef: string;
  /**
   * Fully-qualified node URN (`hrn:node:<root>:<memory>:<loc>`) for the
   * reference node. Its memory is where the node lands — which need
   * not be the asset's own memory.
   */
  nodeUrn: string;
  /** Node name. Defaults to the asset's filename. */
  name?: string;
  /** Node description. Defaults to the asset's own description. */
  description?: string;
}

/**
 * Extract an asset id from an id or a `…:assets:<id>` URN. Anything
 * without the `assets` marker is treated as a raw id — the caller's
 * lookup fails loudly if it is neither.
 *
 * Takes the atom immediately AFTER the marker rather than the last atom
 * of the ref. For a canonical `…:assets:<id>` the two coincide, but
 * keying on the marker means a ref with anything trailing resolves the
 * id or nothing — never some unrelated trailing atom that would look up
 * the wrong asset (PR #888 review, Copilot).
 */
export function assetIdFromRef(ref: string): string {
  const atoms = ref.split(':');
  const marker = atoms.lastIndexOf('assets');
  if (marker >= 0 && marker < atoms.length - 1) {
    return atoms[marker + 1]!;
  }
  return ref;
}

export async function createAssetReferenceNode(
  db: PrismaClient,
  caller: AssetCallerContextV2,
  ctx: Context,
  input: CreateAssetReferenceNodeInput,
) {
  // ── 1. Resolve the asset and gate on its memory's READ access ──
  const asset = await db.asset.findUnique({
    where: { id: assetIdFromRef(input.assetRef) },
  });
  if (!asset || asset.deletedAt) {
    throw new AssetUploadError('NOT_FOUND', 'asset not found');
  }
  if (!asset.memoryId) {
    throw new AssetUploadError(
      'NOT_FOUND',
      'asset is staged (not attached to a memory)',
    );
  }

  const callerAuth = caller;

  // Unreadable reports NOT_FOUND, matching mintAssetDownloadUrl — a
  // distinct "exists but forbidden" answer is an existence oracle over
  // asset ids.
  if (!(await canReadMemory(db, callerAuth, asset.memoryId))) {
    throw new AssetUploadError('NOT_FOUND', 'asset not found');
  }

  // ── 2. Gate on the TARGET memory's WRITE access ──
  const { memoryUrn, loc } = splitWholeNodeUrn(input.nodeUrn);
  let targetMemoryId: string;
  try {
    ({ id: targetMemoryId } = await resolveMemoryRef(db, memoryUrn));
  } catch {
    throw new AssetUploadError('NOT_FOUND', 'target memory not found');
  }
  if (!(await canWriteToMemory(db, callerAuth, targetMemoryId))) {
    // #5849 (cor:api:140:03): a target memory the caller cannot open answers exactly as a missing one (fixed text, nothing
    // the caller sent). Judged only after a write refusal; a caller who can open it keeps the ordinary denial.
    if (!(await canReadMemory(db, callerAuth, targetMemoryId))) {
      throw new AssetUploadError('NOT_FOUND', 'target memory not found');
    }
    throw new AssetUploadError(
      'PERMISSION_DENIED',
      `memory not writable for "${input.nodeUrn}"`,
    );
  }

  // cor:dmo:060:08: the node carries the asset's name and description into another memory, which a share does not
  // admit. Same answer as the other doors; this door's error type is AssetUploadError.
  if (targetMemoryId !== asset.memoryId && await isShareTakeOut(db, callerAuth.userId, asset.memoryId)) {
    throw new AssetUploadError('PERMISSION_DENIED', SHARE_TAKE_OUT_REFUSAL);
  }

  // hadron-internal#157: the node carries the asset's name and description into another memory.
  if (targetMemoryId !== asset.memoryId && !(await readsInOwnRight(db, callerAuth, asset.memoryId))) {
    throw new AssetUploadError('PERMISSION_DENIED', OWN_READ_REFUSAL);
  }

  // ── 3. Write the reference node ──
  // #697 Stage 2: emit the flat v2 asset URN (matching the GraphQL
  // Asset.urn read surface); fall back to the bare form when the
  // stored memory urn can't compose, as storeTools does.
  const assetMemory = await db.memory.findUniqueOrThrow({
    where: { id: asset.memoryId },
    select: { urn: true },
  });
  let assetUrn: string;
  try {
    assetUrn = emitAssetUrnV2(assetMemory.urn, asset.id);
  } catch {
    assetUrn = `${assetMemory.urn}:assets:${asset.id}`;
  }

  // #9038: a person's node is not literal (cor:dmo:150:03), so a file name shaped like an include tag or a data variable would be
  // live in it. In the SENTENCE only, every `{` is written `&#123;` (Markdown shows `{`, the stored text holds no `{{`). The exact
  // name stays in `data.asset.filename` and in the default `name`, which no read compiles. Nothing is refused (cor:dmo:150:02:
  // code is the only way to show a tag, and a backtick or a blank line in a name ends a code span, so code is not the means).
  // #9054: and its line breaks and other control characters are written as a space (one helper, `sentenceFilename`), so a name
  // cannot start a line that reads as the `Asset URN:` line below.
  const shownFilename = sentenceFilename(asset.filename).replaceAll('{', '&#123;');
  // The MIME type is written the same way: today both creators of an asset hold it to a closed list, but this sentence does not rely
  // on every writer of `Asset.mimeType` doing so (#9046).
  const shownMimeType = asset.mimeType.replaceAll('{', '&#123;');
  const node = await writeNodeCore(
    {
      memoryId: targetMemoryId,
      loc,
      name: input.name ?? asset.filename,
      nodeType: 'reference',
      description: input.description ?? asset.description ?? undefined,
      content:
        `Stored file **${shownFilename}** ` +
        `(${shownMimeType}, ${asset.sizeBytes} bytes).\n\n` +
        `Asset URN: \`${assetUrn}\``,
      data: {
        asset: {
          id: asset.id,
          urn: assetUrn,
          filename: asset.filename,
          mimeType: asset.mimeType,
          sizeBytes: asset.sizeBytes,
        },
      },
      reason: `asset reference (${assetUrn})`,
    } as never,
    ctx,
    'create',
    { ownerLimit: 'refuse', sizeCeiling: 'check', authoring: attestedAuthoring(ctx) },
  );

  logAssetEvent({
    operation: 'referenced',
    assetId: asset.id,
    memoryId: targetMemoryId,
    userId: caller.userId,
    appId: caller.appId ?? null,
    reason: `reference node ${input.nodeUrn}`,
  });

  return node;
}
