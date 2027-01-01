/**
 * `core`'s keys of encrypted memories over MCP: `amalit_unlock_memory` and `amalit_lock_memory` (spec 041 PR-2, #206; #7499,
 * PR 4 of 4: moved from the composition's MCP server).
 *
 * Who holds an unlocked key (the connection's transport, or a session the request named) belongs to the connection, so
 * the host answers it (`keyHolderOf`), holds a key on a named session (`holdKeyOnNamedSession`) and words the refusal for
 * a named session that ended meanwhile (`namedSessionRefusal`). The key itself is held in `core`'s `sessionKeyCache`.
 */
import { db } from '../../../shared/integrations/db/client.js';
import { isId } from '../../../shared/lib/entityRef/shape.js';
import { type AmalitMcpServer } from '../../../shared/mcp/amalitMcpServer.js';
import { textResult } from '../../../shared/mcp/textResult.js';
import { refusedBySessionApp } from '../lib/auth/sessionAppRefusal.js';
import { MemoryUnlockError, resolveSuppliedKey } from '../lib/memoryUnlock.js';
import { SessionKeyConflictError, SessionKeyHoldingClassError, sessionKeyCache, type KeyHolding } from '../lib/sessionKeyCache.js';
import { actsAsThemselves } from '../lib/auth/granteeShareAccess.js';
import { type CoreMcpHost } from './coreTools.js';
import { SHAPE_HADRON_LOCK_MEMORY, SHAPE_HADRON_UNLOCK_MEMORY } from './coreToolShapes.js';
import { refusalResult, toolErrorResult } from './toolError.js';
import { resolveMemoryByUrn } from './urnResolution.js';

