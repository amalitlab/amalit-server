/** #1895 rollout join point. Explicit lowercase true is the only opt-in. */
export function signingSurfacePolicy(env: NodeJS.ProcessEnv = process.env) {
  const signing = env.PASSKEY_SIGNING_ENABLED === 'true';
  return { signing, registration: signing && env.PASSKEY_REGISTRATION_ENABLED === 'true' };
}

/**
 * amalit-server#9063 (S0 of #9060): the fresh sign-in legs (cor:aut:040:09) are served when passkey registration is on OR
 * their own switch `FRESH_SIGN_IN_ENABLED` is. The second lets a step that is not a passkey step (connect and disconnect a
 * sign-in, S1) use the fresh sign-in while registration stays off. Explicit lowercase `true` is the only opt-in, and unlike
 * registration it does not wait for `PASSKEY_SIGNING_ENABLED`. It changes nothing else: the passkey steps and the ServerInfo
 * fields stay on `signingSurfacePolicy().registration` alone.
 */
export function freshSignInSurface(env: NodeJS.ProcessEnv = process.env) {
  const registration = signingSurfacePolicy(env).registration;
  const own = env.FRESH_SIGN_IN_ENABLED === 'true';
  return { registration, own, served: registration || own };
}

/**
 * #1925 — the switch capability tokens that are ON, in order, for MCP's capabilities line and `GET /capabilities`
 * alike (one source). An off switch is left out, never reported false, so a deployment with the switches off reads
 * exactly like a build without the features (#11049). The token words are ruled (Holger, 2026-10-14). `grant-signing`
 * (#3649 slice C) rides the same signing switch: the grant signing ceremony is mounted exactly when node signing is.
 */
export function switchCapabilities(policy: { signing: boolean; registration: boolean } = signingSurfacePolicy()): string[] {
  return [...(policy.signing ? ['node-signing', 'grant-signing'] : []), ...(policy.registration ? ['passkey-registration'] : [])];
}

/** The ServerInfo fields a switch owns (#4068): the ONE table the GraphQL schema gate and the resolver both read. */
export const SERVER_INFO_SWITCH_FIELDS = {
  signing: 'signing',
  passkeyRegistration: 'registration',
  passkeyRevokeUrl: 'registration',
} as const;

/**
 * #4068 — which ServerInfo fields exist on this deployment, decided in ONE place so the schema (field removed) and the
 * resolver (token returned) cannot drift: a schema-on, resolver-off split would null a `String!`/`Boolean!`.
 * Registration implies signing (cor:api:020:01: "registration is never on without signing"), so registration with
 * signing off leaves BOTH absent. Presence only: the revoke URL's value (#4051) is not decided here.
 */
export function serverInfoFieldPresence(policy: { signing: boolean; registration: boolean } = signingSurfacePolicy()): Record<keyof typeof SERVER_INFO_SWITCH_FIELDS, boolean> {
  const on = { signing: policy.signing, registration: policy.signing && policy.registration };
  return {
    signing: on[SERVER_INFO_SWITCH_FIELDS.signing],
    passkeyRegistration: on[SERVER_INFO_SWITCH_FIELDS.passkeyRegistration],
    passkeyRevokeUrl: on[SERVER_INFO_SWITCH_FIELDS.passkeyRevokeUrl],
  };
}
