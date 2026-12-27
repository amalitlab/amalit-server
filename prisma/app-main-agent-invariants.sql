-- #8875 (#6382 W2, QAFU = a; plan hrn:node:hadronmemory.com:hadron-dev-team-shared:plans:server-6382-channel-merge 4.2):
-- the App's main Agent (`apps.main_agent_id`) follows the App's installation rows in the statement that changes them,
-- whoever writes the row (an install, createApp, the previous image during a deploy, a script). One source, shared
-- verbatim with migration 20261226230000_app_main_agent_8875 (pinned by
-- src/composition/test/appMainAgent8875.test.ts).
--
-- An install sets it only into an App that has no other installation row and no main Agent: a NULL left by uninstalling
-- the main Agent while other Agents stay installed stays NULL (no hidden successor; `setAppMainAgent` names the next one).
-- Deleting the main Agent's row clears it. Nothing else writes it here: `setAppMainAgent` and createApp write it in the
-- application, and the Agent's hard delete clears it by the foreign key (ON DELETE SET NULL).
--
-- The install trigger's UPDATE qualifies only when the App has no main Agent and no other row, so in every other case it
-- locks nothing. `installAgentIntoAppCore` takes the App row FOR NO KEY UPDATE first while `main_agent_id` is NULL, so two
-- first installs into one App queue instead of deadlocking on this UPDATE behind each other's FOR SHARE.

-- The backfill (B5): each App's oldest installation row, ties broken on the Agent id, so `App.agent` answers as before for
-- every App. It runs only while no App in the database has a main Agent yet (the first run: the migration, or a dev
-- database's first post-push after it), so a later run never undoes a NULL that uninstalling the main Agent left.
UPDATE apps a SET main_agent_id = first.agent_id
  FROM (SELECT DISTINCT ON (aa.app_id) aa.app_id, aa.agent_id FROM app_agents aa
         ORDER BY aa.app_id, aa.created_at, aa.agent_id) first
 WHERE first.app_id = a.id AND a.main_agent_id IS NULL
   AND NOT EXISTS (SELECT 1 FROM apps m WHERE m.main_agent_id IS NOT NULL);

-- Limit (#8945): the install trigger is FOR EACH ROW, and each AFTER ROW firing counts the other installation rows of the
-- App, so ONE statement that inserts several rows into an App with no Agents (an INSERT ... SELECT, a createMany) leaves
-- `main_agent_id` NULL: each row sees the other. A writer that adds several rows at once must name the main Agent itself
-- (`UPDATE apps SET main_agent_id = ...` in the same transaction). No writer does this today: the install core inserts one
-- row, and createApp nests one row into the App it creates. A later migration that re-applies this file carries this text.
CREATE OR REPLACE FUNCTION hadron_app_main_agent_on_install() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE apps SET main_agent_id = NEW.agent_id
   WHERE id = NEW.app_id AND main_agent_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM app_agents aa WHERE aa.app_id = NEW.app_id AND aa.agent_id <> NEW.agent_id);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS app_main_agent_on_install ON app_agents;
CREATE TRIGGER app_main_agent_on_install AFTER INSERT ON app_agents
FOR EACH ROW EXECUTE FUNCTION hadron_app_main_agent_on_install();

CREATE OR REPLACE FUNCTION hadron_app_main_agent_on_uninstall() RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE apps SET main_agent_id = NULL WHERE id = OLD.app_id AND main_agent_id = OLD.agent_id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS app_main_agent_on_uninstall ON app_agents;
CREATE TRIGGER app_main_agent_on_uninstall AFTER DELETE ON app_agents
FOR EACH ROW EXECUTE FUNCTION hadron_app_main_agent_on_uninstall();
