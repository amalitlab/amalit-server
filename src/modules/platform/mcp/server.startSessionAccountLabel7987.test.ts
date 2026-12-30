/**
 * #7987 (account usage S2) — amalit_start_session takes the account label in place and hands it to the one start path
 * (resolvers.Mutation.startSession), which records it once and judges it before anything is written. The rule itself is
 * pinned at the resolver (resolvers.sessionAccountLabel7987.test.ts); this pins that the MCP door passes it on.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

let user: { id: string };
let app: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'mcp-al-org', urn: `mcp-al-${suffix}.com` } });
  user = await db.user.create({ data: { id: generateId(), githubId: 97987, githubUsername: `mcp-al-${suffix}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team App', urn: `${org.urn}:team` } });
});

const auth = (): AuthContext => ({ workerCredential: null, userId: user.id, appId: app.id, roles: ['READER'], clientId: `user:${user.id}` });

describe('amalit_start_session accountLabel (#7987)', () => {
  it('records the label on the session it starts, trimmed', async () => {
    const out = await createTestableMcpServer(auth()).callToolText('amalit_start_session', { description: 'plain', accountLabel: ' team-a ' });
    const id = out.match(/Session started: (\S+)/)?.[1];
    expect(id).toBeTruthy();
    expect((await db.session.findUniqueOrThrow({ where: { id: id! } })).accountLabel).toBe('team-a');
  });

  it('refuses a blank label and writes no session', async () => {
    const out = await createTestableMcpServer(auth()).callToolText('amalit_start_session', { description: 'plain', accountLabel: '  ' });
    expect(out).toContain('accountLabel must be an account label');
    expect(await db.session.count()).toBe(0);
  });
});
