import { describe, expect, it, vi } from 'vitest';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { wakeQueries } from '../../modules/team/api/graphql/schema/resolvers.wake.js';
import { createTestableMcpServer } from './server.js';
import type { AuthContext } from '../../modules/auth/middleware/auth.js';

// Capture dormant handlers without registering them; delegate all normal behavior to the real helper.
const dormantHandlers = vi.hoisted(() => new Map<string, (args: any) => Promise<any>>());
vi.mock('../../shared/mcp/disabledTools.js', async (original) => {
  const real = await original<typeof import('../../shared/mcp/disabledTools.js')>();
  return {
    ...real,
    offTeamTool: (server: Parameters<typeof real.offTeamTool>[0]) => {
      const realOff = real.offTeamTool(server);
      return ((name: string, description: unknown, shape: unknown, handler: (args: any) => Promise<any>) => {
        Reflect.apply(realOff, undefined, [name, description, shape, handler]);
        dormantHandlers.set(name, handler);
      }) as typeof realOff;
    },
  };
});

const auth: AuthContext = { workerCredential: null, userId: 'user', appId: 'app', roles: ['READER'], clientId: 'user:user' };
const handler = (name: string) => {
  createTestableMcpServer(auth);
  const fn = dormantHandlers.get(name);
  expect(fn).toBeDefined();
  return fn!;
};

describe('#5275 disabled handler rendering', () => {
  const breaks = [['LF', '\n', ' '], ['CRLF', '\r\n', '  '], ['CR', '\r', ' '], ['NEL', '\u0085', ' '], ['U+2028', '\u2028', ' '], ['U+2029', '\u2029', ' ']] as const;

  it.each(breaks)('renders a resume choice plan with %s on one line', async (_label, separator, replacement) => {
    const description = `${'a'.repeat(140)}${separator}second part`;
    const spy = vi.spyOn(resolvers.Mutation, 'resumeSession').mockResolvedValue({
      outcome: 'CHOOSE', candidates: [{ workerName: 'Iris', sessionId: 'session-one', description, source: 'LIVE' }],
    } as never);
    try {
      const result = await handler('amalit_resume_session')({});
      expect(result.content[0].text).toContain(`- Iris: session session-one — ${'a'.repeat(140)}${replacement}second part (live session)`);
    } finally { spy.mockRestore(); }
  });

  it('renders a resumed session plan on one line without truncating it', async () => {
    const plan = `${'b'.repeat(140)}\nsecond part`;
    const spy = vi.spyOn(resolvers.Mutation, 'resumeSession').mockResolvedValue({
      outcome: 'RESUMED', session: { id: 'session-one', appId: null, workerId: null, agentId: null, plan },
    } as never);
    try {
      const result = await handler('amalit_resume_session')({});
      expect(result.content[0].text).toContain(`\n> ${'b'.repeat(140)} second part`);
    } finally { spy.mockRestore(); }
  });

  it('renders a wake channel name on one line without truncating it', async () => {
    const name = `${'c'.repeat(140)}\nsecond part`;
    // The ticker tools read team's own map at call time (#6153), so the stand-in goes on that map.
    const spy = vi.spyOn(wakeQueries, 'dueWakes').mockResolvedValue({
      status: 'OK', withheld: 0, dormant: [], pageInfo: { hasNextPage: false }, wakes: [{
        worker: { name: 'Iris' }, reasons: [], tickText: null, channels: [{ channel: { name }, fromSeq: 1, throughSeq: 2 }],
        unread: 2, unreadMentions: 1, anchorAt: new Date(0), deliverAfter: new Date(0), busyDeadline: new Date(0), proof: 'proof',
      }],
    } as never);
    try {
      const result = await handler('amalit_due_wakes')({ appRef: 'app' });
      expect(result.content[0].text).toContain(`${'c'.repeat(140)} second part 1-2`);
    } finally { spy.mockRestore(); }
  });
});
