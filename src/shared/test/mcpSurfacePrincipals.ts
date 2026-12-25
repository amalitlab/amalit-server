/**
 * One principal of each kind that changes which MCP tools register: a signed-in user, a user of one App, an App key
 * alone, and an administrator acting as a user.
 *
 * Two readers list the tools for exactly these: the tool-surface golden
 * (`src/modules/platform/mcp/server.sharedToolShapes2260.test.ts`) and the surface export
 * (`scripts/modules/export-surface.ts`, hadron-server#6865). They share this one record so that the export cannot
 * compare a different set of principals than the golden pins. A new kind of principal that changes registration is
 * added here, once.
 *
 * Plain data in the shape of auth's `AuthContext`, typed loosely because `shared` is below `auth`. The order of the
 * keys is the order of the golden file's keys.
 */
export const MCP_SURFACE_PRINCIPALS = {
  user: { userId: 'u-a', roles: ['ADMIN'], clientId: 'github:a' },
  userWithApp: { userId: 'u-b', roles: ['READER'], clientId: 'github:b', appId: 'app-b', organizationId: 'org-b' },
  appKeyOnly: { appId: 'app-c', appKeyId: 'key-c', roles: [] },
  impersonation: {
    userId: 'u-d', roles: ['READER'], clientId: 'github:d',
    impersonation: { sessionId: 's', actorUserId: 'admin', orgId: 'o', expiresAt: new Date('2099-01-01') },
  },
} satisfies Record<string, Record<string, unknown>>;
