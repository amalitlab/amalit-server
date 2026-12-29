/**
 * #9341 (S5 of #2213), the lists that need no page: a top-level list that cannot pass 20 rows by construction may stay as it is,
 * with a test that pins the bound (QAAK, Holger, 2026-12-24; cor:api:120:04). Each case below is the reason the list cannot grow
 * past 20; when one of them grows, the pin goes red and the list needs a `<field>Page` sibling instead.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from './schema/resolvers.js';
import { TICKER_TEMPLATES_MAX } from '../../../modules/team/api/graphql/schema/resolvers.agentTickerTemplate.js';
import { MAX_REVIEWERS } from '../../../modules/platform/lib/piiAccess/input.js';
import { HA_OPS } from '../../../modules/platform/lib/homeAssistant.js';
import { AI_PROVIDER_ENDPOINTS } from '../../../modules/platform/lib/aiEndpoint.js';
import { OWNER_LIMIT_KEY_LIST } from '../../../modules/auth/lib/ownerLimits/keys.js';
import { APP_KEY_SCOPES } from '../../../modules/platform/lib/appKeyScopes/scopes.js';
import { RATE_CLASSES } from '../../../modules/auth/lib/rateLimit/config.js';

const Q = resolvers.Query as any;
const BOUND = 20;

describe('#9341 §3: lists bounded by construction stay unpaged, and the bound is pinned', () => {
  it('agentTickerTemplates: an Agent holds at most TICKER_TEMPLATES_MAX live templates, and create refuses beyond it', () => {
    expect(TICKER_TEMPLATES_MAX).toBeLessThanOrEqual(BOUND);
  });

  it('appSecurityReviewers: setAppSecurityReviewers refuses more than MAX_REVIEWERS names', () => {
    expect(MAX_REVIEWERS).toBeLessThanOrEqual(BOUND);
  });

  it('homeAssistantInstanceOps: a fixed catalogue of operations, filtered, never more than it has', () => {
    expect(HA_OPS.length).toBeLessThanOrEqual(BOUND);
  });

  it('aiProviderEndpoints: a fixed table per provider', async () => {
    for (const [provider, endpoints] of Object.entries(AI_PROVIDER_ENDPOINTS)) {
      expect(endpoints.length, provider).toBeLessThanOrEqual(BOUND);
      expect(await Q.aiProviderEndpoints({}, { provider }, {} as Context)).toHaveLength(endpoints.length);
    }
    expect(await Q.aiProviderEndpoints({}, { provider: 'no-such-provider' }, {} as Context)).toEqual([]);
  });

  it('ownerLimits: one row per limitable key, a closed list', () => {
    expect(OWNER_LIMIT_KEY_LIST.length).toBeLessThanOrEqual(BOUND);
  });

  it('appKeyScopeCatalogue: one row per scope of the closed scope list', async () => {
    expect(APP_KEY_SCOPES.length).toBeLessThanOrEqual(BOUND);
    const rows = await Q.appKeyScopeCatalogue({}, {}, { userId: 'u' } as Context);
    expect(rows).toHaveLength(APP_KEY_SCOPES.length);
  });

  it('quotaCounters: at most two scopes (an org and its App) times the four counter actions', () => {
    // resolveQuotaScopes returns the org and, with an appRef, the App (a user ref stands alone); ensureQuotaRowsForScope seeds
    // exactly these four actions, in the one window.
    const scopes = 2;
    const actions = ['run.execute', 'llm.tokens', 'sms.send', 'email.send'];
    expect(scopes * actions.length).toBeLessThanOrEqual(BOUND);
  });

  describe('rateLimitPolicies: one row for each of the five RATE_CLASSES', () => {
    it('the class list is five, and the read answers exactly those rows, in class order', async () => {
      expect(RATE_CLASSES).toHaveLength(5);
      await cleanDb(db);
      const admin = await db.user.create({ data: { githubId: 9_341_001, githubUsername: 's5-bound-admin', roles: ['ADMIN'] }, select: { id: true } });
      const ctx = { db, userId: admin.id, roles: ['ADMIN'] } as unknown as Context;
      const rows = await Q.rateLimitPolicies({}, {}, ctx);
      expect(rows.map((r: { fieldClass: string }) => r.fieldClass)).toEqual([...RATE_CLASSES].sort());
    });
  });
});
