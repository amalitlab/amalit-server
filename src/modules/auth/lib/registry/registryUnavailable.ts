import { GraphQLError } from 'graphql';

/**
 * amalit-server#8921 — this server has joined a registry and the registry cannot serve it now, so the act that needed
 * it is refused. In `auth` so that `auth`'s own doors can name it; `fed` raises it.
 */
export class RegistryUnavailable extends GraphQLError {
  constructor() {
    super('The name registry cannot be used right now, so nothing was changed. Try again later.', {
      extensions: { code: 'REGISTRY_UNAVAILABLE' },
    });
  }
}
