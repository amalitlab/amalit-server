-- hadron-internal#267: the record of a trigger switched off after its entry node's Memory was transferred away. Additive; nothing here refuses on data.
-- CreateTable
CREATE TABLE "trigger_detachments" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "trigger_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "app_id" TEXT NOT NULL,
    "memory_id" TEXT NOT NULL,
    "entry_node_urn" TEXT NOT NULL,
    "prior_state" JSONB NOT NULL,
    "transferred_at" TIMESTAMP(3) NOT NULL,
    "detached_at" TIMESTAMP(3) NOT NULL,
    "detached_by" TEXT NOT NULL,
    "reattached_at" TIMESTAMP(3),
    "reattached_by" TEXT,
    "reattach_note" TEXT,

    CONSTRAINT "trigger_detachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trigger_detachments_organization_id_idx" ON "trigger_detachments"("organization_id");

-- CreateIndex
CREATE INDEX "trigger_detachments_kind_trigger_id_idx" ON "trigger_detachments"("kind", "trigger_id");

-- AddForeignKey
ALTER TABLE "trigger_detachments" ADD CONSTRAINT "trigger_detachments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- The kind is one of the three trigger stores; a re-attach is recorded whole (time and actor together); and at most ONE open
-- row (no re-attach yet) exists per trigger, which is what makes a second detach run a no-op.
ALTER TABLE trigger_detachments DROP CONSTRAINT IF EXISTS chk_trigger_detachments_kind;
ALTER TABLE trigger_detachments ADD CONSTRAINT chk_trigger_detachments_kind CHECK (kind IN ('schedule', 'webhook', 'poll'));
ALTER TABLE trigger_detachments DROP CONSTRAINT IF EXISTS chk_trigger_detachments_reattach_pair;
ALTER TABLE trigger_detachments ADD CONSTRAINT chk_trigger_detachments_reattach_pair CHECK (
  (reattached_at IS NULL) = (reattached_by IS NULL) AND (reattached_at IS NULL) = (reattach_note IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS trigger_detachments_one_open_uniq ON trigger_detachments (kind, trigger_id) WHERE reattached_at IS NULL;
