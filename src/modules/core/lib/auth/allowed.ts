/**
 * Refusal-only: a manage gate asked as a value. The shared gates (`requireOrgRole`, `requireOwnerOrOrgRole`,
 * `requireAgentAccess`) throw the typed denial (`Forbidden`); this turns exactly that into `false` and lets every other
 * error through, so an operational failure propagates rather than reading as "not yours". Moved unchanged from the
 * template resolver (#6153), whose gates and the owner kinds' manage members share it.
 */
export async function allowed(check: () => Promise<void>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (e) {
    if (e instanceof Error && e.message === 'Forbidden') return false;
    throw e;
  }
}
