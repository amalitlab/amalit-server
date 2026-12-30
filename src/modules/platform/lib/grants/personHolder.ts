/**
 * hadron-internal#248 (cor:acl:140:05): a person who holds a `secret.reveal` grant takes part in the grant's App, judged by the one
 * predicate `issueSecretReadClient` uses for its person holder (`appMember`: a live App, and its membership rules, a removed or ended
 * membership not counting). No second membership query: "takes part" means the same at every door. The person is judged as
 * themselves, with no platform role and no session credential.
 */
import type { Prisma } from '../../../../generated/prisma/index.js';
import type { ContextBase } from '../../../core/api/graphql/schema/resolvers.helpers.js';
import { appMember } from '../secrets/access.js';

/** True when `userId` takes part in the live App `appId`. A missing or deleted person is judged by the caller, where the user row is read. */
export async function personTakesPartInApp(db: Prisma.TransactionClient, userId: string, appId: string): Promise<boolean> {
  return (await appMember({ db, userId, roles: [] } as unknown as ContextBase, appId)) !== null;
}