export function registerMemoryKeyTools(
  server: AmalitMcpServer,
  { auth, keyHolderOf, holdKeyOnNamedSession, namedSessionRefusal }: Pick<
    CoreMcpHost, 'auth' | 'keyHolderOf' | 'holdKeyOnNamedSession' | 'namedSessionRefusal'
  >,
): void {
  server.tool(
    'amalit_unlock_memory',
    'Unlock an encrypted PRIVATE or PERSONAL memory for THIS session (spec 041). Supply exactly one of passphrase / dataKey; owner-only (a personal memory: its owner signed in as themselves, never a worker session or an App key, and only that owner is served its key). While unlocked, reads return plaintext and writes encrypt. On a connection that holds an MCP session the key is held for that connection; on a server that holds none (sessionless), name your session (the session argument or the X-Amalit-Session header) and the key is held for that session, which a call naming none is refused for. The key lives only in server memory — never on disk — and is dropped when the session ends (or the connection closes), via amalit_lock_memory, or after the memory goes UNUSED for the key-cache idle window (#1114; 24h by default, and every read or write refreshes it, so an unlock you are actually using does not expire under you). That last case is the one to expect: after a long quiet stretch a read may report the memory locked again with no lock and no disconnect having happened — call this tool again. Key material outliving all use is a worse failure than an extra unlock, which is why the expiry exists rather than the promise being unconditional.',
    SHAPE_HADRON_UNLOCK_MEMORY,
    async ({ memoryUrn, passphrase, dataKey }) => {
      // Owner-only, mirroring the GraphQL header-unlock rule (PR-514):
      // private memories are owner-only by class; an App-key session has no
      // business unlocking them, and unowned refs get a uniform not-found.
      if (!auth.userId) {
        return refusalResult('amalit_unlock_memory requires a user-authenticated MCP connection.');
      }
      const holding = keyHolderOf('amalit_unlock_memory');
      if ('refusal' in holding) return holding.refusal;
      // #2122: these two tools accept IDs per Vera's disposition (cor:api:010:01);
      // keep other tools on their existing URN-only resolver and preserve the owner gate below.
      const mem = isId(memoryUrn)
        ? await db.memory.findFirst({ where: { id: memoryUrn, deletedAt: null }, select: { id: true, urn: true } })
        : await resolveMemoryByUrn(memoryUrn);
      const row = mem
        ? await db.memory.findUnique({
            where: { id: mem.id },
            select: {
              id: true, urn: true, userId: true, appId: true, isEncrypted: true, class: true,
              kdfSalt: true, kdfParams: true, keyVerifier: true,
            },
          })
        : null;
      // #9074: a session of another App than the memory's is refused as the memory not being found.
      // #6909 (Riana's plan review P3-4): a `personal` memory's key is held only by its owner acting as themselves (no
      // App key, run, impersonation or bound worker session), the only caller ever served it, so no context that would
      // never be served becomes a holder. `private` keeps its gate.
      if (!row || row.userId !== auth.userId || refusedBySessionApp(auth, row) ||
          (row.class === 'personal' && !actsAsThemselves(auth))) {
        return refusalResult('Memory not found.');
      }
      if (!row.isEncrypted) {
        return textResult(`Memory "${row.urn}" is not encrypted.`);
      }
      try {
        const key = await resolveSuppliedKey(row, { passphrase, dataKey });
        // #6909: the holding records the class and, for `personal`, the owner the cache serves (only `private` and
        // `personal` are ever encrypted, cor:sec:040:02).
        const held: KeyHolding = row.class === 'personal' ? { memoryClass: 'personal', ownerUserId: auth.userId } : { memoryClass: 'private' };
        if (holding.kind === 'transport') sessionKeyCache.set(holding.holder, row.id, key, held);
        else if (!(await holdKeyOnNamedSession(db, holding.holder, row.id, key, held))) {
          // The named session ended after the request layer admitted it: nothing is held (#6233).
          return namedSessionRefusal('amalit_unlock_memory');
        }
      } catch (err) {
        if (err instanceof MemoryUnlockError || err instanceof SessionKeyConflictError || err instanceof SessionKeyHoldingClassError) {
          return refusalResult(err.message);
        }
        // Anything not typed is a fault (#1789).
        return toolErrorResult(err, () => String((err as Error).message), 'amalit_unlock_memory');
      }
      return textResult(
        holding.kind === 'named'
          ? `Memory unlocked for your named session: ${row.urn}. Reads now return plaintext; writes encrypt. ` +
              'The key is dropped when that session ends, is superseded or expires (or call amalit_lock_memory naming it).'
          : `Memory unlocked for this session: ${row.urn}. Reads now return plaintext; writes encrypt. ` +
              'The key is dropped when this session ends (or call amalit_lock_memory).',
      );
    },
  );

  server.tool(
    'amalit_lock_memory',
    'Drop THIS session\'s key for an encrypted memory (spec 041) — reads return to locked markers, writes to it are rejected. On a server that holds no MCP session (sessionless), name the session that unlocked it (the session argument or the X-Amalit-Session header). Other sessions holding the key are unaffected.',
    SHAPE_HADRON_LOCK_MEMORY,
    async ({ memoryUrn }) => {
      const holding = keyHolderOf('amalit_lock_memory');
      if ('refusal' in holding) return holding.refusal;
      // Same owner gate + uniform not-found as amalit_unlock_memory
      // (PR-517 review, Codex P2): without it, the existing-vs-missing
      // response split makes lock an existence oracle for private URNs.
      if (!auth.userId) {
        return refusalResult('amalit_lock_memory requires a user-authenticated MCP connection.');
      }
      // #2122: these two tools accept IDs per Vera's disposition (cor:api:010:01);
      // keep other tools on their existing URN-only resolver and preserve the owner gate below.
      const mem = isId(memoryUrn)
        ? await db.memory.findFirst({ where: { id: memoryUrn, deletedAt: null }, select: { id: true, urn: true } })
        : await resolveMemoryByUrn(memoryUrn);
      const row = mem
        ? await db.memory.findUnique({ where: { id: mem.id }, select: { id: true, userId: true } })
        : null;
      if (!row || row.userId !== auth.userId) {
        return refusalResult('Memory not found.');
      }
      sessionKeyCache.release(holding.holder, row.id);
      return textResult(`Memory locked for ${holding.kind === 'named' ? 'your named session' : 'this session'}: ${memoryUrn}.`);
    },
  );
}
