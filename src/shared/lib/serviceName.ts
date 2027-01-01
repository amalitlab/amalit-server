/**
 * The name this server reports about itself (amalit-server#8230, rename step 6 of #4534): the log `service` field, the
 * OpenTelemetry `service.name` and instrumentation scope, the Sentry `service` tag and the scrubber check that keeps it,
 * the NATS client name and the default port file. One constant, so the Sentry tag and the scrubber cannot drift apart.
 *
 * It was `hadron-server` before #8230. Dashboards, alerts and Sentry filters that select on the former name move at the
 * deploy (listed in the PR for the host manager). The JWT issuer is a separate contract (`modules/auth/auth/jwt.ts`).
 */
export const SERVICE_NAME = 'amalit-server';
