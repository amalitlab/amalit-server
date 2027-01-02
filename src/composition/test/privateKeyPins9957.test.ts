/**
 * amalit-server#9957 (follow-up of #9921, slice A of #9906; cor:dmo:060:20): the pins that did not bite and the read-list judgements of
 * the App key that reads private memory. Each `it` names the guard it holds; each is red when that guard is removed (the PR lists the
 * mutants).
 *
 * - item 1: `Memory.canWrite` answers false for the key even where the same context without the flag would be told true;
 * - item 2: `isRunPrincipal` in `privateAppKeyReadIds` is kept, not dropped: `amalit_list_memories` folds the rule's ids in with no run
 *   check of its own, so for a run-shaped context that carried the flag it is the one guard on that path;
 * - item 4: the callers of the credential step are a closed list, so a new door that takes an App key is judged by a person;
 * - item 5 (Rook's ruling on #9957, fail closed): the two secret tools are off the read list, and the GraphQL `secret` / `secrets` queries,
 *   which `readOnlyKeyPlugin` leaves open because they are queries, answer null and an empty page.
 * Item 3 is in `privateKeyOutcome9906.test.ts`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { RUN_CLIENT_PREFIX } from '../../modules/auth/lib/auth/runPrincipal.js';
import { privateAppKeyReadIds } from '../../modules/platform/lib/auth/personalAppKeyRead.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { createMcpServerInstance } from '../mcp/server.js';
import { testableOf } from '../mcp/testableTools.js';
import { READ_ONLY_KEY_TOOLS, readOnlyKeyToolRefusal } from '../readOnlyKeySurface.js';
import { buildPrivateWorld, makeReadKey, type PrivateWorld } from './privateKeyProbe9906.js';

const Q = resolvers.Query as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const canWrite = (ctx: unknown, id: string) => (resolvers.Memory as any).canWrite({ id }, {}, ctx); // eslint-disable-line @typescript-eslint/no-explicit-any
const mcpText = (auth: unknown, tool: string, args: Record<string, unknown>) => testableOf(createMcpServerInstance(auth as never, () => undefined, null)).callToolText(tool, args);

describe('#9957 the key against the database', () => {
  let w: PrivateWorld;
  beforeEach(async () => {
    await cleanDb(db);
    w = await buildPrivateWorld('own9957');
  }, 120000);

  it('item 1: Memory.canWrite is false for the key in a context that would otherwise be told a write is allowed', async () => {
    // The owner's own write context: the write gate says yes. The same context with the flag must say no, so the answer comes from the
    // flag's line and not from the gate refusing a context with no user (why the #9906 pin stayed green without the line).
    expect(await canWrite(w.userCtx, w.privateId), 'the owner, without the flag').toBe(true);
    expect(await canWrite({ ...w.userCtx, readOnlyKey: true }, w.privateId), 'the owner\'s context, with the flag').toBe(false);
  });

  it('item 2: a run-shaped context that carried the flag reads nothing through the rule, nor through the MCP memory list', async () => {
    const k = await makeReadKey(w);
    const run = { clientId: `${RUN_CLIENT_PREFIX}${w.appId}` };
    // Beside: the key itself reads the memory on both, so the refusal below is the run guard's.
    expect(await privateAppKeyReadIds(db, k.ctx as never), 'the key').toEqual([w.privateId]);
    expect(await mcpText(k.auth, 'amalit_list_memories', {}), 'the key, MCP list').toContain(w.privateUrn);
    expect(await privateAppKeyReadIds(db, { ...k.ctx, ...run } as never), 'a run shape').toEqual([]);
    // `amalit_list_memories` folds `personalKeyReach` into its levels with no run check of its own (the row gate's
    // `private && isRunPrincipal` arm is not on this path), so this is the surface where the rule's guard is the only one.
    expect(await mcpText({ ...k.auth, ...run }, 'amalit_list_memories', {}), 'a run shape, MCP list').not.toContain(w.privateUrn);
  });

  describe('item 5 (ruled fail closed): the key reads no secret', () => {
    let secretId: string;
    beforeEach(async () => {
      secretId = (await db.secret.create({ data: { ownerType: 'app', ownerId: w.appId, name: 'api9957', kind: 'generic', metadata: { urlPrefix: 'https://example.test/' }, valueEncrypted: null } })).id;
    });

    it('MCP: both secret tools are refused before their handler runs', async () => {
      const k = await makeReadKey(w);
      for (const [tool, args] of [['amalit_get_secret', { ref: secretId }], ['amalit_list_secrets', { app: w.appId }]] as const) {
        expect(READ_ONLY_KEY_TOOLS.has(tool), tool).toBe(false);
        const text = await mcpText(k.auth, tool, args);
        expect(text, tool).toContain('[read_only_key]');
        expect(text, tool).not.toContain('api9957');
      }
      // The ordinary key's path is unchanged by the list (it is refused by the secret gate, not by the key's flavour).
      expect(readOnlyKeyToolRefusal({}, 'amalit_get_secret')).toBeNull();
    });

    it('GraphQL: secret(ref:) is null and secrets() an empty page for the key, as the key and as the key bound to its owner', async () => {
      const k = await makeReadKey(w);
      // Beside: the App's owner, a member, sees the secret, so the nulls below are the key's.
      expect((await Q.secret(null, { ref: secretId }, w.userCtx))?.id, 'the owner').toBe(secretId);
      expect((await Q.secrets(null, { ownerType: 'app', ownerRef: w.appId }, w.userCtx)).total, 'the owner').toBe(1);
      // The key as it authenticates (no user), and the key carrying its owner as the user (the shape of a key bound to the owner's
      // session): the second is refused only by `ctx.appKeyId` in `appMember` / `appManager`, the first by `!ctx.userId` as well.
      for (const [label, ctx] of [['the key', k.ctx], ['the key with its owner', { ...k.ctx, userId: w.ownerId }]] as const) {
        expect(await Q.secret(null, { ref: secretId }, ctx), label).toBeNull();
        expect(await Q.secrets(null, { ownerType: 'app', ownerRef: w.appId }, ctx), label).toEqual({ items: [], total: 0 });
      }
    });
  });
});

describe('#9957 item 4: every door that takes an App key is on this list', () => {
  /**
   * The doors that resolve a request's credential, so take an App key, the private-reading one included. Each was judged for that key
   * in #9906: the GraphQL context is held by `readOnlyKeyPlugin`, the MCP doors by `readOnlyKeyToolRefusal`, the outcome route refuses it
   * itself, and the rest read. Keyed by file, one entry per call.
   */
  const DOORS: Record<string, string[]> = {
    'composition/frame/graphqlEndpoint.ts': ['GET /graphql/schema (reads the SDL)', '/graphql (readOnlyKeyPlugin)'],
    'composition/server.ts': ['POST /sessions/:id/outcome (refuses the key itself)', 'POST /reload (a user credential only)'],
    'composition/mcp/transportRegistry.ts': ['/mcp, a bound connection (readOnlyKeyToolRefusal)', '/mcp, a new connection (readOnlyKeyToolRefusal)'],
    'composition/mcp/sessionlessServing.ts': ['/mcp, sessionless (readOnlyKeyToolRefusal)'],
    'modules/core/api/graphViewRoute.ts': ['GET the graph view (reads)'],
    // The two wrappers (the credential step, then the session binding). A caller of either is counted here under its own file.
    'modules/platform/lib/requestSessionBinding.ts': ['resolveAuthContext (wrapper of the one below)', 'resolveAuthContextWithStatus (wrapper)'],
  };
  const CALL = /\b(resolveCredentialContextWithStatus|resolveAuthContextWithStatus|resolveAuthContext)\s*\(/g;
  const SRC = join(__dirname, '..', '..');
  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  it('lists the callers of the credential step; a new one fails here', () => {
    const found: Record<string, number> = {};
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) { if (!['generated', 'node_modules', 'test'].includes(entry)) walk(path); continue; }
        if (!path.endsWith('.ts') || path.endsWith('.test.ts') || path.endsWith('.d.ts')) continue;
        const calls = [...stripComments(readFileSync(path, 'utf8')).matchAll(CALL)]
          // a definition (`function resolveAuthContext(`) is not a call
          .filter((m) => !/function\s+$/.test(stripComments(readFileSync(path, 'utf8')).slice(Math.max(0, m.index! - 20), m.index!)));
        if (calls.length) found[relative(SRC, path).split(sep).join('/')] = calls.length;
      }
    };
    walk(SRC);
    const expected = Object.fromEntries(Object.entries(DOORS).map(([file, doors]) => [file, doors.length]));
    expect(found, [
      'A caller of resolveCredentialContextWithStatus / resolveAuthContext(WithStatus) was added, moved or removed.',
      'Each caller is a door that takes an App key, the one that reads private memory (hdr_appr_, #9906) included.',
      'Judge the new door for that key: a write refuses it (readOnlyKeyError, as POST /sessions/:id/outcome in composition/server.ts does),',
      'a read goes through the shared memory gate. Then add it to DOORS in src/composition/test/privateKeyPins9957.test.ts with what holds it,',
      'and ask the security seat (Rook or Riana) on the pull request.',
    ].join(' ')).toEqual(expected);
  });
});
