/**
 * fed's resolvers (amalit-server#8931, S7): the two fields of {@link fedTypeDefs}, both for the signed-in person about their own account.
 * `accountLinkOptions` needs the person as themselves; `issueAccountLink` needs the portal sign-in of the last ten minutes.
 */
import { GraphQLError } from 'graphql';
import { pageArgs, pageEnvelope } from '../../../../../shared/api/graphql/pageBounds.js';
import type { AuthRequest } from '../../../../auth/lib/auth/authRequest.js';
import { requireFreshPortalPerson } from '../../../../auth/lib/auth/freshPortalSignIn.js';
import { requirePersonAsThemselves } from '../../../../auth/lib/auth/personAsThemselves.js';
import { activeRegistryConfig } from '../../../../../shared/lib/registryConfig.js';
import type { LinkedServer } from '../../../../auth/needs.js';
import { accountLinkedServers } from '../../../lib/accountLinkedServers.js';
import { issueLink } from '../../../lib/issueLink.js';
import { linkOptions, type LinkOptions, type LinkProofMethod } from '../../../lib/linkOptions.js';
import { takeLinkSlot } from '../../../lib/linkRate.js';

type Ctx = AuthRequest;

const PROOF_OF = new Map<string, LinkProofMethod>([['GOOGLE', 'google'], ['GITHUB', 'github'], ['APPLE', 'apple'], ['EMAIL', 'email']]);
const ENUM_OF: Record<LinkProofMethod, string> = { google: 'GOOGLE', github: 'GITHUB', apple: 'APPLE', email: 'EMAIL' };

const signInRequired = () => new GraphQLError('Sign in to read this.', { extensions: { code: 'UNAUTHENTICATED' } });

export const fedResolvers = {
  Query: {
    accountLinkOptions: async (_: unknown, __: unknown, ctx: Ctx) => {
      const userId = await requirePersonAsThemselves(ctx, signInRequired);
      return linkOptions(ctx.db as never, userId);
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
  },
  AccountLinkOptions: {
    servers: (options: LinkOptions, args: { limit?: number | null; offset?: number | null }) => {
      const { take, skip } = pageArgs(args);
      return pageEnvelope(options.servers.slice(skip, skip + take), options.servers.length, skip);
    },
    proofs: (options: LinkOptions) => options.proofs.map((p) => ENUM_OF[p]),
  },
};
