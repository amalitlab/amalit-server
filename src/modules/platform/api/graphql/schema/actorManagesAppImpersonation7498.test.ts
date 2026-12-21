/**
 * #7498: the first layer of `actorManagesApp` (appAccessGate.ts, `if (ctx.impersonation) return false`), pinned alone.
 *
 * Behind it `managesApp` (lib/auth/appManagement.ts, `planManagesApp`) also refuses an impersonated caller, so with the real
 * `managesApp` the line cannot be seen: deleting it leaves `resolvers.impersonatedTaskWrite7498.test.ts` (proj) green, and
 * that test says so. Here `managesApp` is made to answer true, as if the layer behind were gone, so the gate line is the only
 * thing that refuses. `appAccessGate.ts` and `appManagement.ts` are both platform's, so mocking one from a test beside the
 * other keeps the rule that a test does not mock another module's file.
 *
 * Not pinned: the same line in `admitOnHolderRight` (the instructed path), which needs a transaction and a session row; it is
 * on amalit-server#7818.
 */
import { describe, expect, it, vi } from 'vitest';

const managesAppMock = vi.hoisted(() => vi.fn());
vi.mock('../../../lib/auth/appManagement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/auth/appManagement.js')>()),
  managesApp: managesAppMock,
}));

import { actorManagesApp } from './appAccessGate.js';

const app = { id: 'app-1' } as any;
const actor = { kind: 'user', userId: 'user-1' } as any;
const ctx = (extra: Record<string, unknown> = {}) => ({ userId: 'user-1', roles: ['READER'], ...extra }) as any;
const impersonating = ctx({ impersonation: { sessionId: 's', actorUserId: 'a', orgId: 'o', expiresAt: new Date(Date.now() + 3_600_000) } });

describe('#7498 actorManagesApp, first layer alone', () => {
  it('is false for an impersonated caller even when managesApp answers true, and does not ask managesApp', async () => {
    managesAppMock.mockReset().mockResolvedValue(true);
    expect(await actorManagesApp(impersonating, app, actor, 'manage')).toBe(false);
    expect(managesAppMock).not.toHaveBeenCalled();
  });
  it('control: the same answer from managesApp admits the unimpersonated caller', async () => {
    managesAppMock.mockReset().mockResolvedValue(true);
    expect(await actorManagesApp(ctx(), app, actor, 'manage')).toBe(true);
    expect(managesAppMock).toHaveBeenCalledOnce();
  });
});
