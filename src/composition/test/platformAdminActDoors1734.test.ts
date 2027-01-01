/**
 * #1734: the doors that admit a platform admin on an App a person owns (hrn:node:hadronmemory.com:specs:cor:dmo:050:12).
 * The act a door names decides that, and an ordinary pin does not notice when one door's act is widened, so this
 * inventory counts every call that names an admitting act. A count that rises means a door now admits an admin there:
 * raise it only when nothing the door returns or does is refused in the table of `appManagement.ts`.
 */
import { describe, expect, it } from 'vitest';
import { productionFiles, readCode } from '../../shared/test/sourceScan.js';

/** A call of the manager decision that names an act the table admits, or one of the tenant gate's twins, which always do. */
const ADMITTING = /\b(?:managesApp|managesAppBatch|managerRows|actorManagesApp|isAppKeyManager|requireAppKeyManager|platformAdminManagesPersonalApp)\([^;]*?'(?:manage|host-remove|app-lifecycle)'|(?<!function )\brequireApp(?:Manage|Lifecycle)Access\(/g;

/**
 * By file name, not path, so moving a file between modules changes nothing here. #6881: `managerArmAfterOwn`'s one call moved
 * with the gate from `resolvers.agentTask.ts` to `appAccessGate.ts`; the total is unchanged. #7632: `resolvers.grantManage.ts` 4 → 5,
 * `revokeGrant`'s admission of a manager who does not take part in the App (cor:dmo:050:12: the admin may revoke a grant); it only
 * ends the grant, and the view it hands back asks 'content' on its own, so the admin is given no uses. #8697: `appManagement.ts` 0 → 1,
 * `appManageSourcesBatch` asks the same 'manage' fold `App.viewerManages` asks, to NAME the viewer's claims: it returns nothing
 * for an App the fold refuses and gives no use, so no door admits anyone it did not. #8700: `platformAdminAppMetadata.ts` 0 → 1,
 * `app(ref)`, the App URN kind and `effectiveAccess` open a person's App to the admin as its METADATA record (QAES = a): every
 * field outside name, class, owner and the caller's own capabilities answers nothing on it (`metadataOnlyRecord.ts`, pinned per
 * field in platformAdminMetadataRecord8700.test.ts), so nothing it returns is refused in the table. #8772: `appManagement.ts`'s one call is now
 * `appManageFactsBatch` asking `managerRows`, the pass `managesAppBatch` is, so the pattern names it too. #8875:
 * `resolvers.helpers.agentInstall.ts` 2 → 4, `setAppMainAgent` asks install's gate before the transaction and again on the locked
 * App: naming which installed Agent is the App's main one is a setting of the App, the `manage` act's kind (as uninstalling one
 * is); it reads no content and returns the App, whose fields keep their own gates.
 */
const DOORS: Record<string, number> = {
  'appAccessGate.ts': 1, 'appDeleteAccess.ts': 2, 'appInstallState.ts': 2, 'appKeyManagement.ts': 2, 'appManageAccess.ts': 2, 'appManagement.ts': 1, 'appUpdateAccess.ts': 1, 'effectiveAccess.ts': 2, 'installMemory.ts': 1,
  'platformAdminAppMetadata.ts': 1,
  'resolvers.agentTask.ts': 1, 'resolvers.agentTaskAlarms.ts': 8, 'resolvers.appKeyScope.ts': 2, 'resolvers.appProperties.ts': 1,
  'resolvers.appRun.ts': 1, 'resolvers.appViewerManages.ts': 1, 'resolvers.chatbotAiConfig.ts': 1, 'resolvers.grantManage.ts': 5,
  'resolvers.helpers.agentInstall.ts': 4, 'resolvers.hostOperation.ts': 1, 'resolvers.instruction.ts': 1, 'resolvers.modelGroup.ts': 2,
  'resolvers.mutation.app.ts': 4, 'resolvers.mutation.appMemory.ts': 1, 'resolvers.prProtocol.ts': 2, 'resolvers.query.session.ts': 1,
  'resolvers.registerRolePick.ts': 1, 'resolvers.stopSignal.ts': 2, 'resolvers.ticker.ts': 5,
};

describe('the doors that admit a platform admin on a person\'s App', () => {
  it('are these and no others', () => {
    const found: Record<string, number> = {};
    for (const file of productionFiles()) {
      const n = readCode(file).match(ADMITTING)?.length ?? 0;
      const name = file.slice(file.lastIndexOf('/') + 1);
      if (n > 0) found[name] = (found[name] ?? 0) + n;
    }
    expect(found).toEqual(DOORS);
  });
});
