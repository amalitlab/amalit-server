/**
 * The two MCP texts that tell an agent where a project's per-repo Amalit config lives (#7587). The folder is `.amalit/`,
 * and `.hadron/` is still read as the fallback (amalit-cli#4209; hadron-client and the CLI read both), so both are named,
 * `.amalit/` first. Text only: the Git-sync use of `.hadron/README.md` is another matter (cor:int:010:01).
 */

/** The advice at the end of the no-active-App error. */
export const NO_ACTIVE_APP_HINT =
  `If you're calling from a project directory, set 'app' in '.amalit/config.json' (or '.hadron/config.json', which is still read).`;

/** The `hadron_list_apps` tool description. */
export const LIST_APPS_DESCRIPTION =
  'List the Amalit Apps you have access to. Use this to find an App to pass to hadron_set_active_app, or to check what an `app` field in `.amalit/config.json` (or `.hadron/config.json`) resolves to.';
