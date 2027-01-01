import { GraphQLError } from 'graphql';

/**
 * amalit-server#8921 — this server has joined a registry and the registry cannot serve it now, so the act that needed
 * it is refused. In `auth` so that `auth`'s own doors can name it; `fed` raises it.
 *
 * #9288: the message says nothing about whether a write happened. A caller after a commit (`reportRoot`), or one whose
 * answer was lost, cannot know; a caller that does know says so itself.
 */
export class RegistryUnavailable extends GraphQLError {
  constructor() {
    super('The name registry cannot be used right now. Try again later.', {
      extensions: { code: 'REGISTRY_UNAVAILABLE' },
    });
  }
}
