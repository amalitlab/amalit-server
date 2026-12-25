-- #5839: the record of a platform admin's purge of deleted Agents (hrn:node:hadronmemory.com:specs:cor:dmo:010:04).
-- CreateTable
CREATE TABLE "agent_purge_audits" (
    "id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "named_refs" JSONB NOT NULL,
    "removed" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_purge_audits_pkey" PRIMARY KEY ("id")
);

-- #5839: the purge audit is append-only (Prisma cannot model it; post-push.sql carries the same statements).
CREATE OR REPLACE FUNCTION hadron_agent_purge_audit_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'agent_purge_audits is append-only';
END $$;
DROP TRIGGER IF EXISTS agent_purge_audits_immutable ON agent_purge_audits;
CREATE TRIGGER agent_purge_audits_immutable
  BEFORE UPDATE OR DELETE ON agent_purge_audits
  FOR EACH ROW EXECUTE FUNCTION hadron_agent_purge_audit_immutable();
