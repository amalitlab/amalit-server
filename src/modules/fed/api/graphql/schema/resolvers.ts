/**
 * fed's resolvers (amalit-server#8931, S7; #8938): the fields of {@link fedTypeDefs}. Those of S7 are for the signed-in person about their own account.
 * `accountLinkOptions` needs the person as themselves; `issueAccountLink` needs the portal sign-in of the last ten minutes.
 */
import { GraphQLError } from 'graphql';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import { refArgResolvers } from '../../../../../shared/api/graphql/refArg.js';
import { UserNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { resolveUserRefOrEmail } from '../../../../auth/lib/entityRef/userRef.js';
import type { AuthRequest } from '../../../../auth/lib/auth/authRequest.js';
import { authorizationDenied } from '../../../../auth/lib/auth/authorizationDenied.js';
import { requireFreshPortalPerson } from '../../../../auth/lib/auth/freshPortalSignIn.js';
import { carriesNoPlatformRole, isPlatformAdmin } from '../../../../auth/lib/auth/platformRole.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { activeRegistryConfig } from '../../../../../shared/lib/registryConfig.js';
import type { LinkedServer } from '../../../../auth/needs.js';
import { accountLinkedServers } from '../../../lib/accountLinkedServers.js';
import { issueLink } from '../../../lib/issueLink.js';
import { linkOptions, type LinkOptions, type LinkProofMethod } from '../../../lib/linkOptions.js';
import { takeLinkSlot, takeRehomeSlot } from '../../../lib/linkRate.js';
import { rehomeState, requestRehome } from '../../../lib/rehome.js';
import { suspendIdentityFromHere, unsuspendIdentityFromHere } from '../../../lib/suspendFromHere.js';

type Ctx = AuthRequest;

const PROOF_OF = new Map<string, LinkProofMethod>([['GOOGLE', 'google'], ['GITHUB', 'github'], ['APPLE', 'apple'], ['EMAIL', 'email']]);
const ENUM_OF: Record<LinkProofMethod, string> = { google: 'GOOGLE', github: 'GITHUB', apple: 'APPLE', email: 'EMAIL' };

const signInRequired = () => new GraphQLError('Sign in to read this.', { extensions: { code: 'UNAUTHENTICATED' } });

const { resolveRequiredRefArg } = refArgResolvers((e) => e instanceof UserNotFoundError);

/** The typed answers of every user ref argument (a blank ref or an ambiguous email is `BAD_USER_INPUT`), with a user deleted here included or not. */
const resolveTarget = (ctx: Ctx, ref: string, includeDeleted: boolean): Promise<string> =>
  resolveRequiredRefArg(ctx.db as never, (d, r) => resolveUserRefOrEmail(d, r, { includeDeleted }), { ref, label: 'user' });

/**
 * Suspending an identity (amalit-server#8935): a platform admin on a fresh portal sign-in, nobody else. An impersonation and a worker's credential
 * carry no platform role (`carriesNoPlatformRole`, whatever `roles` says), so they are refused before the sign-in is read; an API key, an App, a
 * session or a non-portal context is then refused by the fresh sign-in (cor:aut:020:03's ten minutes).
 */
async function requireSuspendingAdmin(ctx: Ctx): Promise<string> {
  if (carriesNoPlatformRole(ctx) || !isPlatformAdmin(ctx)) throw authorizationDenied();
  return requireFreshPortalPerson(ctx);
}

export const fedResolvers = {
  Query: {
    accountLinkOptions: async (_: unknown, __: unknown, ctx: Ctx) => {
      const userId = await requirePersonAsThemselves(ctx, signInRequired);
      return linkOptions(ctx.db as never, userId);
    },
    homeServerState: async (_: unknown, __: unknown, ctx: Ctx) => {
      const userId = await requirePersonAsThemselves(ctx, signInRequired);
      const { status, ...holder } = await rehomeState(ctx.db as never, userId);
      return { ...holder, rehome: status };
    },
    accountDeletionScope: async (_: unknown, __: unknown, ctx: Ctx) => {
      const userId = await requirePersonAsThemselves(ctx, signInRequired);
      if (!activeRegistryConfig()) return { thisServerOnly: false, servers: [] };
      return { thisServerOnly: true, servers: await accountLinkedServers(ctx.db as never, userId) };
    },
  },
  AccountDeletionScope: {
    linkedServers: (scope: { servers: LinkedServer[] }, args: { limit?: number | null; offset?: number | null }) => {
      const { take, skip } = pageArgs(args);
      return pageEnvelope(scope.servers.slice(skip, skip + take), scope.servers.length, skip);
    },
  },
  Mutation: {
    issueAccountLink: async (_: unknown, args: { targetServer: string; proof: string }, ctx: Ctx) => {
      const userId = await requireFreshPortalPerson(ctx);
      const proof = PROOF_OF.get(args.proof);
      if (!proof) throw new GraphQLError('That sign-in is not one this account can be linked by.', { extensions: { code: 'BAD_USER_INPUT' } });
      const release = takeLinkSlot(userId);
      try {
        return await issueLink(ctx.db as never, { userId, targetServer: args.targetServer, proof });
      } catch (error) {
        release();
        throw error;
      }
    },
    requestRehome: async (_: unknown, __: unknown, ctx: Ctx) => {
      const userId = await requireFreshPortalPerson(ctx);
      const release = takeRehomeSlot(userId);
      // A request that reached the registry counts, whatever it answered.
      let sent = false;
      try {
        return (await requestRehome(ctx.db as never, userId, () => { sent = true; })).status;
      } catch (error) {
        if (!sent) release();
        throw error;
      }
    },
    suspendIdentity: async (_: unknown, args: { userRef: string }, ctx: Ctx) => {
      const actorUserId = await requireSuspendingAdmin(ctx);
      const targetUserId = await resolveTarget(ctx, args.userRef, false);
      const answer = await suspendIdentityFromHere(ctx.db as never, { actorUserId, targetUserId });
      return { userId: targetUserId, state: answer.state };
    },
    unsuspendIdentity: async (_: unknown, args: { userRef: string }, ctx: Ctx) => {
      const actorUserId = await requireSuspendingAdmin(ctx);
      // A user deleted here since can still be lifted: the identity stays suspended at the registry until this server lifts it.
      const targetUserId = await resolveTarget(ctx, args.userRef, true);
      const answer = await unsuspendIdentityFromHere(ctx.db as never, { actorUserId, targetUserId });
      return { userId: targetUserId, state: answer.state };
    },
  },
  AccountLinkOptions: {
    servers: (options: LinkOptions, args: { limit?: number | null; offset?: number | null }) => {
      const { take, skip } = pageArgs(args);
      return pageEnvelope(options.servers.slice(skip, skip + take), options.servers.length, skip);
    },
    proofs: (options: LinkOptions) => options.proofs.map((p) => ENUM_OF[p]),
  },
};
