/**
 * `createUserApiKey` (025-oauth-for-mcp FR-004), moved down from `platform`'s app mutations (#6560) so the passkey
 * confirmation's completion, in `auth`, runs the same door: a mint judged once at staging and once again at completion,
 * through one body. The GraphQL resolver in `platform` delegates here unchanged.
 *
 * Self-service only: App-key callers are refused. The raw key is returned exactly once; only its hash is persisted.
 * #6560 (hrn:node:hadronmemory.com:specs:cor:aut:040, QJR = A): where both passkey switches are on, the mint needs the
 * person's passkey confirmation; the call stages it and answers PASSKEY_CONFIRMATION_REQUIRED, and the key is minted (and
 * shown once) on the server page.
 */
import { GraphQLError } from 'graphql';
import type { UserApiKey } from '../../../../../generated/prisma/index.js';
import type { AuthRequest } from '../../../lib/auth/authRequest.js';
import {
  mintUserApiKeyInTx,
  oauthSurfaceRefusal,
  oauthSurfaceRefusalMessage,
  USER_API_KEY_LABEL_MAX_LEN,
} from '../../../middleware/auth.js';
import { withAuthorizedTx } from './authorizedTx.js';
import { confirmActOrStage, deliverConfirmationRefusal, type ConfirmationContext } from '../../../lib/actConfirmation/requests.js';
import { requirePersonOnlyAct, type PersonGateContext } from '../../../lib/auth/personAsThemselves.js';

export async function createUserApiKeyDoor(
  ctx: AuthRequest & ConfirmationContext,
  label: string | null | undefined,
): Promise<{ userApiKey: UserApiKey; rawKey: string }> {
  if (!ctx.userId) {
    throw new GraphQLError(
      'createUserApiKey requires a user-scoped credential; AppKey callers cannot mint user keys.',
      { extensions: { code: 'UNAUTHENTICATED' } },
    );
  }
  const surfaceRefusal = oauthSurfaceRefusal(ctx, 'account');
  if (surfaceRefusal) {
    throw new GraphQLError(
      oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential is limited to the MCP surface and cannot create API keys.'),
      { extensions: { code: 'FORBIDDEN', ...surfaceRefusal } },
    );
  }
  // Cap label length to prevent unbounded TEXT writes. The Prisma column is uncapped; 200 chars is plenty for a
  // human-readable display name (e.g., "MacBook Air — Claude Desktop").
  if (label != null && label.length > USER_API_KEY_LABEL_MAX_LEN) {
    throw new GraphQLError(
      `Label exceeds ${USER_API_KEY_LABEL_MAX_LEN}-character limit.`,
      { extensions: { code: 'BAD_USER_INPUT' } },
    );
  }
  // Single insert path shared with the OAuth /token endpoint (FR-015): both call mintUserApiKey so the prefix, entropy,
  // hashing primitive, and persisted-field shape never drift.
  const minted = await withAuthorizedTx(
    ctx,
    [{ kind: 'user', id: ctx.userId }],
    async (txCtx) => {
      if (txCtx.userId !== ctx.userId || txCtx.impersonation) {
        throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
      }
    },
    async (tx, txCtx) => {
      // Use the live credential under the user authority anchor, never clientId (the user's identity) or a
      // caller-supplied parent ref.
      const parent = txCtx.apiKeyId ? await tx.userApiKey.findFirst({
        where: { id: txCtx.apiKeyId, userId: txCtx.userId, revokedAt: null },
      }) : null;
      if (txCtx.apiKeyId && !parent) {
        throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
      }
      // Recheck the persisted immutable scope rather than trusting an earlier request/transport projection at this
      // mint boundary.
      const persistedRefusal = parent ? oauthSurfaceRefusal(parent, 'account') : null;
      if (persistedRefusal) {
        throw new GraphQLError('This credential cannot create API keys.', {
          extensions: { code: 'FORBIDDEN', ...persistedRefusal },
        });
      }
      // #6560: every refusal above is judged first; the gate is the last step before the insert.
      const staged = await confirmActOrStage(tx, txCtx, 'API_KEY_MINT', { door: 'createUserApiKey', label: label ?? null });
      if (staged) return staged;
      // hadron-internal#127: a person-only act. Judged after the confirmation gate, which (both switches on) already
      // answers every non-person shape with its own reason (#7269) and stages only for a person; with a switch off it
      // lets every caller through, and this answers.
      await requirePersonOnlyAct({ ...txCtx, db: tx } as unknown as PersonGateContext, 'user-key.mint',
        () => new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } }));
      return mintUserApiKeyInTx(tx, {
        userId: txCtx.userId!,
        label: label ?? null,
        createdBy: txCtx.userId!,
        issuedVia: parent ? parent.issuedVia : 'portal',
        mintedByKeyId: parent?.id,
        originSignInId: parent ? undefined : txCtx.signInId ?? null,
      });
    },
  );
  const { rawKey, userApiKey } = deliverConfirmationRefusal(minted);
  return { userApiKey, rawKey };
}
