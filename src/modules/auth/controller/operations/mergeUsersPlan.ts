import type { User } from '../../../../generated/prisma/index.js';

/** User-column decisions used by both preview and execution; does not mutate its inputs. */
export function planUserMerge(source: User, target: User) {
  const github = target.githubId == null && target.githubUsername == null;
  const external = target.externalAppId == null && target.externalId == null;
  const targetData = {
    handle: target.handle ?? source.handle,
    ...(github ? { githubId: source.githubId, githubUsername: source.githubUsername } : {}),
    googleId: target.googleId ?? source.googleId,
    appleId: target.appleId ?? source.appleId,
    identityProvider: target.identityProvider ?? source.identityProvider,
    ...(external ? { externalAppId: source.externalAppId, externalId: source.externalId, linkedAt: target.linkedAt ?? source.linkedAt } : {}),
    name: target.name ?? source.name,
    email: target.email ?? source.email,
    avatarUrl: target.avatarUrl ?? source.avatarUrl,
  };
  const fields: { field: string; winner: string; sourceDropped: boolean }[] = [];
  const credentialsGained: string[] = [], credentialsLost: string[] = [];
  const record = (field: string, from: unknown, to: unknown, adopted: boolean, credential = false) => {
    const present = from != null;
    const winner = adopted && present ? 'SOURCE' : to != null ? 'TARGET' : 'NONE';
    const sourceDropped = present && !adopted && from !== to;
    fields.push({ field, winner, sourceDropped });
    if (credential && present && adopted) credentialsGained.push(field);
    if (credential && sourceDropped) credentialsLost.push(field);
  };
  record('handle', source.handle, target.handle, false);
  record('githubId', source.githubId, target.githubId, github, true);
  record('githubUsername', source.githubUsername, target.githubUsername, github);
  for (const field of ['googleId', 'appleId', 'email'] as const) record(field, source[field], target[field], target[field] == null, true);
  for (const field of ['identityProvider', 'name', 'avatarUrl'] as const) record(field, source[field], target[field], target[field] == null);
  record('externalAppId', source.externalAppId, target.externalAppId, external);
  record('externalId', source.externalId, target.externalId, external, source.externalAppId != null);
  record('linkedAt', source.linkedAt, target.linkedAt, external && target.linkedAt == null);
  return { targetData, fields, credentialsGained, credentialsLost };
}
